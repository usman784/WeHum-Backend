import { Body, Controller, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Public, RateLimit } from '../../common/auth';
import { AppError } from '../../common/errors';
import { Zod } from '../../common/zod';
import { env } from '../../config/env';
import { IdParam } from '../admin/dto';
import { BugFixService } from './bug-fix.service';

const repo = z.enum(['backend', 'cms', 'app']);
const UpdateDto = z.object({
  state: z.enum(['running', 'pr_open', 'needs_human', 'failed']),
  runUrl: z.string().url().max(300).optional(),
  reason: z.string().max(2000).optional(),
  summary: z.string().max(4000).optional(),
  prs: z.array(z.object({ repo, number: z.number().int().positive() }).strict()).max(3).optional(),
  releaseTarget: z.array(repo).max(3).optional(),
}).strict();

const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** Called by the GitHub Action (bugfix.yml) with BUGFIX_AGENT_TOKEN. Outside /v1, so no app-version gate. */
@ApiExcludeController()
@Controller('agent/bug-fix-runs')
export class BugFixAgentController {
  constructor(private readonly fix: BugFixService) {}

  private auth(h: string | undefined) {
    const given = (h ?? '').replace(/^Bearer\s+/i, '');
    if (!env.BUGFIX_AGENT_TOKEN || !same(given, env.BUGFIX_AGENT_TOKEN)) throw new AppError('AUTH_REQUIRED', 'Bad agent token');
  }

  @Public() @RateLimit('agent', 120, 60) @Get(':runId')
  ticket(@Headers('authorization') h: string | undefined, @Param('runId', new Zod(IdParam)) runId: string) { this.auth(h); return this.fix.ticket(runId); }

  @Public() @RateLimit('agent', 120, 60) @HttpCode(200) @Post(':runId')
  async update(@Headers('authorization') h: string | undefined, @Param('runId', new Zod(IdParam)) runId: string, @Body(new Zod(UpdateDto)) b: z.infer<typeof UpdateDto>) {
    this.auth(h);
    const r = await this.fix.agentUpdate(runId, b);
    return { state: r.state };
  }
}
