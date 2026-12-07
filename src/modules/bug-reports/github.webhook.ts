import { Body, Controller, Headers, HttpCode, Logger, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Public, RateLimit } from '../../common/auth';
import { AppError } from '../../common/errors';
import { env } from '../../config/env';
import { BugFixService } from './bug-fix.service';

export const DEPLOY_WORKFLOW = 'Deploy demo server';

/** GitHub → us: CI results and deploys move fix runs forward. Signed with GITHUB_WEBHOOK_SECRET (X-Hub-Signature-256). */
@ApiExcludeController()
@Controller('webhooks')
export class GitHubWebhookController {
  private readonly log = new Logger('GitHubWebhook');
  constructor(private readonly fix: BugFixService) {}

  @Public() @RateLimit('github-webhook', 300, 60) @HttpCode(200) @Post('github')
  async hook(@Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers('x-hub-signature-256') sig: string | undefined, @Headers('x-github-event') event: string | undefined, @Body() body: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
    const want = `sha256=${createHmac('sha256', env.GITHUB_WEBHOOK_SECRET).update(req.rawBody ?? Buffer.alloc(0)).digest('hex')}`;
    if (!env.GITHUB_WEBHOOK_SECRET || !sig || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) throw new AppError('AUTH_REQUIRED', 'Bad signature');
    const repo: string | undefined = body?.repository?.name;
    try {
      if (event === 'check_suite' && body.action === 'completed' && repo) await this.fix.onCheckSuite(repo, body.check_suite.head_sha);
      if (event === 'workflow_run' && body.action === 'completed' && repo && body.workflow_run?.name === DEPLOY_WORKFLOW && body.workflow_run.conclusion === 'success')
        await this.fix.onDeploy(repo, new Date(body.workflow_run.run_started_at ?? body.workflow_run.created_at));
    } catch (e) { this.log.warn(`${event}: ${(e as Error).message}`); }
    return { ok: true };
  }
}
