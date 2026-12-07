import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AdminRoles, CurrentAdmin, type AdminUser } from '../../common/auth';
import { AppError } from '../../common/errors';
import { Zod } from '../../common/zod';
import { bugSeverity, bugStatus, bugType } from '../../db/schema';
import { ALL_ROLES, CONTENT_ROLES, MANAGER_ROLES } from '../admin-auth/rbac';
import { CurrentActor, type Actor } from '../admin/admin-writer';
import { cursorQuery, IdParam } from '../admin/dto';
import { ConfigService } from '../config/config.service';
import { BugFixService } from './bug-fix.service';
import { BugReportsService, PatchDto } from './bug-reports.service';

const Id = new Zod(IdParam);
const ListQuery = z.object({
  kind: z.enum(['problem', 'feature']).optional(), status: z.enum(bugStatus.enumValues).optional(), type: z.enum(bugType.enumValues).optional(),
  severity: z.enum(bugSeverity.enumValues).optional(), q: z.string().trim().max(80).optional(), ...cursorQuery,
}).strict();
const StartDto = z.object({ hint: z.string().trim().max(1000).optional() }).strict();
const RejectDto = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();
const kinds = z.enum(['crash', 'bug', 'ui', 'audio', 'subscription', 'content', 'other']);
export const BugFixDto = z.object({
  aiAutoFix: z.boolean(), autoFixTypes: z.array(kinds).max(7), autoFixSeverities: z.array(z.enum(['critical', 'high', 'medium', 'low'])).max(4),
  autoMerge: z.boolean(), dailyRunCap: z.number().int().min(0).max(50),
}).strict();

/** CMS inbox for tester feedback. Reading: owner/admin/editor; changing: owner/admin. */
@ApiTags('Admin Feedback')
@ApiBearerAuth()
@Controller('v1/admin/bug-reports')
export class BugReportsAdminController {
  constructor(private readonly reports: BugReportsService) {}

  @AdminRoles(...CONTENT_ROLES) @Get()
  async list(@CurrentAdmin() a: AdminUser, @Query(new Zod(ListQuery)) q: z.infer<typeof ListQuery>) { return this.reports.list(q, await this.reports.isOperator(a.id)); }

  @AdminRoles(...CONTENT_ROLES) @Get('counts')
  async counts(@CurrentAdmin() a: AdminUser) { return this.reports.counts(await this.reports.isOperator(a.id)); }

  @AdminRoles(...CONTENT_ROLES) @Get(':id')
  async get(@CurrentAdmin() a: AdminUser, @Param('id', Id) id: string) { return this.reports.get(id, await this.reports.isOperator(a.id)); }

  @AdminRoles(...MANAGER_ROLES) @Patch(':id')
  async patch(@CurrentActor() a: Actor, @Param('id', Id) id: string, @Body(new Zod(PatchDto)) b: z.infer<typeof PatchDto>) { return this.reports.patch(a, id, b, await this.reports.isOperator(a.id)); }
}

/**
 * Fix tools: only the operator (spec §3.5). Everyone else gets 404, so the routes are not revealed. Not in the shared
 * audit log (client admins read it); the history lives in bug_fix_runs.
 */
@ApiTags('Admin Feedback')
@ApiBearerAuth()
@Controller('v1/admin')
export class BugFixAdminController {
  constructor(private readonly reports: BugReportsService, private readonly fix: BugFixService, private readonly config: ConfigService) {}

  private async op(a: AdminUser) { if (!await this.reports.isOperator(a.id)) throw new AppError('NOT_FOUND', 'Not found'); }

  @ApiExcludeEndpoint() @AdminRoles(...ALL_ROLES) @Post('bug-reports/:id/fix')
  async start(@CurrentAdmin() a: AdminUser, @Param('id', Id) id: string, @Body(new Zod(StartDto)) b: z.infer<typeof StartDto>) { await this.op(a); await this.fix.operatorStart(id, b.hint); return this.reports.get(id, true); }

  @ApiExcludeEndpoint() @AdminRoles(...ALL_ROLES) @HttpCode(200) @Post('bug-fix-runs/:runId/approve')
  async approve(@CurrentAdmin() a: AdminUser, @Param('runId', Id) runId: string) { await this.op(a); const r = await this.fix.approve(runId, a.id); return this.reports.get(r.reportId, true); }

  @ApiExcludeEndpoint() @AdminRoles(...ALL_ROLES) @HttpCode(200) @Post('bug-fix-runs/:runId/reject')
  async reject(@CurrentAdmin() a: AdminUser, @Param('runId', Id) runId: string, @Body(new Zod(RejectDto)) b: z.infer<typeof RejectDto>) { await this.op(a); const r = await this.fix.reject(runId, b.reason); return this.reports.get(r.reportId, true); }

  @ApiExcludeEndpoint() @AdminRoles(...ALL_ROLES) @HttpCode(200) @Post('bug-fix-runs/:runId/revert')
  async revert(@CurrentAdmin() a: AdminUser, @Param('runId', Id) runId: string) { await this.op(a); const r = await this.fix.revert(runId); return this.reports.get(r.reportId, true); }

  @ApiExcludeEndpoint() @AdminRoles(...ALL_ROLES) @Get('config/bugFix')
  async getConfig(@CurrentAdmin() a: AdminUser) { await this.op(a); return { value: await this.fix.cfg(), runsLeftToday: await this.fix.runsLeft() }; }

  @ApiExcludeEndpoint() @AdminRoles(...ALL_ROLES) @Put('config/bugFix')
  async putConfig(@CurrentAdmin() a: AdminUser, @Body(new Zod(BugFixDto)) b: z.infer<typeof BugFixDto>) { await this.op(a); await this.config.set('bugFix', b, a.id); return { value: await this.fix.cfg(), runsLeftToday: await this.fix.runsLeft() }; }
}
