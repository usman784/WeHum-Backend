import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type Redis from 'ioredis';
import { analyticsEvents, dailyAggregates } from '../../db/schema';
import { AppError } from '../../common/errors';
import type { AppUser } from '../../common/auth';
import { DRIZZLE, type DB } from '../../infra/core.module';
import { REDIS } from '../../infra/redis';
import { PushService } from '../push/push.service';
import { AFTER_LAUNCH, byRealUser, isInternal, realMeditations } from './real-users';
import { realMoneyEventSql as REAL_MONEY } from '../subscriptions/paying';

export interface EventIn { name: string; props?: Record<string, unknown>; at?: string; key?: string }
const DAY = 86_400_000;
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDay = (d: string, n: number) => utcDay(Date.parse(`${d}T00:00:00Z`) + n * DAY);
export const FUNNEL = ['installed', 'introDone', 'firstMeditation', 'continuedFree', 'trialStarted', 'savedAccount', 'paid'] as const;
type Funnel = Record<(typeof FUNNEL)[number], number>;

@Injectable()
export class AnalyticsService {
  private readonly log = new Logger('Analytics');
  constructor(@Inject(DRIZZLE) private readonly db: DB, @Inject(REDIS) private readonly redis: Redis, private readonly push: PushService) {}

  // ───────────── ingest (fire and forget: the app never waits for this)
  /** Product events from the app (≤ 50 per call). `push_open` is also counted on the notification. */
  async ingest(user: AppUser, events: EventIn[], meta: { platform?: string; appVersion?: string }) {
    const now = Date.now();
    const rows = events.map((e) => {
      const at = e.at ? Math.min(Date.parse(e.at), now) : now;
      return { userId: user.id, installId: user.installId ?? null, name: e.name, props: { ...(e.props ?? {}), ...(e.key ? { key: e.key } : {}) }, platform: (meta.platform === 'android' ? 'android' : meta.platform === 'ios' ? 'ios' : null) as 'ios' | 'android' | null, appVersion: meta.appVersion?.slice(0, 20) ?? null, at: new Date(Number.isNaN(at) ? now : Math.max(at, now - 7 * DAY)) };
    });
    await this.db.insert(analyticsEvents).values(rows);
    for (const e of events) if (e.name === 'push_open' && e.key) await this.push.markOpened(user.id, e.key).catch(() => false);
    return rows.length;
  }

  // ───────────── rollup (spec §6.4)
  /** One day, UTC. Idempotent: the row is replaced. `today` also takes the day's peak of people meditating together. */
  async rollup(date: string) {
    const from = new Date(`${date}T00:00:00Z`), to = new Date(from.getTime() + DAY);
    const r = (q: ReturnType<typeof sql>) => this.db.execute<Record<string, string | number | null>>(q).then((x) => x.rows);
    const [[med], [active], [newUsers], [trials], [paid], [cancel], [revenue], countries, themes, [funnelRow]] = await Promise.all([
      r(sql`SELECT count(*) FILTER (WHERE counted)::int AS meditations, coalesce(sum(duration_sec) FILTER (WHERE counted), 0)::int / 60 AS minutes, count(*) FILTER (WHERE counted AND kind = 'group')::int AS grp FROM meditations WHERE started_at >= ${from} AND started_at < ${to} AND ${byRealUser('user_id')}`),
      r(sql`SELECT count(DISTINCT uid)::int AS n FROM (SELECT user_id AS uid FROM meditations WHERE started_at >= ${from} AND started_at < ${to} AND ${byRealUser('user_id')} UNION SELECT user_id FROM analytics_events WHERE name = 'app_open' AND at >= ${from} AND at < ${to} AND user_id IS NOT NULL AND ${byRealUser('user_id')}) a`),
      r(sql`SELECT count(*)::int AS n FROM users u WHERE created_at >= ${from} AND created_at < ${to} AND NOT ${isInternal('u')}`),
      r(sql`SELECT count(*)::int AS n FROM subscription_events WHERE type = 'INITIAL_PURCHASE' AND period_type = 'trial' AND event_at >= ${from} AND event_at < ${to} AND ${byRealUser('user_id')}`),
      r(this.paidSql(from, to)),
      r(sql`SELECT count(*)::int AS n FROM subscription_events WHERE type = 'CANCELLATION' AND event_at >= ${from} AND event_at < ${to} AND ${byRealUser('user_id')}`),
      r(sql`SELECT coalesce(sum(price_usd), 0)::text AS n FROM subscription_events WHERE type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE') AND price_usd > 0 AND event_at >= ${from} AND event_at < ${to} AND ${byRealUser('user_id')} AND ${REAL_MONEY('subscription_events')}`),
      r(sql`SELECT coalesce(country, '??') AS k, count(DISTINCT user_id)::int AS n FROM meditations WHERE counted AND started_at >= ${from} AND started_at < ${to} AND ${byRealUser('user_id')} GROUP BY 1`),
      r(sql`SELECT t.name AS k, coalesce(sum(m.duration_sec), 0)::int / 60 AS n FROM meditations m JOIN sessions s ON s.id = m.session_id JOIN themes t ON t.id = s.theme_id WHERE m.counted AND m.started_at >= ${from} AND m.started_at < ${to} AND ${byRealUser('m.user_id')} GROUP BY 1`),
      r(sql`SELECT
        (SELECT count(*) FROM users u WHERE created_at >= ${from} AND created_at < ${to} AND NOT ${isInternal('u')})::int AS "installed",
        (SELECT count(DISTINCT user_id) FROM analytics_events WHERE name = 'intro_done' AND at >= ${from} AND at < ${to} AND ${byRealUser('user_id')})::int AS "introDone",
        (SELECT count(*) FROM user_stats WHERE first_meditation_at >= ${from} AND first_meditation_at < ${to} AND ${byRealUser('user_id')})::int AS "firstMeditation",
        (SELECT count(DISTINCT user_id) FROM analytics_events WHERE name = 'continued_free' AND at >= ${from} AND at < ${to} AND ${byRealUser('user_id')})::int AS "continuedFree",
        (SELECT count(DISTINCT user_id) FROM analytics_events WHERE name = 'account_saved' AND at >= ${from} AND at < ${to} AND ${byRealUser('user_id')})::int AS "savedAccount"`),
    ]);
    const peak = Math.max(Number(await this.redis.get(`live:peak:${date}`)) || 0, 0);
    const values = {
      date, meditations: Number(med!.meditations), minutes: Number(med!.minutes), groupMeditations: Number(med!.grp), activeUsers: Number(active!.n), newUsers: Number(newUsers!.n),
      newTrials: Number(trials!.n), newPaid: Number(paid!.n), cancellations: Number(cancel!.n), revenueUsd: String(revenue!.n),
      countries: Object.fromEntries(countries.map((c) => [String(c.k), Number(c.n)])), byTheme: Object.fromEntries(themes.map((t) => [String(t.k), Number(t.n)])),
      funnel: { installed: Number(funnelRow!.installed), introDone: Number(funnelRow!.introDone), firstMeditation: Number(funnelRow!.firstMeditation), continuedFree: Number(funnelRow!.continuedFree), trialStarted: Number(trials!.n), savedAccount: Number(funnelRow!.savedAccount), paid: Number(paid!.n) } satisfies Funnel,
    };
    const { date: _date, ...set } = values;
    void _date;
    await this.db.insert(dailyAggregates).values({ ...values, peakLive: peak }).onConflictDoUpdate({ target: dailyAggregates.date, set: { ...set, peakLive: sql`greatest(${dailyAggregates.peakLive}, ${peak})`, updatedAt: new Date() } });
    return values;
  }

  /** Hourly job: today, plus yesterday until its final run (00:30 UTC) has happened. */
  async rollupRecent(now = Date.now()) {
    const today = utcDay(now);
    await this.rollup(today);
    if (now - Date.parse(`${today}T00:00:00Z`) < 90 * 60_000) await this.rollup(addDay(today, -1));
  }

  // ───────────── admin reads (daily_aggregates)
  private async days(from: string, to: string) {
    const res = await this.db.execute<{ date: string; meditations: number; minutes: number; group_meditations: number; active_users: number; new_users: number; new_trials: number; new_paid: number; cancellations: number; revenue_usd: string; peak_live: number; countries: Record<string, number>; by_theme: Record<string, number>; funnel: Partial<Funnel> }>(
      sql`SELECT date::text, meditations, minutes, group_meditations, active_users, new_users, new_trials, new_paid, cancellations, revenue_usd::text, peak_live, countries, by_theme, funnel FROM daily_aggregates WHERE date >= ${from} AND date <= ${to} ORDER BY date`);
    return res.rows;
  }

  /** The day `now` falls on in `tz` (YYYY-MM-DD). */
  private dayIn(now: number, tz: string) { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }

  /** Numbers count from the day the app went live (Settings → release date); nothing earlier is shown. */
  private async releaseDay(): Promise<string | null> {
    const r = await this.db.execute<{ v: string | null }>(sql`SELECT value->>'releaseDate' AS v FROM app_config WHERE key = 'main'`);
    return r.rows[0]?.v ?? null;
  }

  /** Start of local day `d` in `tz` as a timestamp expression. */
  private start(d: string, tz: string) { return sql`(${d}::date::timestamp AT TIME ZONE ${tz})`; }

  /** Distinct real people active in the local days [a, b]: they meditated or opened the app (each person once, however many days). */
  private async distinct(a: string, b: string, tz: string, rel: string | null) {
    const lo = rel && rel > a ? rel : a;
    if (lo > b) return null;
    const r = await this.db.execute<{ n: number }>(sql`SELECT count(DISTINCT uid)::int AS n FROM (
      SELECT user_id AS uid FROM meditations WHERE started_at >= ${this.start(lo, tz)} AND started_at < ${this.start(addDay(b, 1), tz)} AND ${byRealUser('user_id')}
      UNION SELECT user_id FROM analytics_events WHERE name = 'app_open' AND user_id IS NOT NULL AND at >= ${this.start(lo, tz)} AND at < ${this.start(addDay(b, 1), tz)} AND ${byRealUser('user_id')}) a`);
    return r.rows[0]?.n ?? 0;
  }

  /** Totals for the local days [a, b]. */
  private async totals(a: string, b: string, tz: string, rel: string | null) {
    const lo = rel && rel > a ? rel : a;
    if (lo > b) return null;
    const from = this.start(lo, tz), to = this.start(addDay(b, 1), tz);
    const [m] = (await this.db.execute<{ meditations: number; minutes: number }>(sql`SELECT count(*) FILTER (WHERE counted)::int AS meditations, (coalesce(sum(duration_sec) FILTER (WHERE counted), 0) / 60)::int AS minutes FROM meditations WHERE started_at >= ${from} AND started_at < ${to} AND ${byRealUser('user_id')}`)).rows;
    const [p] = (await this.db.execute<{ n: number }>(this.paidSql(from, to))).rows;
    return { meditations: m?.meditations ?? 0, minutes: m?.minutes ?? 0, newPaid: p?.n ?? 0 };
  }

  /**
   * New paying members: real store purchases only (a trial that converts counts once, when it first pays). Free gifts, founding grants and
   * website members come from RevenueCat as promotional, are not purchases and never appear here.
   */
  private paidSql(from: unknown, to: unknown) {
    return sql`SELECT (
      (SELECT count(*) FROM subscription_events WHERE type = 'INITIAL_PURCHASE' AND period_type IN ('normal','intro') AND event_at >= ${from} AND event_at < ${to} AND ${byRealUser('user_id')} AND ${REAL_MONEY('subscription_events')})
      + (SELECT count(*) FROM subscription_events c WHERE c.type = 'RENEWAL' AND c.event_at >= ${from} AND c.event_at < ${to} AND ${byRealUser('c.user_id')} AND ${REAL_MONEY('c')}
          AND EXISTS (SELECT 1 FROM subscription_events t WHERE t.user_id = c.user_id AND t.type = 'INITIAL_PURCHASE' AND t.period_type = 'trial' AND t.event_at < c.event_at)
          AND NOT EXISTS (SELECT 1 FROM subscription_events p WHERE p.user_id = c.user_id AND p.type = 'RENEWAL' AND p.event_at < c.event_at))
      )::int AS n`;
  }

  async trends(period: number, tz = 'UTC', now = Date.now()) {
    const rel = await this.releaseDay();
    const to = this.dayIn(now, tz);
    let from = addDay(to, -(period - 1));
    const clamped = !!rel && rel > from;
    if (clamped) from = rel! > to ? to : rel!;
    const len = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
    const prevFrom = addDay(from, -len), prevTo = addDay(from, -1);
    const f = this.start(from, tz), t = rel && rel > to ? f : this.start(addDay(to, 1), tz); // before launch nothing is counted
    const real = (c: string) => byRealUser(c);
    const rows = <T>(q: ReturnType<typeof sql>) => this.db.execute(q).then((r) => r.rows as T[]);
    const [med, active, newUsers, themes, countries, peak, cur, prev, uCur, uPrev, dau, dauPrev, wau, wauPrev, mau, mauPrev] = await Promise.all([
      rows<{ d: string; grp: number; total: number; minutes: number }>(sql`SELECT (started_at AT TIME ZONE ${tz})::date::text AS d, count(*) FILTER (WHERE counted)::int AS total, count(*) FILTER (WHERE counted AND kind = 'group')::int AS grp, (coalesce(sum(duration_sec) FILTER (WHERE counted), 0) / 60)::int AS minutes FROM meditations WHERE started_at >= ${f} AND started_at < ${t} AND ${real('user_id')} GROUP BY 1`),
      rows<{ d: string; n: number }>(sql`SELECT d, count(DISTINCT uid)::int AS n FROM (
        SELECT user_id AS uid, (started_at AT TIME ZONE ${tz})::date::text AS d FROM meditations WHERE started_at >= ${f} AND started_at < ${t} AND ${real('user_id')}
        UNION SELECT user_id, (at AT TIME ZONE ${tz})::date::text FROM analytics_events WHERE name = 'app_open' AND user_id IS NOT NULL AND at >= ${f} AND at < ${t} AND ${real('user_id')}) a GROUP BY d`),
      rows<{ d: string; n: number }>(sql`SELECT (created_at AT TIME ZONE ${tz})::date::text AS d, count(*)::int AS n FROM users u WHERE created_at >= ${f} AND created_at < ${t} AND NOT ${isInternal('u')} GROUP BY 1`),
      rows<{ k: string; n: number }>(sql`SELECT th.name AS k, (coalesce(sum(m.duration_sec), 0) / 60)::int AS n FROM meditations m JOIN sessions s ON s.id = m.session_id JOIN themes th ON th.id = s.theme_id WHERE m.counted AND m.started_at >= ${f} AND m.started_at < ${t} AND ${real('m.user_id')} GROUP BY 1`),
      rows<{ k: string; n: number }>(sql`SELECT coalesce(country, '??') AS k, count(DISTINCT user_id)::int AS n FROM meditations WHERE counted AND started_at >= ${f} AND started_at < ${t} AND ${real('user_id')} GROUP BY 1`),
      rows<{ n: number }>(sql`SELECT coalesce(max(peak_live), 0)::int AS n FROM daily_aggregates WHERE date >= ${from}::date AND date <= ${to}::date`),
      this.totals(from, to, tz, rel), clamped ? null : this.totals(prevFrom, prevTo, tz, rel),
      this.distinct(from, to, tz, rel), clamped ? null : this.distinct(prevFrom, prevTo, tz, rel),
      this.distinct(to, to, tz, rel), this.distinct(addDay(to, -1), addDay(to, -1), tz, rel),
      this.distinct(addDay(to, -6), to, tz, rel), this.distinct(addDay(to, -13), addDay(to, -7), tz, rel),
      this.distinct(addDay(to, -29), to, tz, rel), this.distinct(addDay(to, -59), addDay(to, -30), tz, rel),
    ]);
    const kpi = (value: number | null, previous: number | null) => ({ value, previous, deltaPct: value !== null && previous ? Math.round(((value - previous) / previous) * 1000) / 10 : null });
    const avg = (x: { meditations: number; minutes: number } | null) => (x && x.meditations ? Math.round((x.minutes / x.meditations) * 10) / 10 : null);
    const medBy = new Map(med.map((r) => [r.d, r])), actBy = new Map(active.map((r) => [r.d, r.n])), newBy = new Map(newUsers.map((r) => [r.d, r.n]));
    const perDay = Array.from({ length: len }, (_, i) => {
      const date = addDay(from, i), m = medBy.get(date);
      return { date, solo: (m?.total ?? 0) - (m?.grp ?? 0), group: m?.grp ?? 0, minutes: m?.minutes ?? 0, activeUsers: actBy.get(date) ?? 0, newUsers: newBy.get(date) ?? 0 };
    });
    const top = (list: { k: string; n: number }[], n: number) => {
      const all = list.map((x) => [x.k, Number(x.n)] as const).sort((a, b) => b[1] - a[1]); const total = all.reduce((s, [, v]) => s + v, 0);
      const head = all.slice(0, n).map(([name, value]) => ({ name, value, share: total ? value / total : 0 }));
      const rest = all.slice(n).reduce((s, [, v]) => s + v, 0);
      return rest ? [...head, { name: 'Other', value: rest, share: rest / total }] : head;
    };
    return {
      period, from, to, tz, launchedFrom: rel,
      kpis: {
        activeUsers: kpi(uCur, uPrev), meditations: kpi(cur?.meditations ?? 0, prev?.meditations ?? null), minutes: kpi(cur?.minutes ?? 0, prev?.minutes ?? null),
        avgLengthMin: kpi(avg(cur), avg(prev)), newPaying: kpi(cur?.newPaid ?? 0, prev?.newPaid ?? null),
        dau: kpi(dau, dauPrev), wau: kpi(wau, wauPrev), mau: kpi(mau, mauPrev),
      },
      perDay,
      byTheme: top(themes, 5).map((x) => ({ theme: x.name, minutes: x.value, share: x.share })),
      countries: top(countries, 4).map((c) => ({ country: c.name, members: c.value, share: c.share })),
      peakLive: peak[0]?.n ?? 0,
    };
  }

  /**
   * A cohort funnel: the real people who installed in the period (their first launch made the account) and, for each of them, whether
   * they ever reached each step. Every step is a share of the same people, so a later step can never be larger than "installed".
   * Uses the events the app really sends (`onboarding_complete`, `account_link`) and RevenueCat purchases.
   */
  async funnel(period: number, tz = 'UTC', now = Date.now()) {
    const rel = await this.releaseDay();
    const to = this.dayIn(now, tz);
    let from = addDay(to, -(period - 1));
    if (rel && rel > from) from = rel > to ? to : rel;
    const f = this.start(from, tz), t = rel && rel > to ? f : this.start(addDay(to, 1), tz);
    const [r] = (await this.db.execute<Funnel>(sql`WITH c AS (SELECT u.id, u.is_guest FROM users u WHERE u.created_at >= ${f} AND u.created_at < ${t} AND u.deleted_at IS NULL AND NOT ${isInternal('u')}),
      s AS (SELECT c.id, c.is_guest,
        EXISTS (SELECT 1 FROM analytics_events a WHERE a.user_id = c.id AND a.name IN ('onboarding_complete', 'intro_done')) AS intro,
        EXISTS (SELECT 1 FROM user_stats us WHERE us.user_id = c.id AND us.first_meditation_at IS NOT NULL) AS med,
        EXISTS (SELECT 1 FROM subscription_events e WHERE e.user_id = c.id AND e.type = 'INITIAL_PURCHASE' AND e.period_type = 'trial') AS trial,
        EXISTS (SELECT 1 FROM subscription_events e WHERE e.user_id = c.id AND ((e.type = 'INITIAL_PURCHASE' AND e.period_type IN ('normal','intro')) OR e.type = 'RENEWAL')) AS paid,
        EXISTS (SELECT 1 FROM analytics_events a WHERE a.user_id = c.id AND a.name IN ('account_link', 'account_saved')) AS linked
      FROM c)
      SELECT count(*)::int AS "installed", count(*) FILTER (WHERE intro)::int AS "introDone", count(*) FILTER (WHERE med)::int AS "firstMeditation",
        count(*) FILTER (WHERE intro AND NOT trial AND NOT paid)::int AS "continuedFree", count(*) FILTER (WHERE trial)::int AS "trialStarted",
        count(*) FILTER (WHERE linked OR NOT is_guest)::int AS "savedAccount", count(*) FILTER (WHERE paid)::int AS "paid" FROM s`)).rows;
    const total = r ?? (Object.fromEntries(FUNNEL.map((k) => [k, 0])) as Funnel);
    const base = Number(total.installed);
    return { period, from, to, tz, steps: FUNNEL.map((k) => ({ key: k, count: Number(total[k]), share: base ? Number(total[k]) / base : null })) };
  }

  /**
   * D1 / D7 / D30 (rolling): of the real people who joined at least N days ago (last 30 days of joiners old enough, never before the
   * release date), the share who meditated again N days or more after joining. "Or more" keeps D1 ≥ D7 ≥ D30 for the same people,
   * where "exactly on day N" jumped around with few users. Cached 10 min.
   */
  async retention(now = Date.now()) {
    const key = `retention:${utcDay(now)}`;
    const hit = await this.redis.get(key).catch(() => null);
    if (hit) return JSON.parse(hit);
    const out: { day: number; cohort: number; retained: number; rate: number | null }[] = [];
    const rel = await this.releaseDay();
    for (const n of [1, 7, 30]) {
      const lastJoin = addDay(utcDay(now), -n);
      let firstJoin = addDay(lastJoin, -29); // 30 daily cohorts that are old enough
      if (rel && rel > firstJoin) firstJoin = rel;
      const [row] = firstJoin > lastJoin ? [{ cohort: 0, retained: 0 }] : (await this.db.execute<{ cohort: number; retained: number }>(sql`
        SELECT count(*)::int AS cohort,
               count(*) FILTER (WHERE EXISTS (SELECT 1 FROM meditations m WHERE m.user_id = u.id AND m.counted AND m.started_at >= u.created_at + make_interval(days => ${n}::int)))::int AS retained
        FROM users u WHERE NOT ${isInternal('u')} AND u.deleted_at IS NULL AND (u.created_at AT TIME ZONE 'UTC')::date BETWEEN ${firstJoin}::date AND ${lastJoin}::date`)).rows;
      out.push({ day: n, cohort: row?.cohort ?? 0, retained: row?.retained ?? 0, rate: row?.cohort ? row.retained / row.cohort : null });
    }
    const res = { retention: out, at: new Date(now).toISOString() };
    await this.redis.set(key, JSON.stringify(res), 'EX', 600).catch(() => null);
    return res;
  }

  async exportCsv(period: number, tz = 'UTC', now = Date.now()) {
    const t = await this.trends(period, tz, now);
    const head = ['date', 'meditations', 'solo', 'group', 'minutes', 'active_users', 'new_users'];
    return [head.join(','), ...t.perDay.map((r) => [r.date, r.solo + r.group, r.solo, r.group, r.minutes, r.activeUsers, r.newUsers].join(','))].join('\n') + '\n';
  }

  /** Aggregates for the dashboard's "vs last Thursday" and top sessions (live from meditations: small ranges, indexed). */
  /**
   * Dashboard "Top sessions": plays = counted sits (long enough) by real people since launch, each sit once (the app's id makes a resend a no-op).
   * Completion = share of those plays where the person listened to at least 90% of the length they chose.
   */
  async topSessions(days = 7, limit = 5) {
    const since = new Date(Date.now() - days * DAY);
    const res = await this.db.execute<{ id: string; title: string; theme: string | null; plays: number; completion: number | null }>(sql`
      SELECT s.id, s.title, t.name AS theme, count(*)::int AS plays,
        avg(CASE WHEN m.duration_sec >= 0.9 * coalesce(m.length_variant * 60, s.duration_sec) THEN 1.0 ELSE 0.0 END)::float AS completion
      FROM meditations m JOIN sessions s ON s.id = m.session_id LEFT JOIN themes t ON t.id = s.theme_id
      WHERE m.counted AND m.started_at >= ${since} AND ${AFTER_LAUNCH('m.started_at')} AND ${byRealUser('m.user_id')}
      GROUP BY s.id, s.title, t.name ORDER BY plays DESC, s.title LIMIT ${limit}`);
    return res.rows;
  }

  /** Real meditations on one UTC day (test and demo accounts left out), straight from the database so it agrees with Analytics. */
  async medsOn(date: string): Promise<number> {
    const from = new Date(`${date}T00:00:00Z`);
    return (await realMeditations(this.db, from, new Date(from.getTime() + DAY))).n;
  }

  /** Nightly (03:00 UTC): old events, expired refresh tokens, guests nobody used for N months. */
  async lifecycle(now = Date.now()) {
    const months = Number((await this.db.execute<{ v: number }>(sql`SELECT (value->>'deleteInactiveGuestsMonths')::int AS v FROM app_config WHERE key = 'legal'`)).rows[0]?.v ?? 12);
    const events = await this.db.execute(sql`DELETE FROM analytics_events WHERE at < ${new Date(now - 13 * 30 * DAY)}`);
    const tokens = await this.db.execute(sql`DELETE FROM refresh_tokens WHERE expires_at < ${new Date(now - 7 * DAY)}`);
    const guests = await this.db.execute(sql`DELETE FROM users u WHERE u.is_guest AND u.last_active_at < ${new Date(now - months * 30 * DAY)}
      AND NOT EXISTS (SELECT 1 FROM entitlements e WHERE e.user_id = u.id AND e.active)`);
    // P10: published realtime events are only needed for a few days (debugging); unpublished ones are never removed
    const outbox = await this.db.execute(sql`DELETE FROM outbox_events WHERE published_at IS NOT NULL AND published_at < ${new Date(now - 7 * DAY)}`);
    this.log.log(`lifecycle: ${events.rowCount} events, ${tokens.rowCount} tokens, ${guests.rowCount} guests, ${outbox.rowCount} outbox rows`);
    return { events: events.rowCount ?? 0, tokens: tokens.rowCount ?? 0, guests: guests.rowCount ?? 0, outbox: outbox.rowCount ?? 0 };
  }

  assertPeriod(p: number) { if (![7, 14, 30, 90].includes(p)) throw new AppError('VALIDATION_FAILED', 'Period must be 7, 14, 30 or 90'); }
}
