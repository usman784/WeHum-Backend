import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Client } from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { S3Service } from '../src/infra/s3';
import { adminToken, bootApp, clearRates, guest, http, makeAdmin, resetTestDb } from './helpers';

let app: NestFastifyApplication;
let db: Client;
let owner: string, editor: string;
const h = () => http(app);
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[];
const ON = { enabled: true, environments: ['prod'], audience: 'testers', button: true, suggestions: true, maxImages: 2 };
const setConfig = async (patch: Record<string, unknown>) => {
  const r = await h().put('/v1/admin/config/bugReport', { ...ON, ...patch }, { token: owner });
  expect(r.status).toBe(200);
};
const tester = async () => { const g = await guest(app); await q('UPDATE users SET is_test_account=true WHERE id=$1', [g.me.id]); return g; };
const flavor = (f: string) => ({ headers: { 'x-app-flavor': f } });
const problem = { type: 'bug', severity: 'high', description: 'The player stops after ten minutes', screen: '/player', context: { appVersion: '1.0.2' } };
const png = () => sharp({ create: { width: 40, height: 30, channels: 3, background: '#ff7a45' } }).png().toBuffer();

beforeAll(async () => {
  await resetTestDb();
  app = await bootApp();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  await app.get(S3Service).ensureBucket();
  // these tests are about reports, not fixes: no automatic fix runs (test/p20 covers them)
  await q(`INSERT INTO app_config (key, value) VALUES ('bugFix', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [{ aiAutoFix: false, autoFixTypes: [], autoFixSeverities: [], autoMerge: false, dailyRunCap: 0 }]);
  owner = await adminToken(app, await makeAdmin(db, 'owner'));
  editor = await adminToken(app, await makeAdmin(db, 'editor'));
});
beforeEach(async () => { await clearRates(); await setConfig({}); });
afterAll(async () => { await db?.end(); await app?.close(); });

describe('P19 in-app feedback', () => {
  it('bootstrap says eligible only for a tester on a build flavor that is switched on', async () => {
    const t = await tester(), g = await guest(app);
    const fb = async (token: string, f?: string) => (await h().get('/v1/bootstrap', { token, ...(f && flavor(f)) })).body.data.bugReport;
    expect(await fb(t.accessToken)).toEqual({ eligible: true, button: true, suggestions: true, maxImages: 2 }); // no header = prod
    expect((await fb(t.accessToken, 'staging')).eligible).toBe(false);
    expect((await fb(g.accessToken)).eligible).toBe(false); // not a tester

    // after launch: production off, staging and dev on
    await setConfig({ environments: ['staging', 'dev'] });
    expect((await fb(t.accessToken)).eligible).toBe(false);
    expect((await fb(t.accessToken, 'prod')).eligible).toBe(false);
    expect((await fb(t.accessToken, 'staging')).eligible).toBe(true);
    expect((await fb(t.accessToken, 'dev')).eligible).toBe(true);

    await setConfig({ audience: 'all', environments: ['prod'] });
    expect((await fb(g.accessToken)).eligible).toBe(true);
    await setConfig({ enabled: false });
    expect((await fb(t.accessToken)).eligible).toBe(false);
  });

  it('a beta grant counts as a tester; an expired one does not', async () => {
    const g = await guest(app);
    await q(`INSERT INTO beta_grants (user_id, expires_at) VALUES ($1, now() + interval '1 day')`, [g.me.id]);
    expect((await h().post('/v1/bug-reports', problem, { token: g.accessToken })).status).toBe(201);
    await q(`UPDATE beta_grants SET expires_at = now() - interval '1 minute' WHERE user_id=$1`, [g.me.id]);
    expect((await h().post('/v1/bug-reports', { ...problem, description: 'Another problem here' }, { token: g.accessToken })).body.error.code).toBe('NOT_ELIGIBLE');
  });

  it('create answers FEATURE_OFF for a switched-off flavor and NOT_ELIGIBLE outside the audience; nothing is stored', async () => {
    const t = await tester(), g = await guest(app);
    const off = await h().post('/v1/bug-reports', problem, { token: t.accessToken, ...flavor('staging') });
    expect([off.status, off.body.error.code]).toEqual([404, 'FEATURE_OFF']);
    const no = await h().post('/v1/bug-reports', problem, { token: g.accessToken });
    expect([no.status, no.body.error.code]).toEqual([403, 'NOT_ELIGIBLE']);
    expect((await h().post('/v1/bug-reports/uploads', { files: [{ contentType: 'image/png' }] }, { token: g.accessToken })).status).toBe(403);
    expect(await q('SELECT 1 FROM bug_reports WHERE user_id = ANY($1)', [[t.me.id, g.me.id]])).toHaveLength(0);
  });

  it('a tester reports a problem with an uploaded screenshot; EXIF-free image, code BR-xxxx, listed under mine', async () => {
    const t = await tester();
    const up = await h().post('/v1/bug-reports/uploads', { files: [{ contentType: 'image/png' }] }, { token: t.accessToken });
    expect(up.status).toBe(201);
    const [file] = up.body.data.items;
    expect(file.key).toMatch(new RegExp(`^bug-reports/u/${t.me.id}/.+\\.png$`));
    const put = await fetch(file.url, { method: 'PUT', body: new Uint8Array(await png()), headers: { 'content-type': 'image/png' } });
    expect(put.status).toBe(200);

    const r = await h().post('/v1/bug-reports', { ...problem, images: [{ key: file.key, auto: true }] }, { token: t.accessToken });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ code: expect.stringMatching(/^BR-\d{4}$/), type: 'bug', severity: 'high', status: 'new', images: [{ auto: true, url: expect.any(String) }] });
    const [row] = await q<{ flavor: string }>('SELECT flavor FROM bug_reports WHERE id=$1', [r.body.data.id]);
    expect(row!.flavor).toBe('prod');

    const mine = await h().get('/v1/bug-reports/mine', { token: t.accessToken });
    expect(mine.body.data.items.map((i: { id: string }) => i.id)).toEqual([r.body.data.id]);
    // another user cannot read it
    const other = await tester();
    expect((await h().get(`/v1/bug-reports/mine/${r.body.data.id}`, { token: other.accessToken })).status).toBe(404);
  });

  it('the same report sent twice (offline queue retry) is stored once', async () => {
    const t = await tester();
    const a = await h().post('/v1/bug-reports', problem, { token: t.accessToken });
    const b = await h().post('/v1/bug-reports', problem, { token: t.accessToken });
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await q('SELECT 1 FROM bug_reports WHERE user_id=$1', [t.me.id])).toHaveLength(1);
  });

  it('rejects images outside the user prefix, missing uploads, non-images and too many images', async () => {
    const t = await tester(), other = await tester();
    const s3 = app.get(S3Service);
    const bad = async (images: unknown[]) => (await h().post('/v1/bug-reports', { ...problem, description: `Problem ${Math.random()}`, images }, { token: t.accessToken })).body.error?.code;
    expect(await bad([{ key: `bug-reports/u/${other.me.id}/x.png` }])).toBe('VALIDATION_FAILED');
    expect(await bad([{ key: `bug-reports/u/${t.me.id}/missing.png` }])).toBe('VALIDATION_FAILED');
    await s3.putBuffer(`bug-reports/u/${t.me.id}/text.png`, Buffer.from('not an image'), 'image/png');
    expect(await bad([{ key: `bug-reports/u/${t.me.id}/text.png` }])).toBe('VALIDATION_FAILED');
    const keys = await Promise.all([0, 1, 2, 3].map(async (n) => { const k = `bug-reports/u/${t.me.id}/i${n}.png`; await s3.putBuffer(k, await png(), 'image/png'); return { key: k }; }));
    expect(await bad(keys)).toBe('VALIDATION_FAILED'); // maxImages 2 + screenshot = 3
    expect(await q('SELECT 1 FROM bug_reports WHERE user_id=$1', [t.me.id])).toHaveLength(0);
  });

  it('feature suggestions: title required, no severity, FR code, off when suggestions is off', async () => {
    const t = await tester();
    const fr = { type: 'feature', title: 'Sleep timer', description: 'A timer that stops the music after a while' };
    expect((await h().post('/v1/bug-reports', { ...fr, title: undefined }, { token: t.accessToken })).body.error.code).toBe('VALIDATION_FAILED');
    expect((await h().post('/v1/bug-reports', { ...fr, severity: 'low' }, { token: t.accessToken })).body.error.code).toBe('VALIDATION_FAILED');
    expect((await h().post('/v1/bug-reports', { ...problem, severity: undefined }, { token: t.accessToken })).body.error.code).toBe('VALIDATION_FAILED');
    const ok = await h().post('/v1/bug-reports', fr, { token: t.accessToken });
    expect(ok.body.data).toMatchObject({ code: expect.stringMatching(/^FR-\d{4}$/), type: 'feature', severity: null, title: 'Sleep timer' });

    await setConfig({ suggestions: false });
    expect((await h().post('/v1/bug-reports', { ...fr, description: 'Something else entirely' }, { token: t.accessToken })).body.error.code).toBe('FEATURE_OFF');
    expect((await h().post('/v1/bug-reports', { ...problem, description: 'Problems still work' }, { token: t.accessToken })).status).toBe(201);
  });

  it('10 reports per hour per user, then RATE_LIMITED', async () => {
    const t = await tester();
    for (let i = 0; i < 10; i++) expect((await h().post('/v1/bug-reports', { ...problem, description: `Problem number ${i}` }, { token: t.accessToken })).status).toBe(201);
    expect((await h().post('/v1/bug-reports', { ...problem, description: 'One too many' }, { token: t.accessToken })).status).toBe(429);
  });

  it('CMS: editors read, owners change status; features use their own statuses; moderators see nothing', async () => {
    const t = await tester();
    const bug = (await h().post('/v1/bug-reports', problem, { token: t.accessToken })).body.data;
    const fr = (await h().post('/v1/bug-reports', { type: 'feature', title: 'Dark widget', description: 'A home screen widget please' }, { token: t.accessToken })).body.data;

    const list = await h().get('/v1/admin/bug-reports?kind=problem', { token: editor });
    expect(list.status).toBe(200);
    expect(list.body.data.items.find((i: { id: string }) => i.id === bug.id)).toMatchObject({ code: bug.code, flavor: 'prod', appVersion: '1.0.2', user: { id: t.me.id } });
    expect(list.body.data.items.some((i: { id: string }) => i.id === fr.id)).toBe(false);
    expect((await h().get('/v1/admin/bug-reports?kind=feature', { token: editor })).body.data.items.map((i: { id: string }) => i.id)).toContain(fr.id);
    expect((await h().get(`/v1/admin/bug-reports?q=${bug.code}`, { token: editor })).body.data.items.map((i: { id: string }) => i.id)).toEqual([bug.id]); // search by code
    expect((await h().get('/v1/admin/bug-reports/counts', { token: editor })).body.data).toMatchObject({ newProblems: expect.any(Number), newFeatures: expect.any(Number) });
    expect((await h().get(`/v1/admin/bug-reports/${bug.id}`, { token: editor })).body.data).toMatchObject({ context: { appVersion: '1.0.2' }, user: { isTestAccount: true } });

    expect((await h().patch(`/v1/admin/bug-reports/${bug.id}`, { status: 'resolved' }, { token: editor })).status).toBe(403);
    const mod = await adminToken(app, await makeAdmin(db, 'moderator'));
    expect((await h().get('/v1/admin/bug-reports', { token: mod })).status).toBe(403);

    const done = await h().patch(`/v1/admin/bug-reports/${bug.id}`, { status: 'resolved', adminNote: 'Fixed in 1.0.3' }, { token: owner });
    expect(done.body.data).toMatchObject({ status: 'resolved', adminNote: 'Fixed in 1.0.3', resolvedAt: expect.any(String) });
    expect((await h().get(`/v1/bug-reports/mine/${bug.id}`, { token: t.accessToken })).body.data.status).toBe('resolved');
    expect((await h().patch(`/v1/admin/bug-reports/${bug.id}`, { status: 'planned' }, { token: owner })).body.error.code).toBe('VALIDATION_FAILED');
    expect((await h().patch(`/v1/admin/bug-reports/${fr.id}`, { status: 'planned' }, { token: owner })).body.data.status).toBe('planned');
    expect((await h().patch(`/v1/admin/bug-reports/${fr.id}`, { type: 'bug' }, { token: owner })).body.error.code).toBe('VALIDATION_FAILED');
    expect((await q(`SELECT 1 FROM audit_log WHERE action='bugReport.update' AND target_id=$1`, [bug.id])).length).toBe(1);
  });

  it('the config rejects unknown flavors and is owner/admin only', async () => {
    expect((await h().put('/v1/admin/config/bugReport', { ...ON, environments: ['beta'] }, { token: owner })).status).toBe(400);
    expect((await h().put('/v1/admin/config/bugReport', ON, { token: editor })).status).toBe(403);
    expect((await h().get('/v1/admin/config', { token: owner })).body.data.bugReport.value).toMatchObject({ environments: ['prod'] });
  });
});
