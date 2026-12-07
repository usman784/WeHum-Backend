import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type Redis from 'ioredis';
import { v7 as uuid } from 'uuid';
import { AppError } from '../../common/errors';
import { bugFixRuns, bugReportImages, bugReports, users } from '../../db/schema';
import { DRIZZLE, type DB } from '../../infra/core.module';
import { Mailer } from '../../infra/mailer';
import { REDIS } from '../../infra/redis';
import { S3Service } from '../../infra/s3';
import { ConfigService } from '../config/config.service';
import { alertEmails } from './access';
import { alertMail, type AlertKind } from './bug-alerts';
import { codeOf } from './codes';
import { gate } from './gate';
import { ciOf, GitHubClient, REPOS, type Repo } from './github.client';

export interface BugFixConfig { aiAutoFix: boolean; autoFixTypes: string[]; autoFixSeverities: string[]; autoMerge: boolean; dailyRunCap: number }
export interface Pr { repo: Repo; number: number; url: string; nodeId: string; headSha: string; ci: 'pending' | 'success' | 'failure'; additions: number; deletions: number; files: number; merged: boolean; mergedAt: string | null; deployed: boolean; revertUrl: string | null }
type Run = typeof bugFixRuns.$inferSelect;
type Report = typeof bugReports.$inferSelect;

const ACTIVE = ['queued', 'running', 'pr_open', 'needs_approval', 'merging'] as const;
const capKey = () => `bugfix:runs:${new Date().toISOString().slice(0, 10)}`;
const prsOf = (r: Run) => r.prs as Pr[];
const deployable = (r: Run) => (r.releaseTarget as string[]).filter((t) => t !== 'app');

/** The fix pipeline (spec §6): start, agent callbacks, safety gate, CI, merge, deploy, alerts. Operator only. */
@Injectable()
export class BugFixService {
  private readonly log = new Logger('BugFix');
  constructor(
    @Inject(DRIZZLE) private readonly db: DB, @Inject(REDIS) private readonly redis: Redis, private readonly config: ConfigService,
    private readonly gh: GitHubClient, private readonly mailer: Mailer, private readonly s3: S3Service,
  ) {}

  cfg() { return this.config.value<BugFixConfig>('bugFix'); }

  async runsLeft() {
    const used = Number(await this.redis.get(capKey()).catch(() => 0)) || 0;
    return Math.max(0, (await this.cfg()).dailyRunCap - used);
  }

  /** Takes one of today's runs; false when the cap is reached. */
  private async takeSlot() {
    const cap = (await this.cfg()).dailyRunCap;
    const n = await this.redis.incr(capKey());
    if (n === 1) await this.redis.expire(capKey(), 2 * 86_400);
    if (n > cap) { await this.redis.decr(capKey()); return false; }
    return true;
  }

  /** Gives back a slot taken for a run that never started. */
  private async refund() { await this.redis.decr(capKey()).catch(() => null); }

  private emit(topic: string, payload: unknown) { void this.redis.publish('events', JSON.stringify({ topic, payload })).catch(() => null); }

  private async setReport(id: string, status: Report['status']) {
    const done = ['resolved', 'deployed', 'rejected', 'duplicate'].includes(status);
    const [r] = await this.db.update(bugReports).set({ status, resolvedAt: done ? new Date() : null }).where(eq(bugReports.id, id)).returning({ userId: bugReports.userId });
    if (r) this.emit('bugreport:changed', { id, userId: r.userId, status });
  }

  private async update(id: string, set: Partial<typeof bugFixRuns.$inferInsert>) {
    const [r] = await this.db.update(bugFixRuns).set(set).where(eq(bugFixRuns.id, id)).returning();
    return r!;
  }

  private async alert(kind: AlertKind, reportId: string, run?: Run | null) {
    const to = alertEmails();
    if (!to.length) return;
    try {
      const [p] = await this.db.select({ r: bugReports, username: users.username }).from(bugReports).innerJoin(users, eq(users.id, bugReports.userId)).where(eq(bugReports.id, reportId));
      if (!p) return;
      const [img] = await this.db.select({ key: bugReportImages.key }).from(bugReportImages).where(eq(bugReportImages.reportId, reportId)).orderBy(bugReportImages.position).limit(1);
      const shot = img ? await this.s3.presignGet(img.key, 7 * 86_400) : null;
      const m = alertMail(kind, { ...p.r, code: codeOf(p.r), context: p.r.context as Record<string, unknown>, username: p.username },
        run ? { summary: run.summary, reason: run.reason, runUrl: run.runUrl, prs: prsOf(run), releaseTarget: run.releaseTarget as string[] } : {}, shot);
      for (const addr of to) await this.mailer.send({ to: addr, ...m, channel: 'alerts' });
    } catch (e) { this.log.warn(`alert ${kind} ${reportId}: ${(e as Error).message}`); }
  }

  // ── start

  /** After a tester's report is saved: critical/high problems may start a fix and are emailed; the rest wait in the CMS. */
  async onNewReport(reportId: string) {
    try {
      const [r] = await this.db.select().from(bugReports).where(eq(bugReports.id, reportId));
      if (!r || r.type === 'feature' || !r.severity || !['critical', 'high'].includes(r.severity)) return;
      const c = await this.cfg();
      const auto = c.aiAutoFix && c.autoFixTypes.includes(r.type) && c.autoFixSeverities.includes(r.severity) && this.gh.configured && await this.takeSlot();
      if (!auto) return void await this.alert('new', r.id);
      const run = await this.start(r, 'auto').catch(async (e) => { await this.refund(); throw e; });
      if (run.state !== 'failed') await this.alert('started', r.id, run);
    } catch (e) { this.log.warn(`auto start ${reportId}: ${(e as Error).message}`); }
  }

  /** "Start fix" in the CMS (also "Retry with hint"). */
  async operatorStart(reportId: string, hint?: string) {
    const [r] = await this.db.select().from(bugReports).where(eq(bugReports.id, reportId));
    if (!r) throw new AppError('NOT_FOUND', 'Report not found');
    if (r.type === 'feature') throw new AppError('INVALID_STATE', 'Suggestions are not fixed automatically');
    if (!this.gh.configured) throw new AppError('INVALID_STATE', 'GitHub is not configured on this server');
    if (!await this.takeSlot()) throw new AppError('RATE_LIMITED', 'Today’s run limit is reached');
    return this.start(r, 'admin', hint).catch(async (e) => { await this.refund(); throw e; });
  }

  private async start(r: Report, trigger: 'auto' | 'admin', hint?: string) {
    const id = uuid();
    const run = await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`bugfix:${r.id}`}))`);
      const [busy] = await tx.select({ id: bugFixRuns.id }).from(bugFixRuns).where(and(eq(bugFixRuns.reportId, r.id), inArray(bugFixRuns.state, [...ACTIVE])));
      if (busy) throw new AppError('ALREADY_EXISTS', 'A fix is already running for this report');
      const [row] = await tx.insert(bugFixRuns).values({ id, reportId: r.id, trigger, hint: hint ?? null }).returning();
      return row!;
    });
    await this.setReport(r.id, 'fixing');
    try {
      await this.gh.dispatch({ reportId: r.id, runId: id, code: codeOf(r) });
      return run;
    } catch (e) {
      await this.refund();
      return this.fail(run, `Could not start the GitHub workflow: ${(e as Error).message}`, 'failed');
    }
  }

  private async fail(run: Run, reason: string, state: 'failed' | 'needs_human') {
    // only a run that is still queued/running: a sweep must not undo a run that just opened its PR
    const [out] = await this.db.update(bugFixRuns).set({ state, reason: reason.slice(0, 2000), finishedAt: new Date() })
      .where(and(eq(bugFixRuns.id, run.id), inArray(bugFixRuns.state, ['queued', 'running']))).returning();
    if (!out) return (await this.db.select().from(bugFixRuns).where(eq(bugFixRuns.id, run.id)))[0]!;
    await this.setReport(run.reportId, 'new');
    await this.alert('failed', run.reportId, out);
    return out;
  }

  // ── agent (the GitHub Action)

  private async activeRun(runId: string, states: readonly Run['state'][]) {
    const [run] = await this.db.select().from(bugFixRuns).where(eq(bugFixRuns.id, runId));
    if (!run || !states.includes(run.state)) throw new AppError('NOT_FOUND', 'No such run in progress');
    return run;
  }

  /** The ticket the Action works from: report, context and 15-minute image links. */
  async ticket(runId: string) {
    const run = await this.activeRun(runId, ['queued', 'running']);
    const [r] = await this.db.select().from(bugReports).where(eq(bugReports.id, run.reportId));
    const imgs = await this.db.select().from(bugReportImages).where(eq(bugReportImages.reportId, run.reportId)).orderBy(bugReportImages.position);
    return {
      runId, hint: run.hint,
      report: { id: r!.id, code: codeOf(r!), type: r!.type, severity: r!.severity, title: r!.title, description: r!.description, screen: r!.screen, flavor: r!.flavor, context: r!.context, createdAt: r!.createdAt.toISOString() },
      images: await Promise.all(imgs.map(async (i, n) => ({ name: `image-${n + 1}.${i.key.split('.').pop()}`, url: await this.s3.presignGet(i.key, 900), screenshot: i.auto }))),
    };
  }

  async agentUpdate(runId: string, b: { state: 'running' | 'pr_open' | 'needs_human' | 'failed'; runUrl?: string; reason?: string; summary?: string; prs?: { repo: Repo; number: number }[]; releaseTarget?: Repo[] }) {
    const run = await this.activeRun(runId, ['queued', 'running']);
    if (b.state === 'running') return this.update(run.id, { state: 'running', runUrl: b.runUrl ?? run.runUrl });
    if (b.state !== 'pr_open') {
      return this.fail(await this.update(run.id, { summary: b.summary ?? null, runUrl: b.runUrl ?? run.runUrl }), b.reason ?? (b.state === 'needs_human' ? 'The fix needs a human' : 'The run failed'), b.state);
    }
    const prs: Pr[] = [];
    const files: { repo: Repo; files: { filename: string; additions: number; deletions: number }[] }[] = [];
    const [report] = await this.db.select().from(bugReports).where(eq(bugReports.id, run.reportId));
    const branch = `bugfix/${codeOf(report!)}-${run.id.slice(0, 8)}`; // the branch open-prs.sh pushes for this run
    for (const p of b.prs ?? []) {
      const [pull, f] = await Promise.all([this.gh.pull(p.repo, p.number), this.gh.pullFiles(p.repo, p.number)]);
      // a caller holding the agent token must not be able to point the run at some other PR
      if (pull.state !== 'open' || pull.merged || pull.head.ref !== branch) throw new AppError('VALIDATION_FAILED', `${p.repo} #${p.number} is not the open pull request of this run`);
      prs.push({ repo: p.repo, number: p.number, url: pull.html_url, nodeId: pull.node_id, headSha: pull.head.sha, ci: 'pending', additions: pull.additions, deletions: pull.deletions, files: pull.changed_files, merged: false, mergedAt: null, deployed: false, revertUrl: null });
      files.push({ repo: p.repo, files: f });
    }
    const g = gate(files, true);
    const release = [...new Set(b.releaseTarget?.length ? b.releaseTarget : prs.map((p) => p.repo))];
    await this.update(run.id, { state: 'pr_open', prs, summary: b.summary ?? null, gate: g, releaseTarget: release, runUrl: b.runUrl ?? run.runUrl });
    for (const p of prs) await this.refreshCi(run.id, p.repo, p.headSha);
    return this.evaluate(run.id);
  }

  // ── CI, gate, merge

  private async refreshCi(runId: string, repo: Repo, sha: string) {
    const ci = ciOf((await this.gh.checkRuns(repo, sha)).check_runs);
    await this.db.execute(sql`UPDATE bug_fix_runs SET prs = (SELECT jsonb_agg(CASE WHEN e->>'repo' = ${repo} AND e->>'headSha' = ${sha} THEN e || jsonb_build_object('ci', ${ci}::text) ELSE e END) FROM jsonb_array_elements(prs) e) WHERE id = ${runId}`);
  }

  /** Once CI has finished on every PR: merge when every rule passes and auto-merge is on, else ask the operator. */
  async evaluate(runId: string) {
    const c = await this.cfg();
    const decision = await this.db.transaction(async (tx) => {
      const [run] = await tx.select().from(bugFixRuns).where(eq(bugFixRuns.id, runId)).for('update');
      if (!run || run.state !== 'pr_open') return null;
      const prs = prsOf(run);
      if (prs.some((p) => p.ci === 'pending')) return null;
      const reasons = [...((run.gate as { reasons?: string[] } | null)?.reasons ?? [])];
      if (prs.some((p) => p.ci === 'failure')) reasons.unshift(`CI failed on ${prs.filter((p) => p.ci === 'failure').map((p) => p.repo).join(', ')}`);
      if (!c.autoMerge) reasons.push('Auto-merge is off');
      if (!c.aiAutoFix) reasons.push('Auto-fix is switched off');
      if (reasons.length) { await tx.update(bugFixRuns).set({ state: 'needs_approval', reason: reasons.join('\n') }).where(eq(bugFixRuns.id, runId)); return 'approval' as const; }
      await tx.update(bugFixRuns).set({ state: 'merging' }).where(eq(bugFixRuns.id, runId));
      return 'merge' as const;
    });
    if (decision === 'approval') { const run = await this.activeRun(runId, ['needs_approval']); await this.setReport(run.reportId, 'needs_approval'); await this.alert('approval', run.reportId, run); return run; }
    if (decision === 'merge') return this.merge(runId, null);
    const [run] = await this.db.select().from(bugFixRuns).where(eq(bugFixRuns.id, runId));
    return run!;
  }

  /** Merges every PR of the run, backend first. Called by the gate or by "Approve & ship". */
  private async merge(runId: string, adminId: string | null) {
    const run = await this.activeRun(runId, ['merging']);
    const [r] = await this.db.select().from(bugReports).where(eq(bugReports.id, run.reportId));
    const prs = [...prsOf(run)].sort((a, b) => REPOS.indexOf(a.repo) - REPOS.indexOf(b.repo));
    for (const p of prs) {
      if (p.merged) continue;
      try {
        const at = new Date().toISOString();
        await this.gh.merge(p.repo, p.number, `fix: ${codeOf(r!)} ${(r!.title ?? r!.description.split('\n')[0]!).slice(0, 60)}`, p.headSha);
        Object.assign(p, { merged: true, mergedAt: at });
        await this.update(run.id, { prs });
      } catch (e) {
        const out = await this.update(run.id, { state: 'needs_approval', reason: `Merging ${p.repo} #${p.number} failed: ${(e as Error).message}` });
        await this.setReport(run.reportId, 'needs_approval');
        await this.alert('approval', run.reportId, out);
        return out;
      }
    }
    const out = await this.update(run.id, { state: 'merged', approvedBy: adminId, reason: null });
    if (!deployable(out).length) {
      await this.update(run.id, { finishedAt: new Date() });
      await this.setReport(run.reportId, 'fixed_pending_release');
      await this.alert('app_release', run.reportId, out);
    }
    return out;
  }

  async approve(runId: string, adminId: string) {
    // one approve wins: a double click or a racing webhook finds the run already merging
    const [run] = await this.db.update(bugFixRuns).set({ state: 'merging' }).where(and(eq(bugFixRuns.id, runId), eq(bugFixRuns.state, 'needs_approval'))).returning();
    if (!run) throw new AppError('INVALID_STATE', 'This fix is not waiting for approval');
    await this.setReport(run.reportId, 'fixing');
    return this.merge(runId, adminId);
  }

  async reject(runId: string, reason: string) {
    const run = await this.activeRun(runId, ['needs_approval', 'pr_open']);
    for (const p of prsOf(run)) await this.gh.close(p.repo, p.number).catch((e) => this.log.warn(`close ${p.repo}#${p.number}: ${(e as Error).message}`));
    const out = await this.update(run.id, { state: 'rejected', reason, finishedAt: new Date() });
    await this.setReport(run.reportId, 'new');
    return out;
  }

  /** Opens a revert PR for each merged PR. Reverts always need a human merge in GitHub. */
  async revert(runId: string) {
    const run = await this.activeRun(runId, ['merged', 'deployed']);
    const [r] = await this.db.select().from(bugReports).where(eq(bugReports.id, run.reportId));
    const prs = prsOf(run);
    for (const p of prs.filter((x) => x.merged && !x.revertUrl)) {
      p.revertUrl = await this.gh.revert(p.nodeId, `Revert fix for ${codeOf(r!)}`);
      await this.update(run.id, { prs }); // a later failure must not open a second revert for this PR
    }
    const out = await this.update(run.id, { state: 'reverted', prs, finishedAt: new Date() });
    await this.setReport(run.reportId, 'new');
    return out;
  }

  // ── GitHub webhooks

  async onCheckSuite(repoName: string, sha: string) {
    const repo = this.gh.repoOf(repoName);
    if (!repo) return;
    const runs = await this.db.select().from(bugFixRuns).where(and(eq(bugFixRuns.state, 'pr_open'), sql`${bugFixRuns.prs} @> ${JSON.stringify([{ repo, headSha: sha }])}::jsonb`));
    for (const run of runs) { await this.refreshCi(run.id, repo, sha); await this.evaluate(run.id); }
  }

  /** A successful "Deploy demo server" run on main: merged fixes in that repo started before it are live. */
  async onDeploy(repoName: string, startedAt: Date) {
    const repo = this.gh.repoOf(repoName);
    if (!repo || repo === 'app') return;
    const runs = await this.db.select().from(bugFixRuns).where(and(eq(bugFixRuns.state, 'merged'), sql`${bugFixRuns.prs} @> ${JSON.stringify([{ repo, merged: true }])}::jsonb`));
    for (const run of runs) {
      const prs = prsOf(run);
      for (const p of prs) if (p.repo === repo && p.merged && p.mergedAt && new Date(p.mergedAt) <= startedAt) p.deployed = true;
      const live = deployable(run).every((t) => prs.some((p) => p.repo === t && p.deployed) || !prs.some((p) => p.repo === t));
      const out = await this.update(run.id, { prs, ...(live && { state: 'deployed' as const, finishedAt: new Date() }) });
      if (!live) continue;
      const needsApp = (run.releaseTarget as string[]).includes('app');
      await this.setReport(run.reportId, needsApp ? 'fixed_pending_release' : 'deployed');
      await this.alert(needsApp ? 'app_release' : 'deployed', run.reportId, out);
    }
  }

  /**
   * Scheduler sweep: queued/running for an hour → failed; PR open without a CI result for 6 hours, or a merge
   * interrupted for 30 minutes → waits for the operator (who can approve again or reject).
   */
  async sweep() {
    const stuck = await this.db.select().from(bugFixRuns).where(and(inArray(bugFixRuns.state, ['queued', 'running']), lt(bugFixRuns.createdAt, sql`now() - interval '60 minutes'`)));
    for (const run of stuck) await this.fail(run, 'The run did not report back within an hour', 'failed');
    const waiting = await this.db.update(bugFixRuns).set({ state: 'needs_approval', reason: sql`CASE WHEN ${bugFixRuns.state} = 'merging' THEN 'The merge was interrupted' ELSE 'CI did not finish within 6 hours' END` })
      .where(or(
        and(eq(bugFixRuns.state, 'pr_open'), lt(bugFixRuns.updatedAt, sql`now() - interval '6 hours'`)),
        and(eq(bugFixRuns.state, 'merging'), lt(bugFixRuns.updatedAt, sql`now() - interval '30 minutes'`)),
      )).returning();
    for (const run of waiting) { await this.setReport(run.reportId, 'needs_approval'); await this.alert('approval', run.reportId, run); }
    return { failed: stuck.length, waiting: waiting.length };
  }

  async runsFor(reportId: string) {
    const rows = await this.db.select().from(bugFixRuns).where(eq(bugFixRuns.reportId, reportId)).orderBy(desc(bugFixRuns.createdAt));
    return rows.map((r) => ({
      id: r.id, trigger: r.trigger, state: r.state, hint: r.hint, runUrl: r.runUrl, summary: r.summary, reason: r.reason, gate: r.gate,
      releaseTarget: r.releaseTarget, approvedBy: r.approvedBy, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null,
      prs: prsOf(r).map(({ nodeId: _n, ...p }) => p),
    }));
  }
}
