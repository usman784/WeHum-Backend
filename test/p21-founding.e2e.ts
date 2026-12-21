import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { importFounding } from '../src/db/import-founding';
import { Mailer } from '../src/infra/mailer';
import { ConfigService } from '../src/modules/config/config.service';
import { foundingTerm } from '../src/modules/subscriptions/founding.service';
import { RevenueCatClient } from '../src/modules/subscriptions/revenuecat.client';
import { adminToken, bootApp, guest, http, makeAdmin, resetTestDb } from './helpers';

let app: NestFastifyApplication;
let db: Client;
const q = async <T = Record<string, any>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[]; // eslint-disable-line @typescript-eslint/no-explicit-any
const lastMailToken = () => Mailer.outbox.at(-1)!.text.match(/token=([\w-]+)/)![1]!;

const rcCalls: { url: string; method: string; body?: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
let subscriber: Record<string, unknown> | null = null;
let rcDown = false;
const grants = () => rcCalls.filter((c) => c.url.endsWith('/promotional'));

const CSV = 'Name,Email\nAdam Haraz,Adam.Haraz@Gmail.com\n"Doe, Jane",jane@example.com\nBad Row,not-an-email\nAdam Again, adam.haraz@gmail.com \n';
const PW = 'calm-river-77';

async function setReleaseDate(releaseDate?: string) {
  const cfg = app.get(ConfigService);
  const { value } = await cfg.get<Record<string, unknown>>('main');
  const { releaseDate: _old, ...rest } = value; // eslint-disable-line @typescript-eslint/no-unused-vars
  await cfg.set('main', releaseDate ? { ...rest, releaseDate } : rest);
}

/** A guest that signs up with this email (the app's normal path); `verify()` confirms the address. */
async function signUp(email: string) {
  const g = await guest(app);
  Mailer.outbox = [];
  const l = await http(app).post('/v1/auth/link/email', { email, password: PW, firstName: 'Fo' }, { token: g.accessToken });
  expect(l.status).toBe(200);
  const token = lastMailToken();
  return { id: g.me.id, verify: () => http(app).post('/v1/auth/email/verify', { token }) };
}
const login = (email: string, install: string) => http(app).post('/v1/auth/email/login', { email, password: PW }, { headers: { 'x-install-id': install, 'x-forwarded-for': `10.0.0.${install.length}` } });

beforeAll(async () => {
  await resetTestDb();
  app = await bootApp();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  app.get(RevenueCatClient).fetchImpl = (async (url: string, init?: RequestInit) => {
    rcCalls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (rcDown) return new Response('{}', { status: 500 });
    if (init?.method === 'POST') {
      const end = new Date(JSON.parse(String(init.body)).end_time_ms).toISOString();
      subscriber = { entitlements: { premium: { product_identifier: 'rc_promo_premium', expires_date: end, purchase_date: new Date().toISOString() } }, subscriptions: { rc_promo_premium: { period_type: 'promotional', store: 'promotional' } } };
      return new Response('{}', { status: 200 });
    }
    return subscriber ? new Response(JSON.stringify({ subscriber }), { status: 200 }) : new Response('{}', { status: 404 });
  }) as typeof fetch;
});
afterAll(async () => { await db?.end(); await app?.close(); });
beforeEach(() => { rcCalls.length = 0; subscriber = null; rcDown = false; });

describe('Founding term', () => {
  it('runs from the release day for 13 calendar months (month end clamped)', () => {
    expect(foundingTerm('2027-01-01').end.toISOString()).toBe('2028-02-01T00:00:00.000Z');
    expect(foundingTerm('2027-01-04').end.toISOString()).toBe('2028-02-04T00:00:00.000Z');
    expect(foundingTerm('2027-01-31').end.toISOString()).toBe('2028-02-29T00:00:00.000Z'); // 2028 is a leap year
  });
});

describe('Founding CSV import', () => {
  it('lower-cases, trims, drops bad rows and duplicates, and is safe to run twice', async () => {
    expect(await importFounding(CSV, process.env.DATABASE_URL)).toEqual({ listed: 2, added: 2, skipped: 2 });
    expect(await importFounding(CSV, process.env.DATABASE_URL)).toEqual({ listed: 2, added: 0, skipped: 2 });
    expect((await q<{ email: string }>(`SELECT email FROM founding_grants ORDER BY email`)).map((r) => r.email)).toEqual(['adam.haraz@gmail.com', 'jane@example.com']);
    await expect(importFounding('Name\nx\n', process.env.DATABASE_URL)).rejects.toThrow(/Email/);
  });
});

describe('Founding CSV import from the CMS', () => {
  const F = '/v1/admin/subscriptions/founding';
  it('serves a template, previews without saving, refuses bad files, and imports only what is valid', async () => {
    await q(`TRUNCATE founding_grants`);
    const tok = await adminToken(app, await makeAdmin(db, 'owner'));
    const tpl = await http(app).get(`${F}/template`, { token: tok });
    expect(tpl.status).toBe(200);
    expect(String(tpl.text ?? tpl.body)).toMatch(/^Name,Email/);

    const pre = (await http(app).post(`${F}/preview`, { csv: CSV }, { token: tok })).body.data;
    expect(pre).toMatchObject({ fileError: null, valid: 2, invalid: 1, duplicates: 1, alreadyListed: 0 });
    expect(await q(`SELECT 1 FROM founding_grants`)).toHaveLength(0); // preview saves nothing

    for (const csv of ['', 'Name\nx\n', 'Name,Email\n']) {
      expect((await http(app).post(`${F}/preview`, { csv: csv || ' ' }, { token: tok })).body.data.fileError).toBeTruthy();
    }
    const refused = await http(app).post(`${F}/import`, { csv: CSV }, { token: tok });
    expect(refused.status).toBe(400); // a bad row blocks the import unless the admin chooses to skip it
    expect(await q(`SELECT 1 FROM founding_grants`)).toHaveLength(0);

    const done = await http(app).post(`${F}/import`, { csv: CSV, skipInvalid: true }, { token: tok });
    expect(done.status).toBe(200);
    expect(done.body.data).toEqual({ added: 2, alreadyListed: 0, skipped: 2 });
    const again = (await http(app).post(`${F}/import`, { csv: CSV, skipInvalid: true }, { token: tok })).body.data;
    expect(again).toMatchObject({ added: 0, alreadyListed: 2 });
    expect((await http(app).post(`${F}/preview`, { csv: CSV }, { token: tok })).body.data).toMatchObject({ valid: 0, alreadyListed: 2, listed: 2 });
    expect((await q(`SELECT 1 FROM audit_log WHERE action = 'founding.import'`)).length).toBeGreaterThan(0);
  });
  it('is for managers only', async () => {
    const editor = await adminToken(app, await makeAdmin(db, 'editor'));
    expect((await http(app).post(`${F}/import`, { csv: CSV, skipInvalid: true }, { token: editor })).status).toBe(403);
    expect((await http(app).get(`${F}/template`, { token: editor })).status).toBe(403);
  });
});

describe('Release date setting (CMS → Settings → Releases)', () => {
  it('is saved through the admin config and rejects things that are not a real date', async () => {
    const tok = await adminToken(app, await makeAdmin(db, 'owner'));
    const cur = (await http(app).get('/v1/admin/config', { token: tok })).body.data.main;
    const put = (releaseDate: string) => http(app).put('/v1/admin/config/main', { ...cur.value, releaseDate }, { token: tok, headers: { 'if-match': `"v${cur.version}"` } });
    expect((await put('2027-02-30')).status).toBe(400);
    expect((await put('1 Jan 2027')).status).toBe(400);
    expect((await put('2027-01-01')).status).toBe(200);
    expect((await http(app).get('/v1/admin/config', { token: tok })).body.data.main.value.releaseDate).toBe('2027-01-01');
  });
});

describe('Founding grant at sign-in', () => {
  it('a verified Podia email gets premium until release day + 13 months, once', async () => {
    await setReleaseDate('2027-01-01');
    const u = await signUp('Jane@Example.com');
    expect((await u.verify()).status).toBe(200);
    expect(grants().map((c) => c.body.end_time_ms)).toEqual([Date.parse('2028-02-01T00:00:00Z')]);
    expect((await q(`SELECT * FROM entitlements WHERE user_id=$1`, [u.id]))[0]).toMatchObject({ active: true, store: 'promotional', expires_at: new Date('2028-02-01T00:00:00Z') });
    expect((await q(`SELECT * FROM website_memberships WHERE user_id=$1`, [u.id]))[0]).toMatchObject({ plan: 'yearly', renewing: false, started_at: new Date('2027-01-01T00:00:00Z'), ends_at: new Date('2028-02-01T00:00:00Z') });

    const l = await login('jane@example.com', 'other-device-9');
    expect(l.status).toBe(200);
    expect(l.body.data.me.entitlement).toMatchObject({ active: true, expiresAt: '2028-02-01T00:00:00.000Z' });
    expect(grants()).toHaveLength(1); // the second sign-in grants nothing more
  });

  it('a later release date moves the end at the next sign-in', async () => {
    await setReleaseDate('2027-01-04');
    await login('jane@example.com', 'other-device-9');
    expect(grants().map((c) => c.body.end_time_ms)).toEqual([Date.parse('2028-02-04T00:00:00Z')]);
  });

  it('nothing for an email that is not on the list, an unverified email, or no release date', async () => {
    await setReleaseDate('2027-01-01');
    const stranger = await signUp('stranger@example.com');
    await stranger.verify();
    const unverified = await signUp('adam.haraz@gmail.com'); // listed, but never verified: anyone could type it
    expect(grants()).toHaveLength(0);
    await setReleaseDate(undefined);
    await unverified.verify();
    expect(grants()).toHaveLength(0);
    expect(await q(`SELECT 1 FROM website_memberships WHERE user_id = ANY($1)`, [[stranger.id, unverified.id]])).toHaveLength(0);
  });

  it('pre-hijack: a password chosen before the mailbox owner confirmed is wiped when the magic link verifies', async () => {
    await setReleaseDate('2027-01-01');
    await q(`INSERT INTO founding_grants (email) VALUES ('victim@example.com')`);
    const attacker = await signUp('victim@example.com'); // someone typed the buyer's address and picked a password; never verified
    expect(grants()).toHaveLength(0);
    Mailer.outbox = [];
    expect((await http(app).post('/v1/auth/email/magic-link', { email: 'victim@example.com' })).status).toBe(202);
    const r = await http(app).post('/v1/auth/email/verify-link', { token: lastMailToken() }, { headers: { 'x-install-id': 'victim-phone' } });
    expect(r.status).toBe(200);
    expect(r.body.data.me).toMatchObject({ id: attacker.id, entitlement: { active: true } }); // the mailbox owner holds the account and the grant
    expect((await login('victim@example.com', 'attacker-pc')).status).not.toBe(200); // the attacker's password no longer works
  });

  it('a RevenueCat outage never blocks sign-in; the next sign-in grants', async () => {
    await setReleaseDate('2027-01-01');
    rcDown = true;
    const first = await login('adam.haraz@gmail.com', 'adam-1');
    expect(first.status).toBe(200);
    expect(first.body.data.me.entitlement.active).toBe(false);
    rcDown = false;
    const again = await login('adam.haraz@gmail.com', 'adam-1');
    expect(again.body.data.me.entitlement).toMatchObject({ active: true, expiresAt: '2028-02-01T00:00:00.000Z' });
  });
});

describe('Founding members across the CMS', () => {
  it('Subscriptions: no fake plan with a trial for the grant, the member is labelled website; Push: the founding audience includes Podia founders', async () => {
    await setReleaseDate('2027-01-01');
    const tok = await adminToken(app, await makeAdmin(db, 'owner'));
    const [jane] = await q<{ id: string }>(`SELECT id FROM users WHERE email='jane@example.com'`);
    await q(`UPDATE devices SET push_token='tok-jane-founding' WHERE id = (SELECT id FROM devices WHERE user_id=$1 LIMIT 1)`, [jane!.id]);
    await q(`UPDATE entitlements SET expires_at='2028-02-01', active=true WHERE user_id=$1`, [jane!.id]);

    const sum = (await http(app).get('/v1/admin/subscriptions/summary', { token: tok })).body.data;
    expect(sum.plans.map((p: { productId: string }) => p.productId)).not.toContain('rc_promo_premium'); // a promotional grant is not a plan, and has no trial
    const members = (await http(app).get('/v1/admin/subscriptions/members?tab=annual', { token: tok })).body.data as { userId: string; website: boolean }[];
    expect(members.find((m) => m.userId === jane!.id)).toMatchObject({ website: true });

    expect((await http(app).get('/v1/admin/notifications/audience?audience=founding', { token: tok })).body.data.targeted).toBe(1);
    expect((await http(app).get('/v1/admin/notifications/audience?audience=trial', { token: tok })).body.data.targeted).toBe(0); // never a trial
  });
});
