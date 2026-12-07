import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { Client } from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Mailer } from '../src/infra/mailer';
import { S3Service } from '../src/infra/s3';
import { BugFixService } from '../src/modules/bug-reports/bug-fix.service';
import { BugReportsService } from '../src/modules/bug-reports/bug-reports.service';
import { adminToken, bootApp, clearRates, guest, http, makeAdmin, resetTestDb } from './helpers';

// ── fake GitHub on :3997 (GITHUB_API_URL in setup-env)
type Call = { method: string; path: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const gh = {
  calls: [] as Call[],
  ref: '', // head branch the fake PRs report
  files: {} as Record<string, { filename: string; additions: number; deletions: number }[]>, // "repo#n"
  checks: {} as Record<string, { status: string; conclusion: string | null }[]>, // sha
  failMerge: false,
};
let server: Server;
const json = (res: import('node:http').ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const startGitHub = () => new Promise<void>((ok) => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const path = req.url!, method = req.method!, body = raw ? JSON.parse(raw) : null;
      gh.calls.push({ method, path, body });
      if (req.headers.authorization !== 'Bearer gh-test-token') return json(res, 401, { message: 'Bad credentials' });
      let m: RegExpMatchArray | null;
      if (method === 'POST' && path === '/repos/wehum-test/WeHum-Backend/dispatches') return void res.writeHead(204).end();
      if ((m = path.match(/^\/repos\/wehum-test\/([\w-]+)\/pulls\/(\d+)\/files/))) return json(res, 200, gh.files[`${m[1]}#${m[2]}`] ?? []);
      if (method === 'GET' && (m = path.match(/^\/repos\/wehum-test\/([\w-]+)\/pulls\/(\d+)$/))) {
        const f = gh.files[`${m[1]}#${m[2]}`] ?? [];
        return json(res, 200, { html_url: `https://github.com/wehum-test/${m[1]}/pull/${m[2]}`, node_id: `PR_${m[1]}_${m[2]}`, head: { sha: `sha-${m[1]}-${m[2]}`, ref: gh.ref }, additions: f.reduce((s, x) => s + x.additions, 0), deletions: 0, changed_files: f.length, state: 'open', merged: false });
      }
      if ((m = path.match(/^\/repos\/wehum-test\/[\w-]+\/commits\/([\w-]+)\/check-runs/))) return json(res, 200, { check_runs: gh.checks[m[1]!] ?? [] });
      if (method === 'PUT' && path.endsWith('/merge')) return gh.failMerge ? json(res, 405, { message: 'Not mergeable' }) : json(res, 200, { sha: 'merged-sha', merged: true });
      if (method === 'PATCH' && /\/pulls\/\d+$/.test(path)) return json(res, 200, { state: 'closed' });
      if (method === 'POST' && path === '/graphql') return json(res, 200, { data: { revertPullRequest: { revertPullRequest: { url: 'https://github.com/wehum-test/WeHum-Backend/pull/99' } } } });
      json(res, 404, { message: 'Not Found' });
    });
  }).listen(3997, '127.0.0.1', () => ok());
});

let app: NestFastifyApplication;
let db: Client;
let operator: string, owner: string;
const h = () => http(app);
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[];
const until = async <T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5000) => { const end = Date.now() + ms; let v = await fn(); while (!ok(v) && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); v = await fn(); } return v; };
const FIX = { aiAutoFix: true, autoFixTypes: ['bug', 'crash', 'ui'], autoFixSeverities: ['critical', 'high'], autoMerge: true, dailyRunCap: 50 };
const setFix = async (patch: Partial<typeof FIX> = {}) => { const r = await h().put('/v1/admin/config/bugFix', { ...FIX, ...patch }, { token: operator }); expect(r.status).toBe(200); };
const agent = { headers: { authorization: 'Bearer agent-test-token' } };
const sign = (body: unknown) => { const raw = JSON.stringify(body); return { raw, sig: `sha256=${createHmac('sha256', 'gh-hook-secret').update(raw).digest('hex')}` }; };
const hook = async (event: string, body: unknown, sig?: string) => {
  const s = sign(body);
  const res = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/webhooks/github', payload: s.raw, headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': sig ?? s.sig } });
  return res.statusCode;
};
let n = 0;
const report = async (patch: Record<string, unknown> = {}) => {
  const t = await guest(app);
  await q('UPDATE users SET is_test_account=true WHERE id=$1', [t.me.id]);
  const r = await h().post('/v1/bug-reports', { type: 'bug', severity: 'high', description: `The player freezes, case ${++n}`, screen: '/player', ...patch }, { token: t.accessToken });
  expect(r.status).toBe(201);
  return { ...r.body.data as { id: string; code: string }, token: t.accessToken };
};
const runOf = async (reportId: string) => (await q<{ id: string; state: string; reason: string | null }>('SELECT id, state, reason FROM bug_fix_runs WHERE report_id=$1 ORDER BY created_at DESC LIMIT 1', [reportId]))[0];
const statusOf = async (id: string) => (await q<{ status: string }>('SELECT status FROM bug_reports WHERE id=$1', [id]))[0]!.status;
const mails = (code: string) => Mailer.outbox.filter((m) => m.subject.includes(code));

beforeAll(async () => {
  await startGitHub();
  await resetTestDb();
  app = await bootApp();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  await app.get(S3Service).ensureBucket();
  operator = await adminToken(app, await makeAdmin(db, 'owner', 'operator@wehum.test'));
  owner = await adminToken(app, await makeAdmin(db, 'owner'));
});
beforeEach(async () => { await clearRates(); gh.calls = []; gh.failMerge = false; Mailer.outbox = []; await setFix(); });
afterAll(async () => { await db?.end(); await app?.close(); await new Promise((r) => server?.close(r)); });

describe('P20 fix pipeline (operator only)', () => {
  it('only the operator gets `operator: true`; everyone else gets 404 on the fix routes and plain data', async () => {
    expect((await h().get('/v1/admin/me', { token: operator })).body.data.operator).toBe(true);
    expect('operator' in (await h().get('/v1/admin/me', { token: owner })).body.data).toBe(false);
    const r = await report();
    for (const [method, url, body] of [
      ['POST', `/v1/admin/bug-reports/${r.id}/fix`, {}], ['GET', '/v1/admin/config/bugFix', undefined], ['PUT', '/v1/admin/config/bugFix', FIX],
      ['POST', `/v1/admin/bug-fix-runs/${r.id}/approve`, {}], ['POST', `/v1/admin/bug-fix-runs/${r.id}/reject`, { reason: 'nope' }], ['POST', `/v1/admin/bug-fix-runs/${r.id}/revert`, {}],
    ] as const) expect([url, (await h().request(method, url, { token: owner, body })).status]).toEqual([url, 404]);
    expect((await h().get('/v1/admin/config', { token: owner })).body.data.bugFix).toBeUndefined();
    await until(() => runOf(r.id), (x) => !!x);
    const plain = (await h().get(`/v1/admin/bug-reports/${r.id}`, { token: owner })).body.data;
    expect(plain.fix).toBeUndefined();
    const full = (await h().get(`/v1/admin/bug-reports/${r.id}`, { token: operator })).body.data;
    expect(full.fix).toMatchObject({ runs: [expect.objectContaining({ trigger: 'auto' })], runsLeftToday: expect.any(Number) });
  });

  it('a high bug starts a fix by itself (dispatch + email); medium bugs and suggestions do not', async () => {
    const r = await report();
    const d = await until(async () => gh.calls.find((c) => c.path.endsWith('/dispatches')), (x) => !!x);
    expect(d!.body).toMatchObject({ event_type: 'bugfix', client_payload: { reportId: r.id, code: r.code, runId: expect.any(String) } });
    expect(await until(() => statusOf(r.id), (s) => s === 'fixing')).toBe('fixing');
    expect((await h().get(`/v1/bug-reports/mine/${r.id}`, { token: r.token })).body.data.status).toBe('fixing');
    expect(await until(async () => mails(r.code), (m) => m.length > 0)).toEqual([expect.objectContaining({ to: 'alerts@wehum.test', channel: 'alerts', subject: expect.stringMatching(/\[High\]\[Bug\].*fixing now/) })]);

    gh.calls = [];
    const med = await report({ severity: 'medium' });
    const fr = await report({ type: 'feature', severity: undefined, title: 'Sleep timer' });
    await new Promise((x) => setTimeout(x, 300));
    expect(gh.calls.filter((c) => c.path.endsWith('/dispatches'))).toHaveLength(0);
    expect([...mails(med.code), ...mails(fr.code)]).toHaveLength(0);
    expect(await runOf(med.id)).toBeUndefined();
  });

  it('auto-fix off: a critical report is emailed as new and waits for Start fix', async () => {
    await setFix({ aiAutoFix: false });
    const r = await report({ severity: 'critical' });
    expect(await until(async () => mails(r.code), (m) => m.length > 0)).toEqual([expect.objectContaining({ subject: expect.stringMatching(/\[Critical\]\[Bug\]/) })]);
    expect(await runOf(r.id)).toBeUndefined();
    const s = await h().post(`/v1/admin/bug-reports/${r.id}/fix`, { hint: 'Look at the audio session' }, { token: operator });
    expect(s.status).toBe(201);
    expect(s.body.data.fix.runs[0]).toMatchObject({ trigger: 'admin', state: 'queued', hint: 'Look at the audio session' });
    expect((await h().post(`/v1/admin/bug-reports/${r.id}/fix`, {}, { token: operator })).body.error.code).toBe('ALREADY_EXISTS');
  });

  it('happy path: ticket → running → PR → CI green → auto-merge → deploy → live', async () => {
    const r = await report();
    const run = (await until(() => runOf(r.id), (x) => !!x))!;
    expect((await h().get(`/agent/bug-fix-runs/${run.id}`)).status).toBe(401);
    const t = await h().get(`/agent/bug-fix-runs/${run.id}`, agent);
    expect(t.body.data.report).toMatchObject({ id: r.id, code: r.code, description: expect.stringContaining('freezes') });
    expect((await h().post(`/agent/bug-fix-runs/${run.id}`, { state: 'running', runUrl: 'https://github.com/wehum-test/WeHum-Backend/actions/runs/1' }, agent)).body.data.state).toBe('running');

    gh.files['WeHum-Backend#11'] = [{ filename: 'src/modules/today/today.service.ts', additions: 6, deletions: 2 }, { filename: 'test/p4-today.e2e.ts', additions: 20, deletions: 0 }];
    gh.checks['sha-WeHum-Backend-11'] = [{ status: 'in_progress', conclusion: null }];
    gh.ref = `bugfix/${r.code}-${run.id.slice(0, 8)}`;
    const pr = await h().post(`/agent/bug-fix-runs/${run.id}`, { state: 'pr_open', prs: [{ repo: 'backend', number: 11 }], summary: 'The timer was cleared twice.', releaseTarget: ['backend'] }, agent);
    expect(pr.body.data.state).toBe('pr_open');
    expect(await hook('check_suite', { action: 'completed', repository: { name: 'WeHum-Backend' }, check_suite: { head_sha: 'sha-WeHum-Backend-11' } }, 'sha256=bad')).toBe(401);

    gh.checks['sha-WeHum-Backend-11'] = [{ status: 'completed', conclusion: 'success' }];
    expect(await hook('check_suite', { action: 'completed', repository: { name: 'WeHum-Backend' }, check_suite: { head_sha: 'sha-WeHum-Backend-11' } })).toBe(200);
    expect((await runOf(r.id))!.state).toBe('merged');
    expect(gh.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/pulls/11/merge'))!.body).toMatchObject({ merge_method: 'squash', commit_title: expect.stringContaining(r.code) });

    expect(await hook('workflow_run', { action: 'completed', repository: { name: 'WeHum-Backend' }, workflow_run: { name: 'Deploy demo server', conclusion: 'success', run_started_at: new Date(Date.now() + 1000).toISOString() } })).toBe(200);
    expect((await runOf(r.id))!.state).toBe('deployed');
    expect(await statusOf(r.id)).toBe('deployed');
    expect((await h().get(`/v1/admin/bug-reports/${r.id}`, { token: owner })).body.data.status).toBe('resolved'); // client admins see "Fixed"
    expect((await h().get(`/v1/bug-reports/mine/${r.id}`, { token: r.token })).body.data.status).toBe('resolved');
    expect(mails(r.code).map((m) => m.subject)).toEqual([expect.stringContaining('fixing now'), expect.stringContaining('fixed and live (backend)')]);
  });

  it('a protected path waits for approval; Approve & ship merges; an app-only fix waits for the store build', async () => {
    const r = await report();
    const run = (await until(() => runOf(r.id), (x) => !!x))!;
    gh.files['WeHum-App#5'] = [{ filename: 'android/app/build.gradle.kts', additions: 1, deletions: 1 }, { filename: 'test/player_test.dart', additions: 10, deletions: 0 }];
    gh.checks['sha-WeHum-App-5'] = [{ status: 'completed', conclusion: 'success' }];
    gh.ref = `bugfix/${r.code}-${run.id.slice(0, 8)}`;
    await h().post(`/agent/bug-fix-runs/${run.id}`, { state: 'pr_open', prs: [{ repo: 'app', number: 5 }], summary: 'Gradle fix', releaseTarget: ['app'] }, agent);
    const waiting = await runOf(r.id);
    expect(waiting).toMatchObject({ state: 'needs_approval', reason: expect.stringContaining('protected paths: app/android/app/build.gradle.kts') });
    expect(await statusOf(r.id)).toBe('needs_approval');
    expect((await h().get(`/v1/admin/bug-reports?status=fixing`, { token: owner })).body.data.items.map((i: { id: string }) => i.id)).toContain(r.id); // client tab "In progress"
    expect((await h().get('/v1/admin/bug-reports/counts', { token: operator })).body.data.needsApproval).toBeGreaterThan(0);
    expect(mails(r.code).at(-1)!.subject).toContain('approval needed');

    const ok = await h().post(`/v1/admin/bug-fix-runs/${waiting!.id}/approve`, {}, { token: operator });
    expect(ok.status).toBe(200);
    expect(ok.body.data.fix.runs[0]).toMatchObject({ state: 'merged', approvedBy: expect.any(String) });
    expect(gh.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/pulls/5/merge'))!.body).toMatchObject({ sha: 'sha-WeHum-App-5' }); // merges the commit that was checked
    expect((await h().post(`/v1/admin/bug-fix-runs/${waiting!.id}/approve`, {}, { token: operator })).body.error.code).toBe('INVALID_STATE'); // a second click does nothing
    expect(await statusOf(r.id)).toBe('fixed_pending_release');
    expect(mails(r.code).at(-1)!.subject).toContain('app update needed');
  });

  it('CI failure, merge failure, auto-merge off: all wait for the operator', async () => {
    await setFix({ autoMerge: false });
    const r = await report();
    const run = (await until(() => runOf(r.id), (x) => !!x))!;
    gh.files['WeHum-CMS#7'] = [{ filename: 'src/features/x/Page.tsx', additions: 3, deletions: 1 }, { filename: 'src/features/x/Page.test.tsx', additions: 9, deletions: 0 }];
    gh.checks['sha-WeHum-CMS-7'] = [{ status: 'completed', conclusion: 'failure' }];
    gh.ref = `bugfix/${r.code}-${run.id.slice(0, 8)}`;
    await h().post(`/agent/bug-fix-runs/${run.id}`, { state: 'pr_open', prs: [{ repo: 'cms', number: 7 }], releaseTarget: ['cms'] }, agent);
    expect((await runOf(r.id))!.reason).toBe('CI failed on cms\nAuto-merge is off');
    gh.failMerge = true;
    await h().post(`/v1/admin/bug-fix-runs/${run.id}/approve`, {}, { token: operator });
    expect(await runOf(r.id)).toMatchObject({ state: 'needs_approval', reason: expect.stringContaining('Merging cms #7 failed') });
  });

  it('reject closes the PRs; retry with a hint; needs-human and stuck runs go back to New with an email', async () => {
    const r = await report();
    const run = (await until(() => runOf(r.id), (x) => !!x))!;
    gh.files['WeHum-Backend#12'] = [{ filename: 'src/x.ts', additions: 1, deletions: 0 }];
    gh.checks['sha-WeHum-Backend-12'] = [{ status: 'completed', conclusion: 'success' }];
    gh.ref = `bugfix/${r.code}-${run.id.slice(0, 8)}`;
    await h().post(`/agent/bug-fix-runs/${run.id}`, { state: 'pr_open', prs: [{ repo: 'backend', number: 12 }] }, agent);
    expect((await runOf(r.id))!.reason).toContain('No test was added');
    const rej = await h().post(`/v1/admin/bug-fix-runs/${run.id}/reject`, { reason: 'Wrong place' }, { token: operator });
    expect(rej.body.data.fix.runs[0]).toMatchObject({ state: 'rejected', reason: 'Wrong place' });
    expect(gh.calls.some((c) => c.method === 'PATCH' && c.path.endsWith('/pulls/12') && c.body.state === 'closed')).toBe(true);
    expect(await statusOf(r.id)).toBe('new');

    const again = await h().post(`/v1/admin/bug-reports/${r.id}/fix`, { hint: 'It is the player timer' }, { token: operator });
    const run2 = again.body.data.fix.runs[0];
    expect((await h().get(`/agent/bug-fix-runs/${run2.id}`, agent)).body.data.hint).toBe('It is the player timer');
    await h().post(`/agent/bug-fix-runs/${run2.id}`, { state: 'needs_human', reason: 'Cannot reproduce' }, agent);
    expect(await runOf(r.id)).toMatchObject({ state: 'needs_human', reason: 'Cannot reproduce' });
    expect(await statusOf(r.id)).toBe('new');
    expect(mails(r.code).at(-1)!.subject).toContain('could not be fixed automatically');
    expect((await h().post(`/agent/bug-fix-runs/${run2.id}`, { state: 'running' }, agent)).status).toBe(404); // finished runs take no more updates

    const r2 = await report();
    const stuck = (await until(() => runOf(r2.id), (x) => !!x))!;
    await q(`UPDATE bug_fix_runs SET created_at = now() - interval '61 minutes' WHERE id=$1`, [stuck.id]);
    expect(await app.get(BugFixService).sweep()).toEqual({ failed: 1, waiting: 0 });
    expect((await runOf(r2.id))!.state).toBe('failed');

    // a PR whose CI never reports, and an interrupted merge, wait for the operator instead of blocking the report
    await q(`UPDATE bug_fix_runs SET state='pr_open', updated_at = now() - interval '7 hours' WHERE id=$1`, [stuck.id]);
    expect(await app.get(BugFixService).sweep()).toEqual({ failed: 0, waiting: 1 });
    expect(await runOf(r2.id)).toMatchObject({ state: 'needs_approval', reason: 'CI did not finish within 6 hours' });
    expect(await statusOf(r2.id)).toBe('needs_approval');
  });

  it('revert opens a revert PR; the daily cap stops new runs', async () => {
    const r = await report();
    const run = (await until(() => runOf(r.id), (x) => !!x))!;
    gh.files['WeHum-App#8'] = [{ filename: 'lib/x.dart', additions: 1, deletions: 0 }, { filename: 'test/x_test.dart', additions: 1, deletions: 0 }];
    gh.checks['sha-WeHum-App-8'] = [{ status: 'completed', conclusion: 'success' }];
    gh.ref = `bugfix/${r.code}-${run.id.slice(0, 8)}`;
    await h().post(`/agent/bug-fix-runs/${run.id}`, { state: 'pr_open', prs: [{ repo: 'app', number: 8 }], releaseTarget: ['app'] }, agent);
    expect((await runOf(r.id))!.state).toBe('merged');
    const rev = await h().post(`/v1/admin/bug-fix-runs/${run.id}/revert`, {}, { token: operator });
    expect(rev.body.data.fix.runs[0]).toMatchObject({ state: 'reverted', prs: [expect.objectContaining({ revertUrl: 'https://github.com/wehum-test/WeHum-Backend/pull/99' })] });
    expect(gh.calls.find((c) => c.path === '/graphql')!.body.variables).toMatchObject({ id: 'PR_WeHum-App_8' });

    await setFix({ dailyRunCap: 0 });
    const capped = await report();
    await new Promise((x) => setTimeout(x, 300));
    expect(await runOf(capped.id)).toBeUndefined();
    expect(mails(capped.code)[0]!.text).toContain('No fix was started automatically');
    expect((await h().post(`/v1/admin/bug-reports/${capped.id}/fix`, {}, { token: operator })).body.error.code).toBe('RATE_LIMITED');
  });

  it('purge: screenshots of reports closed 90+ days ago are deleted, the text stays', async () => {
    await setFix({ aiAutoFix: false });
    const t = await guest(app);
    await q('UPDATE users SET is_test_account=true WHERE id=$1', [t.me.id]);
    const key = `bug-reports/u/${t.me.id}/old.png`;
    const s3 = app.get(S3Service);
    await s3.putBuffer(key, await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer(), 'image/png');
    const r = (await h().post('/v1/bug-reports', { type: 'ui', severity: 'low', description: 'Old layout glitch here', images: [{ key, auto: true }] }, { token: t.accessToken })).body.data;
    await q(`UPDATE bug_reports SET status='resolved', resolved_at = now() - interval '91 days' WHERE id=$1`, [r.id]);
    expect((await app.get(BugReportsService).purge()).imagesExpired).toBe(1);
    expect(await s3.size(key)).toBeNull();
    expect(await q('SELECT 1 FROM bug_report_images WHERE report_id=$1', [r.id])).toHaveLength(0);
    expect(await q('SELECT 1 FROM bug_reports WHERE id=$1', [r.id])).toHaveLength(1);
  });
});
