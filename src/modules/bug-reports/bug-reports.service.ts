import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, ilike, inArray, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import type Redis from 'ioredis';
import sharp from 'sharp';
import { v7 as uuid } from 'uuid';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { decodeCursor, encodeCursor } from '../../common/pagination';
import { adminUsers, bugReportImages, bugReports, bugSeverity, bugStatus, bugType, users } from '../../db/schema';
import { DRIZZLE, type DB } from '../../infra/core.module';
import { REDIS } from '../../infra/redis';
import { S3Service } from '../../infra/s3';
import { AdminWriter, type Actor } from '../admin/admin-writer';
import { ConfigService } from '../config/config.service';
import { bugReportAccess, clientStatus, isOperatorAdmin, type Flavor } from './access';
import { BugFixService } from './bug-fix.service';
import { codeOf } from './codes';

const MAX_BYTES = 5 * 1024 * 1024;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg' } as const;
export const userPrefix = (userId: string) => `bug-reports/u/${userId}/`;

export const CreateDto = z.object({
  type: z.enum(bugType.enumValues),
  severity: z.enum(bugSeverity.enumValues).optional(),
  title: z.string().trim().min(3).max(120).optional(),
  description: z.string().trim().min(10).max(2000),
  screen: z.string().trim().max(120).optional(),
  context: z.record(z.string(), z.unknown()).refine((c) => JSON.stringify(c).length <= 20_000, 'Context too large').default({}),
  images: z.array(z.object({ key: z.string().max(200), auto: z.boolean().default(false) }).strict()).max(6).default([]),
}).strict().superRefine((b, ctx) => {
  if (b.type === 'feature') {
    if (!b.title) ctx.addIssue({ code: 'custom', path: ['title'], message: 'A suggestion needs a title' });
    if (b.severity) ctx.addIssue({ code: 'custom', path: ['severity'], message: 'A suggestion has no severity' });
  } else if (!b.severity) ctx.addIssue({ code: 'custom', path: ['severity'], message: 'Choose how bad it is' });
});
export type CreateInput = z.infer<typeof CreateDto>;

const PROBLEM_STATUSES = ['new', 'fixing', 'fixed_pending_release', 'resolved', 'rejected', 'duplicate'] as const;
const FEATURE_STATUSES = ['new', 'planned', 'resolved', 'rejected', 'duplicate'] as const;
const DONE = new Set(['resolved', 'deployed', 'rejected', 'duplicate']);

export const PatchDto = z.object({
  type: z.enum(bugType.enumValues).optional(),
  severity: z.enum(bugSeverity.enumValues).nullable().optional(),
  status: z.enum(bugStatus.enumValues).optional(),
  adminNote: z.string().trim().max(2000).nullable().optional(),
  duplicateOf: z.string().uuid().nullable().optional(),
}).strict();

export interface AdminFilter { kind?: 'problem' | 'feature'; status?: string; type?: string; severity?: string; q?: string; cursor?: string; limit: number }
/** Client admins filter on plain statuses; each covers the pipeline states it hides. */
const COVERS: Record<string, Row['status'][]> = { fixing: ['fixing', 'needs_approval'], resolved: ['resolved', 'deployed'] };

type Row = typeof bugReports.$inferSelect;
export { codeOf };

@Injectable()
export class BugReportsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DB, @Inject(REDIS) private readonly redis: Redis,
    private readonly config: ConfigService, private readonly s3: S3Service, private readonly writer: AdminWriter, private readonly fix: BugFixService,
  ) {}

  /** Operator = BUGFIX_OPERATOR_EMAILS + two-step login (spec §3.5). Everyone else gets the plain tracker. */
  async isOperator(adminId: string | null) {
    if (!adminId) return false;
    const [a] = await this.db.select({ email: adminUsers.email, mfaEnabled: adminUsers.mfaEnabled }).from(adminUsers).where(eq(adminUsers.id, adminId));
    return !!a && isOperatorAdmin(a);
  }

  private async gate(userId: string, flavor: Flavor, type?: string) {
    const a = await bugReportAccess(this.db, this.config, userId, flavor);
    if (!a.on || (type === 'feature' && !a.cfg.suggestions)) throw new AppError('FEATURE_OFF', 'Feedback is off');
    if (!a.eligible) throw new AppError('NOT_ELIGIBLE', 'Feedback is open to testers only');
    return a.cfg;
  }

  private emit(topic: string, payload: unknown) { void this.redis.publish('events', JSON.stringify({ topic, payload })).catch(() => null); }

  /** Upload URLs for images. The keys sit under the user's own prefix, which `create` checks. */
  async uploads(userId: string, flavor: Flavor, files: { contentType: keyof typeof EXT }[]) {
    await this.gate(userId, flavor);
    return Promise.all(files.map(async (f) => {
      const key = `${userPrefix(userId)}${uuid()}.${EXT[f.contentType]}`;
      return { key, url: await this.s3.presignPut(key, f.contentType), contentType: f.contentType, maxBytes: MAX_BYTES };
    }));
  }

  /** Re-encodes an uploaded image in place: drops EXIF (GPS), applies rotation, caps it at 2000 px. */
  private async clean(key: string) {
    const size = await this.s3.size(key);
    if (size === null) throw new AppError('VALIDATION_FAILED', 'An image was not uploaded', { fields: [{ path: 'images', message: `Missing ${key}` }] });
    if (size > MAX_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Each image must be 5 MB or less');
    try {
      const png = key.endsWith('.png');
      const img = sharp(await this.s3.getBuffer(key)).rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true });
      await this.s3.putBuffer(key, await (png ? img.png() : img.jpeg({ quality: 85 })).toBuffer(), png ? 'image/png' : 'image/jpeg');
    } catch { throw new AppError('VALIDATION_FAILED', 'An image could not be read', { fields: [{ path: 'images', message: 'Not a PNG or JPEG' }] }); }
  }

  async create(userId: string, flavor: Flavor, b: CreateInput) {
    const cfg = await this.gate(userId, flavor, b.type);
    // the offline queue may send the same report twice: same text within 10 minutes returns the first one
    const sameText = and(eq(bugReports.userId, userId), eq(bugReports.type, b.type), eq(bugReports.description, b.description), sql`${bugReports.createdAt} > now() - interval '10 minutes'`);
    const [dup] = await this.db.select({ id: bugReports.id }).from(bugReports).where(sameText).limit(1);
    if (dup) return this.mine(userId, dup.id);

    const keys = b.images.map((i) => i.key);
    if (new Set(keys).size !== keys.length || keys.some((k) => !k.startsWith(userPrefix(userId)) || !/^[\w/-]+\.(png|jpg)$/.test(k)))
      throw new AppError('VALIDATION_FAILED', 'Invalid image', { fields: [{ path: 'images', message: 'Upload images through /v1/bug-reports/uploads' }] });
    if (b.images.length > cfg.maxImages + 1) throw new AppError('VALIDATION_FAILED', `At most ${cfg.maxImages} images plus the screenshot`, { fields: [{ path: 'images', message: 'Too many images' }] });
    for (const k of keys) await this.clean(k);

    const id = uuid();
    const row = await this.db.transaction(async (tx) => {
      // two retries arriving together: the second waits here and finds the first
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`bugreport:${userId}`}))`);
      const [again] = await tx.select().from(bugReports).where(sameText).limit(1);
      if (again) return again;
      const [r] = await tx.insert(bugReports).values({
        id, userId, type: b.type, severity: b.type === 'feature' ? null : b.severity!, title: b.title ?? null,
        description: b.description, screen: b.screen ?? null, flavor, context: b.context,
      }).returning();
      if (b.images.length) await tx.insert(bugReportImages).values(b.images.map((i, n) => ({ id: uuid(), reportId: id, key: i.key, position: n, auto: i.auto })));
      return r!;
    });
    if (row.id !== id) return this.mine(userId, row.id);
    this.emit('bugreport:new', { id, code: codeOf(row), type: row.type, severity: row.severity });
    void this.fix.onNewReport(id);
    return this.mine(userId, id);
  }

  private async images(reportId: string, ttlSec: number) {
    const rows = await this.db.select().from(bugReportImages).where(eq(bugReportImages.reportId, reportId)).orderBy(asc(bugReportImages.position));
    return Promise.all(rows.map(async (i) => ({ url: await this.s3.presignGet(i.key, ttlSec), auto: i.auto })));
  }

  private summary(r: Row, raw = false) {
    return { id: r.id, code: codeOf(r), type: r.type, severity: r.severity, title: r.title, description: r.description, screen: r.screen, status: raw ? r.status : clientStatus(r.status), createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() };
  }

  // shortcut: newest 50 only, no cursor; add paging if testers ever send more
  async listMine(userId: string) {
    const rows = await this.db.select().from(bugReports).where(eq(bugReports.userId, userId)).orderBy(desc(bugReports.createdAt)).limit(50);
    return { items: rows.map((r) => this.summary(r)) };
  }

  async mine(userId: string, id: string) {
    const [r] = await this.db.select().from(bugReports).where(and(eq(bugReports.id, id), eq(bugReports.userId, userId)));
    if (!r) throw new AppError('NOT_FOUND', 'Report not found');
    return { ...this.summary(r), images: await this.images(r.id, 3600) };
  }

  /**
   * Daily (worker): screenshots of reports closed more than 90 days ago, and uploads never attached to a report
   * within a day, are deleted. The report text stays.
   */
  async purge() {
    const old = await this.db.select({ id: bugReportImages.id, key: bugReportImages.key }).from(bugReportImages).innerJoin(bugReports, eq(bugReports.id, bugReportImages.reportId))
      .where(sql`${bugReports.resolvedAt} < now() - interval '90 days'`);
    for (const i of old) await this.s3.remove(i.key);
    if (old.length) await this.db.delete(bugReportImages).where(inArray(bugReportImages.id, old.map((i) => i.id)));
    const uploads = await this.s3.listKeys('bug-reports/u/', new Date(Date.now() - 86_400_000));
    const used = new Set<string>();
    for (let i = 0; i < uploads.length; i += 1000) { // Postgres takes at most 65535 parameters per statement
      for (const r of await this.db.select({ key: bugReportImages.key }).from(bugReportImages).where(inArray(bugReportImages.key, uploads.slice(i, i + 1000)))) used.add(r.key);
    }
    const orphans = uploads.filter((k) => !used.has(k));
    for (const k of orphans) await this.s3.remove(k);
    return { imagesExpired: old.length, orphansRemoved: orphans.length };
  }

  // ── CMS
  async list(f: AdminFilter, operator = false) {
    const where: SQL[] = [];
    if (f.kind) where.push(f.kind === 'feature' ? eq(bugReports.type, 'feature') : ne(bugReports.type, 'feature'));
    if (f.status && !operator && ['needs_approval', 'deployed'].includes(f.status)) where.push(sql`false`); // pipeline states are the operator's
    else if (f.status) where.push(!operator && COVERS[f.status] ? inArray(bugReports.status, COVERS[f.status]!) : eq(bugReports.status, f.status as Row['status']));
    if (f.type) where.push(eq(bugReports.type, f.type as Row['type']));
    if (f.severity) where.push(eq(bugReports.severity, f.severity as NonNullable<Row['severity']>));
    const code = f.q?.match(/^(?:BR|FR)-?0*(\d+)$/i);
    if (code) where.push(eq(bugReports.code, Number(code[1])));
    else if (f.q) { const like = `%${f.q.replace(/[%_\\]/g, '\\$&')}%`; where.push(or(ilike(bugReports.description, like), ilike(bugReports.title, like), ilike(users.username, like))!); }
    const c = decodeCursor(f.cursor);
    if (c) where.push(lt(bugReports.code, Number(c.k)));
    const rows = await this.db.select({ r: bugReports, username: users.username }).from(bugReports).innerJoin(users, eq(users.id, bugReports.userId))
      .where(where.length ? and(...where) : undefined).orderBy(desc(bugReports.code)).limit(f.limit + 1);
    const page = rows.slice(0, f.limit);
    const thumbs = page.length ? await this.db.select({ reportId: bugReportImages.reportId, key: bugReportImages.key }).from(bugReportImages)
      .where(and(inArray(bugReportImages.reportId, page.map((p) => p.r.id)), eq(bugReportImages.position, 0))) : [];
    const thumbOf = new Map(await Promise.all(thumbs.map(async (t) => [t.reportId, await this.s3.presignGet(t.key, 3600)] as const)));
    return {
      items: page.map((p) => ({ ...this.summary(p.r, operator), flavor: p.r.flavor, appVersion: (p.r.context as { appVersion?: string }).appVersion ?? null, user: { id: p.r.userId, username: p.username }, thumbUrl: thumbOf.get(p.r.id) ?? null })),
      nextCursor: rows.length > f.limit ? encodeCursor(page.at(-1)!.r.code, page.at(-1)!.r.id) : null,
    };
  }

  /** Badge numbers for the nav. */
  async counts(operator = false) {
    const [r] = await this.db.select({
      problems: sql<number>`count(*) FILTER (WHERE ${bugReports.type} <> 'feature' AND ${bugReports.status} = 'new')::int`,
      features: sql<number>`count(*) FILTER (WHERE ${bugReports.type} = 'feature' AND ${bugReports.status} = 'new')::int`,
      approval: sql<number>`count(*) FILTER (WHERE ${bugReports.status} = 'needs_approval')::int`,
    }).from(bugReports);
    return { newProblems: r?.problems ?? 0, newFeatures: r?.features ?? 0, ...(operator && { needsApproval: r?.approval ?? 0 }) };
  }

  async get(id: string, operator = false) {
    const [p] = await this.db.select({ r: bugReports, username: users.username, isTest: users.isTestAccount }).from(bugReports).innerJoin(users, eq(users.id, bugReports.userId)).where(eq(bugReports.id, id));
    if (!p) throw new AppError('NOT_FOUND', 'Report not found');
    const fix = operator && p.r.type !== 'feature' ? { fix: { runs: await this.fix.runsFor(id), runsLeftToday: await this.fix.runsLeft() } } : {};
    return {
      ...this.summary(p.r, operator), ...fix, flavor: p.r.flavor, context: p.r.context, adminNote: p.r.adminNote, duplicateOf: p.r.duplicateOf,
      resolvedAt: p.r.resolvedAt?.toISOString() ?? null, user: { id: p.r.userId, username: p.username, isTestAccount: p.isTest }, images: await this.images(id, 3600),
    };
  }

  async patch(actor: Actor, id: string, b: z.infer<typeof PatchDto>, operator = false) {
    const out = await this.writer.run(actor, { action: 'bugReport.update', type: 'bugReport', id }, async (tx) => {
      const [cur] = await tx.select().from(bugReports).where(eq(bugReports.id, id)).for('update');
      if (!cur) throw new AppError('NOT_FOUND', 'Report not found');
      const type = b.type ?? cur.type;
      if ((type === 'feature') !== (cur.type === 'feature')) throw new AppError('VALIDATION_FAILED', 'A suggestion cannot become a problem report or the other way round', { fields: [{ path: 'type', message: 'Kind cannot change' }] });
      const allowed: readonly string[] = type === 'feature' ? FEATURE_STATUSES : PROBLEM_STATUSES;
      if (b.status && !allowed.includes(b.status)) throw new AppError('VALIDATION_FAILED', `Status ${b.status} is not allowed here`, { fields: [{ path: 'status', message: 'Not allowed' }] });
      if (type === 'feature' && b.severity) throw new AppError('VALIDATION_FAILED', 'A suggestion has no severity', { fields: [{ path: 'severity', message: 'Not allowed' }] });
      if (b.duplicateOf === id) throw new AppError('VALIDATION_FAILED', 'A report cannot duplicate itself', { fields: [{ path: 'duplicateOf', message: 'Same report' }] });
      if (b.duplicateOf) { const [d] = await tx.select({ id: bugReports.id }).from(bugReports).where(eq(bugReports.id, b.duplicateOf)); if (!d) throw new AppError('NOT_FOUND', 'Original report not found'); }
      const status = b.duplicateOf ? 'duplicate' : (b.status ?? cur.status);
      const set = {
        ...(b.type && { type: b.type }), ...(b.severity !== undefined && type !== 'feature' && { severity: b.severity }),
        ...(b.adminNote !== undefined && { adminNote: b.adminNote }), ...(b.duplicateOf !== undefined && { duplicateOf: b.duplicateOf }),
        status, resolvedAt: DONE.has(status) ? (cur.resolvedAt ?? new Date()) : null,
      };
      const [row] = await tx.update(bugReports).set(set).where(eq(bugReports.id, id)).returning();
      // the audit log is read by client admins: pipeline states show as their plain names
      return { result: row!, before: { ...cur, status: clientStatus(cur.status) }, after: { ...row!, status: clientStatus(row!.status) } };
    });
    this.emit('bugreport:changed', { id, userId: out.userId, status: out.status });
    return this.get(id, operator);
  }
}
