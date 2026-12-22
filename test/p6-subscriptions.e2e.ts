import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Client } from 'pg';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RealtimeBus } from '../src/infra/realtime-bus';
import { REDIS } from '../src/infra/redis';
import { EntitlementService } from '../src/modules/entitlements/entitlement.service';
import { RealtimeTicker } from '../src/realtime/ticker';
import { RcProcessor } from '../src/modules/subscriptions/rc.processor';
import { RevenueCatClient } from '../src/modules/subscriptions/revenuecat.client';
import { WebsiteRenewal } from '../src/modules/subscriptions/website-renewal';
import { adminToken, bootApp, guest, http, makeAdmin, resetTestDb } from './helpers';

let app: NestFastifyApplication;
let db: Client;
let owner: string, editor: string, adminTok: string, mod: string;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[];
const H = { authorization: 'Bearer rc-test-secret' };

const DAY = 86_400_000;
let clock = Date.now();
const tick = () => (clock += 1000);

/** A RevenueCat webhook body like the real ones (fields we use). */
function ev(type: string, userId: string, over: Record<string, unknown> = {}) {
  return {
    api_version: '1.0',
    event: {
      id: uuid(), type, app_user_id: userId, original_app_user_id: userId, aliases: [userId], product_id: 'wehum_annual', period_type: 'NORMAL', store: 'APP_STORE',
      event_timestamp_ms: tick(), purchased_at_ms: Date.now(), expiration_at_ms: Date.now() + 365 * DAY, price: 79, currency: 'USD', ...over,
    },
  };
}
async function send(body: ReturnType<typeof ev>, headers: Record<string, string> = H) {
  const r = await http(app).post('/webhooks/revenuecat', body, { headers });
  if (r.status === 200) await app.get(RcProcessor).process(body.event.id); // the worker does this in production
  return r;
}
const ent = async (id: string) => (await q<Record<string, any>>(`SELECT * FROM entitlements WHERE user_id=$1`, [id]))[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
const founding = async () => (await q<{ taken: number; open: boolean; cap: number }>(`SELECT taken, open, cap FROM offers WHERE id='founding'`))[0]!;
const newUser = async () => (await guest(app)).me.id as string;

const rcCalls: { url: string; method: string; body?: unknown }[] = [];
let subscriber: Record<string, unknown> | null = null;
beforeAll(async () => {
  await resetTestDb();
  app = await bootApp();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  owner = await adminToken(app, await makeAdmin(db, 'owner')); editor = await adminToken(app, await makeAdmin(db, 'editor'));
  adminTok = await adminToken(app, await makeAdmin(db, 'admin')); mod = await adminToken(app, await makeAdmin(db, 'moderator'));
  app.get(RevenueCatClient).fetchImpl = (async (url: string, init?: RequestInit) => {
    rcCalls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (subscriber === null && init?.method === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(init?.method ? {} : { subscriber }), { status: 200 });
  }) as typeof fetch;
});
afterAll(async () => { await db?.end(); await app?.close(); });
beforeEach(() => { rcCalls.length = 0; subscriber = null; });

describe('P6 admin gift to a brand-new account (never opened the app)', () => {
  it('creates the RevenueCat subscriber before granting, and never reports a gift that RevenueCat refused', async () => {
    const rc = app.get(RevenueCatClient);
    const keep = rc.fetchImpl;
    const known = new Set<string>();
    let refuse = false;
    // behaves like the real RevenueCat: a grant to an unknown subscriber is 404, a read creates the subscriber
    rc.fetchImpl = (async (url: string, init?: RequestInit) => {
      const id = decodeURIComponent(String(url).split('/subscribers/')[1]?.split('/')[0] ?? '');
      if (!init?.method) { known.add(id); return new Response(JSON.stringify({ subscriber: { entitlements: {}, subscriptions: {} } }), { status: 200 }); }
      return new Response('{}', { status: refuse || !known.has(id) ? 404 : 201 });
    }) as typeof fetch;
    try {
      const ok = await http(app).post('/v1/admin/users', { email: `gift-${uuid().slice(-12)}@x.test`, password: 'Gift-Test-2026', plan: 'yearly' }, { token: adminTok });
      expect(ok.status).toBe(201);
      refuse = true;
      const bad = await http(app).post('/v1/admin/users', { email: `gift-${uuid().slice(-12)}@x.test`, password: 'Gift-Test-2026', plan: 'yearly' }, { token: adminTok });
      expect(bad.status).toBeGreaterThanOrEqual(500); // the admin sees the failure instead of a silent "created" without premium
    } finally {
      rc.fetchImpl = keep;
    }
  });
});

describe('P6 webhook', () => {
  it('needs the secret', async () => {
    const u = await newUser();
    expect((await http(app).post('/webhooks/revenuecat', ev('INITIAL_PURCHASE', u), { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await http(app).post('/webhooks/revenuecat', ev('INITIAL_PURCHASE', u), {})).status).toBe(401);
    expect((await http(app).post('/webhooks/revenuecat', { nope: true }, { headers: H })).status).toBe(400);
  });

  it('a purchase by a beta test account without an end date gets a 7-day end; a real member without one is left alone', async () => {
    const t = await newUser();
    await q(`UPDATE users SET is_test_account = true WHERE id = $1`, [t]);
    await send(ev('INITIAL_PURCHASE', t, { expiration_at_ms: null }));
    const e = (await ent(t))!;
    expect(e.active).toBe(true);
    expect(Math.round((e.expires_at.getTime() - Date.now()) / DAY)).toBe(7);
    const r = await newUser();
    await send(ev('NON_RENEWING_PURCHASE', r, { expiration_at_ms: null }));
    expect((await ent(r))!.expires_at).toBeNull(); // lifetime for a real member, as before
  });

  it('a renewing subscription stays active while a late RENEWAL webhook is on its way; EXPIRATION ends it at once', async () => {
    const u = await newUser();
    const ents = app.get(EntitlementService);
    // the period ended 3 minutes ago and the store has not told us about the renewal yet (seen live: up to 4 min late)
    await send(ev('INITIAL_PURCHASE', u, { expiration_at_ms: Date.now() + DAY, period_type: 'NORMAL' }));
    await q(`UPDATE entitlements SET active = true, will_renew = true, expires_at = now() - interval '3 minutes' WHERE user_id = $1`, [u]);
    expect((await ents.view(u)).active).toBe(true);
    await send(ev('EXPIRATION', u, { expiration_at_ms: Date.now() - 3 * 60_000 }));
    expect((await ents.view(u)).active).toBe(false);
    // a cancelled (not renewing) subscription gets no grace past its end
    const v = await newUser();
    await send(ev('INITIAL_PURCHASE', v, { expiration_at_ms: Date.now() + DAY }));
    await q(`UPDATE entitlements SET will_renew = false, expires_at = now() - interval '1 minute' WHERE user_id = $1`, [v]);
    expect((await ents.view(v)).active).toBe(false);
  });

  it('lifetime (one-time purchase, no expiry): active for good, never renews, remembers the store', async () => {
    const u = await newUser();
    const ents = app.get(EntitlementService);
    expect((await send(ev('NON_RENEWING_PURCHASE', u, { product_id: 'wehum_premium_lifetime', period_type: 'NORMAL', store: 'PLAY_STORE', expiration_at_ms: null, price: 199 }))).status).toBe(200);
    expect(await ent(u)).toMatchObject({ active: true, product_id: 'wehum_premium_lifetime', will_renew: false, expires_at: null, store: 'play_store', billing_issue: false });
    expect(await ents.isActive(u)).toBe(true);
    expect(await ents.view(u)).toMatchObject({ active: true, productId: 'wehum_premium_lifetime', willRenew: false, expiresAt: null, store: 'play_store', source: 'paid' });
  });

  it('trial → paid → cancelled (still has access) → billing issue → expired; each step is on the entitlement and announced', async () => {
    const u = await newUser();
    const seen: { topic: string; payload: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    await app.get(RealtimeBus).subscribe((e) => seen.push(e as never));
    const ents = app.get(EntitlementService);

    expect((await send(ev('INITIAL_PURCHASE', u, { period_type: 'TRIAL', expiration_at_ms: Date.now() + 7 * DAY, price: 0 }))).status).toBe(200);
    expect(await ent(u)).toMatchObject({ active: true, period_type: 'trial', product_id: 'wehum_annual', will_renew: true, is_founding: false, store: 'app_store' });
    expect(await ents.isActive(u)).toBe(true);

    await send(ev('RENEWAL', u, { period_type: 'NORMAL' }));
    expect(await ent(u)).toMatchObject({ active: true, period_type: 'normal' });
    await send(ev('CANCELLATION', u));
    expect(await ent(u)).toMatchObject({ active: true, will_renew: false }); // paid until the period ends
    await send(ev('BILLING_ISSUE', u));
    expect(await ent(u)).toMatchObject({ billing_issue: true, active: true });
    await send(ev('UNCANCELLATION', u));
    expect(await ent(u)).toMatchObject({ will_renew: true, billing_issue: false });
    await send(ev('EXPIRATION', u, { expiration_at_ms: Date.now() - 1000 }));
    expect(await ent(u)).toMatchObject({ active: false, will_renew: false });
    expect(await ents.isActive(u)).toBe(false); // the 60 s cache was busted

    await new Promise((r) => setTimeout(r, 300));
    const changed = seen.filter((s) => s.topic === 'entitlement:changed' && s.payload.userId === u);
    expect(changed.length).toBe(6);
    expect(changed.at(-1)!.payload.entitlement).toMatchObject({ active: false });
    expect(seen.filter((s) => s.topic === 'subs:event' && s.payload.event.userId === u)).toHaveLength(6);
    expect((await q(`SELECT 1 FROM subscription_events WHERE user_id=$1`, [u])).length).toBe(6);
  });

  it('the same event twice is stored and counted once; out-of-order events are kept but not applied', async () => {
    const u = await newUser();
    const first = ev('INITIAL_PURCHASE', u, { product_id: 'wehum_annual_founding', price: 59 });
    const before = (await founding()).taken;
    expect((await send(first)).body.data.duplicate).toBe(false);
    expect((await http(app).post('/webhooks/revenuecat', first, { headers: H })).body.data.duplicate).toBe(true);
    expect(await app.get(RcProcessor).process(first.event.id)).toBe('duplicate');
    expect((await founding()).taken).toBe(before + 1);
    expect(await ent(u)).toMatchObject({ is_founding: true });

    const newer = ev('RENEWAL', u, { product_id: 'wehum_annual_founding' });
    const older = ev('EXPIRATION', u, { product_id: 'wehum_annual_founding', event_timestamp_ms: newer.event.event_timestamp_ms - 5000, expiration_at_ms: Date.now() - 1000 });
    await send(newer);
    await send(older); // arrives late
    expect(await ent(u)).toMatchObject({ active: true });
    expect((await q(`SELECT 1 FROM subscription_events WHERE id=$1`, [older.event.id])).length).toBe(1);
  });

  it('a purchase that arrives before the app made the guest creates the user; anonymous RevenueCat ids are kept only in the log', async () => {
    const id = uuid();
    await send(ev('INITIAL_PURCHASE', id));
    expect((await q(`SELECT 1 FROM users WHERE id=$1`, [id])).length).toBe(1);
    expect(await ent(id)).toMatchObject({ active: true });
    const anon = ev('INITIAL_PURCHASE', '$RCAnonymousID:abc', { aliases: ['$RCAnonymousID:abc'] });
    expect((await send(anon)).status).toBe(200);
    expect((await q(`SELECT user_id FROM subscription_events WHERE id=$1`, [anon.event.id]))[0]).toMatchObject({ user_id: null });
  });

  it('TRANSFER moves the access to the other account (re-read from RevenueCat)', async () => {
    const [from, to] = [await newUser(), await newUser()];
    await send(ev('INITIAL_PURCHASE', from));
    expect((await ent(from))!.active).toBe(true);
    subscriber = { entitlements: { premium: { product_identifier: 'wehum_annual', expires_date: new Date(Date.now() + 100 * DAY).toISOString(), purchase_date: new Date().toISOString() } }, subscriptions: { wehum_annual: { period_type: 'normal', store: 'app_store' } } };
    await send(ev('TRANSFER', from, { transferred_from: [from], transferred_to: [to] }));
    expect((await ent(from))!.active).toBe(false);
    expect(await ent(to)).toMatchObject({ active: true, product_id: 'wehum_annual', period_type: 'normal' });
  });

  it('founding cap: the last slot closes the offer and switches the RevenueCat offering once', async () => {
    await q(`UPDATE offers SET cap = taken + 2, open = true, closed_at = NULL WHERE id='founding'`);
    const [a, b, c] = [await newUser(), await newUser(), await newUser()];
    await send(ev('INITIAL_PURCHASE', a, { product_id: 'wehum_annual_founding', price: 59 }));
    expect((await founding()).open).toBe(true);
    expect(rcCalls).toHaveLength(0);
    await send(ev('INITIAL_PURCHASE', b, { product_id: 'wehum_annual_founding', price: 59 }));
    expect((await founding()).open).toBe(false);
    expect(rcCalls.filter((c) => c.url.includes('/offerings/regular'))).toHaveLength(1);
    expect(rcCalls[0]).toMatchObject({ method: 'POST', body: { is_current: true } });
    await send(ev('INITIAL_PURCHASE', c, { product_id: 'wehum_annual_founding', price: 59 })); // overshoot is accepted
    expect((await founding()).taken).toBeGreaterThanOrEqual((await founding()).cap);
    expect(rcCalls.filter((x) => x.url.includes('/offerings/regular'))).toHaveLength(1); // not switched again
  });
});

describe('P6 sync + reconcile', () => {
  it('POST /v1/me/entitlement/sync reads RevenueCat and unlocks at once', async () => {
    const g = await guest(app);
    subscriber = { entitlements: { premium: { product_identifier: 'wehum_monthly', expires_date: new Date(Date.now() + 20 * DAY).toISOString(), purchase_date: new Date().toISOString() } }, subscriptions: { wehum_monthly: { period_type: 'trial', store: 'play_store', billing_issues_detected_at: null } } };
    const r = await http(app).post('/v1/me/entitlement/sync', {}, { token: g.accessToken });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ active: true, productId: 'wehum_monthly', periodType: 'trial' });
    expect(await app.get(EntitlementService).isActive(g.me.id)).toBe(true);
    expect((await http(app).post('/v1/me/entitlement/sync', {})).status).toBe(401);
  });

  it('reconcile re-reads members whose entitlement is more than a day old', async () => {
    const u = await newUser();
    await send(ev('INITIAL_PURCHASE', u));
    subscriber = { entitlements: {}, subscriptions: {} }; // RevenueCat says: no access any more
    await q(`UPDATE entitlements SET updated_at = now() - interval '2 days' WHERE user_id=$1`, [u]);
    expect(await app.get(RcProcessor).reconcile()).toBeGreaterThanOrEqual(1);
    expect((await ent(u))!.active).toBe(false);
  });
});

describe('P6 admin APIs', () => {
  it('summary: counts, MRR from RevenueCat prices, founding counter, plans', async () => {
    const [m, a, t] = [await newUser(), await newUser(), await newUser()];
    await send(ev('INITIAL_PURCHASE', m, { product_id: 'wehum_monthly', price: 9.99, expiration_at_ms: Date.now() + 30 * DAY }));
    await send(ev('INITIAL_PURCHASE', t, { product_id: 'wehum_annual', period_type: 'TRIAL', price: 0, expiration_at_ms: Date.now() + 7 * DAY }));
    await send(ev('INITIAL_PURCHASE', a, { product_id: 'wehum_annual', price: 79 }));
    const s = (await http(app).get('/v1/admin/subscriptions/summary', { token: editor })).body.data;
    expect(s.payingMembers.monthly).toBeGreaterThanOrEqual(1);
    expect(s.payingMembers.total).toBe(s.payingMembers.founding + s.payingMembers.annual + s.payingMembers.monthly);
    expect(s.inTrial).toBeGreaterThanOrEqual(1);
    expect(s.mrrUsd).toBeGreaterThan(0);
    expect(s.founding).toMatchObject({ cap: expect.any(Number), left: expect.any(Number) });
    expect(s.plans.find((p: { productId: string }) => p.productId === 'wehum_monthly')).toMatchObject({ priceUsd: 9.99, trialDays: 7 });
    expect((await http(app).get('/v1/admin/subscriptions/summary', { token: mod })).status).toBe(403);
  });

  it('"paying" means a real person with a store subscription: not a test or demo account, not a gift, a website member or a trial', async () => {
    const base = (await http(app).get('/v1/admin/subscriptions/summary', { token: editor })).body.data.payingMembers.total as number;
    const real = await newUser();
    const tester = await newUser(); await q(`UPDATE users SET is_test_account = true WHERE id = $1`, [tester]);
    const demo = await newUser(); await q(`UPDATE users SET email = 'x@demo.wehum' WHERE id = $1`, [demo]);
    const gift = await newUser();
    await send(ev('INITIAL_PURCHASE', real, { product_id: 'wehum_annual', price: 79 }));
    for (const u of [tester, demo]) await send(ev('INITIAL_PURCHASE', u, { product_id: 'wehum_annual', price: 79 }));
    await send(ev('INITIAL_PURCHASE', gift, { product_id: 'wehum_annual', store: 'PROMOTIONAL', period_type: 'PROMOTIONAL', price: 0 }));
    const s = (await http(app).get('/v1/admin/subscriptions/summary', { token: editor })).body.data;
    expect(s.payingMembers.total).toBe(base + 1); // only the real store purchase
    expect(s.payingMembers.total).toBe(s.payingMembers.founding + s.payingMembers.annual + s.payingMembers.monthly);
    await app.get<{ del(k: string): Promise<number> }>(REDIS).del('dash:subs');
    const live = await app.get(RealtimeTicker).kpis();
    expect(live.payingMembers).toBe(s.payingMembers.total); // the Dashboard's live number and the Subscriptions screen agree
    expect(live.mrrUsd).toBe(s.mrrUsd);
    await app.get<{ del(k: string): Promise<number> }>(REDIS).del('users:counts');
    const users = (await http(app).get('/v1/admin/users?limit=1', { token: editor })).body.meta.counts;
    expect(users.paying).toBe(s.payingMembers.total); // the Users list says the same
  });

  it('sandbox (test money) purchases, deleted users and lifetime revenue: never paying or MRR, and the Users list agrees', async () => {
    const before = (await http(app).get('/v1/admin/subscriptions/summary', { token: editor })).body.data;
    const sandbox = await newUser(), lifeSandbox = await newUser(), deleted = await newUser(), life = await newUser();
    await send(ev('INITIAL_PURCHASE', sandbox, { product_id: 'wehum_annual', price: 79, environment: 'SANDBOX' }));
    await send(ev('NON_RENEWING_PURCHASE', lifeSandbox, { product_id: 'wehum_premium_lifetime', price: 249, expiration_at_ms: null, environment: 'SANDBOX' }));
    await send(ev('INITIAL_PURCHASE', deleted, { product_id: 'wehum_annual', price: 79, environment: 'PRODUCTION' }));
    await q(`UPDATE users SET deleted_at = now() WHERE id = $1`, [deleted]);
    await send(ev('NON_RENEWING_PURCHASE', life, { product_id: 'wehum_premium_lifetime', price: 249, expiration_at_ms: null, environment: 'PRODUCTION' }));
    expect((await ent(sandbox))!).toMatchObject({ active: true, sandbox: true }); // the tester still gets premium
    const s = (await http(app).get('/v1/admin/subscriptions/summary', { token: editor })).body.data;
    expect(s.payingMembers.total).toBe(before.payingMembers.total + 1); // only the real lifetime purchase
    expect(s.mrrUsd).toBe(before.mrrUsd); // a one-time purchase is not monthly revenue
    const row = (await http(app).get(`/v1/admin/users?q=${sandbox}`, { token: editor })).body.data[0];
    expect(row.membership).toMatchObject({ plan: 'free', status: 'free' });
    // a RevenueCat re-read of a lifetime purchase keeps its store and sandbox flag (it is listed under non_subscriptions)
    subscriber = { entitlements: { premium: { product_identifier: 'wehum_premium_lifetime', expires_date: null, purchase_date: new Date().toISOString() } }, subscriptions: {}, non_subscriptions: { wehum_premium_lifetime: [{ store: 'app_store', is_sandbox: true }] } };
    expect(await app.get(RcProcessor).syncUser(lifeSandbox)).toMatchObject({ active: true, store: 'app_store', sandbox: true });
  });

  it('members: tabs and cursor pages; events feed newest first', async () => {
    const all = (await http(app).get('/v1/admin/subscriptions/members?limit=2', { token: owner })).body;
    expect(all.data).toHaveLength(2);
    expect(all.meta.nextCursor).toBeTruthy();
    const next = (await http(app).get(`/v1/admin/subscriptions/members?limit=2&cursor=${all.meta.nextCursor}`, { token: owner })).body;
    expect(next.data.every((r: { userId: string }) => !all.data.some((x: { userId: string }) => x.userId === r.userId))).toBe(true);
    const trial = (await http(app).get('/v1/admin/subscriptions/members?tab=trial', { token: owner })).body.data;
    expect(trial.length).toBeGreaterThan(0);
    expect(trial.every((r: { periodType: string }) => r.periodType === 'trial')).toBe(true);
    const monthly = (await http(app).get('/v1/admin/subscriptions/members?tab=monthly', { token: owner })).body.data;
    expect(monthly.every((r: { productId: string }) => /monthly/.test(r.productId))).toBe(true);
    const events = (await http(app).get('/v1/admin/subscriptions/events?limit=5', { token: editor })).body;
    const times = events.data.map((e: { eventAt: string }) => Date.parse(e.eventAt));
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect((await http(app).get('/v1/admin/subscriptions/members?tab=bogus', { token: owner })).status).toBe(400);
  });

  it('gift: owner/admin only; RevenueCat is called, the entitlement is promotional, the action is audited', async () => {
    const u = await newUser();
    subscriber = { entitlements: { premium: { product_identifier: 'wehum_monthly', expires_date: new Date(Date.now() + 30 * DAY).toISOString(), purchase_date: new Date().toISOString() } }, subscriptions: { wehum_monthly: { period_type: 'promotional', store: 'promotional' } } };
    expect((await http(app).post(`/v1/admin/users/${u}/gift`, { days: 30 }, { token: editor })).status).toBe(403);
    expect((await http(app).post(`/v1/admin/users/${u}/gift`, { days: 0 }, { token: adminTok })).status).toBe(400);
    expect((await http(app).post(`/v1/admin/users/${uuid()}/gift`, { days: 30 }, { token: adminTok })).status).toBe(404);
    const r = await http(app).post(`/v1/admin/users/${u}/gift`, { days: 30 }, { token: adminTok });
    expect(r.status).toBe(200);
    expect(r.body.data.active).toBe(true);
    expect(rcCalls.find((c) => c.url.includes('/promotional'))).toMatchObject({ method: 'POST' });
    expect(await ent(u)).toMatchObject({ active: true, store: 'promotional' });
    expect((await q(`SELECT 1 FROM audit_log WHERE action='user.gift' AND target_id=$1`, [u])).length).toBe(1);
  });

  it('create member: owner/admin only; email+password account that can log in, yearly premium granted, duplicate refused, audited', async () => {
    subscriber = { entitlements: { premium: { product_identifier: 'wehum_annual', expires_date: new Date(Date.now() + 366 * DAY).toISOString(), purchase_date: new Date().toISOString() } }, subscriptions: { wehum_annual: { period_type: 'promotional', store: 'promotional' } } };
    const body = { email: 'Web.Buyer@Example.com', password: 'longenough-1', firstName: 'Web', plan: 'yearly' };
    expect((await http(app).post('/v1/admin/users', body, { token: editor })).status).toBe(403);
    expect((await http(app).post('/v1/admin/users', { ...body, password: 'short' }, { token: adminTok })).status).toBe(400);
    const r = await http(app).post('/v1/admin/users', body, { token: adminTok });
    expect(r.status).toBe(201);
    expect(r.body.data.active).toBe(true);
    expect(await ent(r.body.data.id)).toMatchObject({ active: true, store: 'promotional' });
    const login = await http(app).post('/v1/auth/email/login', { email: 'web.buyer@example.com', password: 'longenough-1' }, { headers: { 'x-forwarded-for': '7.7.7.7' } });
    expect(login.status).toBe(200);
    expect((await http(app).post('/v1/admin/users', body, { token: adminTok })).status).toBe(409);
    expect((await q(`SELECT 1 FROM audit_log WHERE action='user.create' AND target_id=$1`, [r.body.data.id])).length).toBe(1);
  });

  it('website member: start date (today or earlier) sets the term; renewing extends it before its end; unticked runs out; audited', async () => {
    subscriber = { entitlements: { premium: { product_identifier: 'rc_promo_premium', expires_date: new Date(Date.now() + 20 * DAY).toISOString(), purchase_date: new Date().toISOString() } }, subscriptions: { rc_promo_premium: { period_type: 'promotional', store: 'promotional' } } };
    const mail = () => `site-${uuid().slice(-12)}@x.test`;
    const grants = () => rcCalls.filter((c) => c.url.endsWith('/promotional')).map((c) => (c.body as { end_time_ms: number }).end_time_ms);
    // a future start, or a non-renewing term that is already over, is refused before any account exists
    const later = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
    expect((await http(app).post('/v1/admin/users', { email: mail(), password: 'longenough-1', plan: 'monthly', startDate: later }, { token: adminTok })).status).toBe(400);
    const old = new Date(Date.now() - 40 * DAY).toISOString().slice(0, 10);
    const over = { email: mail(), password: 'longenough-1', plan: 'monthly', startDate: old, renewing: false };
    expect((await http(app).post('/v1/admin/users', over, { token: adminTok })).status).toBe(400);
    expect(await q(`SELECT 1 FROM users WHERE email=$1`, [over.email])).toHaveLength(0);

    // bought 10 days ago, monthly: the term ends 31 days after the purchase day, not 31 days from now
    const start = new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10);
    rcCalls.length = 0;
    const r = await http(app).post('/v1/admin/users', { email: mail(), password: 'longenough-1', plan: 'monthly', startDate: start }, { token: adminTok });
    expect(r.status).toBe(201);
    const id = r.body.data.id as string;
    const end = Date.parse(`${start}T00:00:00Z`) + 31 * DAY;
    expect(grants()).toEqual([end]);
    expect(r.body.data.website).toMatchObject({ plan: 'monthly', renewing: true, startedAt: `${start}T00:00:00.000Z` });
    const detail = (await http(app).get(`/v1/admin/users/${id}`, { token: adminTok })).body.data.membership;
    expect(detail).toMatchObject({ label: 'Monthly · website', status: 'active', willRenew: true, website: { plan: 'monthly', renewing: true } });
    // what the app shows follows the CMS "Renewing" switch (RevenueCat says a promotional grant "renews" forever), and the switch is pushed live
    const appEnts = app.get(EntitlementService);
    const seen: { topic: string; payload: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    await app.get(RealtimeBus).subscribe((e) => seen.push(e as never));
    expect((await appEnts.view(id)).willRenew).toBe(true);

    // the hourly job: not due yet; due a day before the end -> one more 31-day term, once
    const renew = app.get(WebsiteRenewal);
    expect(await renew.run()).toEqual({ due: 0, renewed: 0 });
    rcCalls.length = 0;
    expect(await renew.run(end - 12 * 3_600_000)).toEqual({ due: 1, renewed: 1 });
    expect(grants()).toEqual([end + 31 * DAY]);
    expect(await renew.run(end - 11 * 3_600_000)).toEqual({ due: 0, renewed: 0 });

    // Raphael unticks "Renewing" (member cancelled): editors may not; no more terms; access runs to the current end
    expect((await http(app).patch(`/v1/admin/users/${id}/membership`, { renewing: false }, { token: editor })).status).toBe(403);
    const off = await http(app).patch(`/v1/admin/users/${id}/membership`, { renewing: false }, { token: adminTok });
    expect(off.status).toBe(200);
    expect(off.body.data).toMatchObject({ renewing: false });
    expect((await http(app).get(`/v1/admin/users/${id}`, { token: adminTok })).body.data.membership).toMatchObject({ status: 'cancelling', willRenew: false });
    expect((await appEnts.view(id)).willRenew).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(seen.filter((x) => x.topic === 'entitlement:changed' && x.payload.userId === id).at(-1)!.payload.entitlement).toMatchObject({ willRenew: false, active: true });
    rcCalls.length = 0;
    expect(await renew.run(end + 31 * DAY - 3_600_000)).toEqual({ due: 0, renewed: 0 });
    expect(grants()).toEqual([]);
    expect((await q(`SELECT 1 FROM audit_log WHERE action='user.membership' AND target_id=$1`, [id])).length).toBe(1);
    // someone without a website membership has nothing to switch
    const plain = await http(app).post('/v1/admin/users', { email: mail(), password: 'longenough-1' }, { token: adminTok });
    expect((await http(app).patch(`/v1/admin/users/${plain.body.data.id}/membership`, { renewing: false }, { token: adminTok })).status).toBe(404);
  });

  it('"renews" in the app: RevenueCat decides for store subscriptions; the CMS switch only for promotional (website / Podia) grants', async () => {
    const appEnts = app.get(EntitlementService);
    const id = (await http(app).post('/v1/admin/users', { email: `ren-${uuid().slice(-12)}@x.test`, password: 'longenough-1' }, { token: adminTok })).body.data.id as string;
    // `rc` = what RevenueCat says; `web` = the CMS Renewing switch (undefined = no website membership)
    const shows = async (store: string | null, rc: boolean, web?: boolean) => {
      await q(`INSERT INTO entitlements (user_id, active, product_id, store, will_renew, expires_at) VALUES ($1, true, 'p', $2, $3, now() + interval '30 days')
               ON CONFLICT (user_id) DO UPDATE SET store = $2, will_renew = $3, active = true, expires_at = now() + interval '30 days'`, [id, store, rc]);
      await q(`DELETE FROM website_memberships WHERE user_id = $1`, [id]);
      if (web !== undefined) await q(`INSERT INTO website_memberships (user_id, plan, started_at, ends_at, renewing) VALUES ($1, 'yearly', now(), now() + interval '30 days', $2)`, [id, web]);
      return (await appEnts.view(id)).willRenew;
    };
    // App Store / Play Store: RevenueCat's answer, cancelled or not
    expect(await shows('app_store', true)).toBe(true);
    expect(await shows('play_store', false)).toBe(false);
    // a Podia / website member who later subscribed in the store: the store subscription decides, not the old website switch
    expect(await shows('app_store', true, false)).toBe(true);
    expect(await shows('play_store', false, true)).toBe(false);
    // promotional grant (website member, Podia buyer): the CMS switch, whatever RevenueCat says
    expect(await shows('promotional', true, false)).toBe(false);
    expect(await shows('promotional', true, true)).toBe(true);
    // a plain gift (no website row) ends on its own
    expect(await shows('promotional', true)).toBe(false);
    // RevenueCat lost the subscription detail (no store) but the website row is there
    expect(await shows(null, false, true)).toBe(true);
  });

  it('end the Founding offer: owner/admin only, once, audited, offering switched', async () => {
    await q(`UPDATE offers SET open = true, closed_at = NULL WHERE id='founding'`);
    expect((await http(app).post('/v1/admin/offers/founding/close', {}, { token: editor })).status).toBe(403);
    const r = await http(app).post('/v1/admin/offers/founding/close', {}, { token: owner });
    expect(r.status).toBe(200);
    expect(r.body.data.open).toBe(false);
    expect(rcCalls.filter((c) => c.url.includes('/offerings/regular'))).toHaveLength(1);
    expect((await http(app).post('/v1/admin/offers/founding/close', {}, { token: owner })).body.error.code).toBe('INVALID_STATE');
    expect((await q(`SELECT 1 FROM audit_log WHERE action='offer.close'`)).length).toBe(1);
  });
});
