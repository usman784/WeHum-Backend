import { Module } from '@nestjs/common';
import { S3Service } from '../../infra/s3';
import { AdminWriter } from '../admin/admin-writer';
import { AuthModule } from '../auth/auth.module';
import { BugFixAgentController } from './bug-fix.agent';
import { BugFixService } from './bug-fix.service';
import { BugFixAdminController, BugReportsAdminController } from './bug-reports.admin';
import { BugReportsController } from './bug-reports.controller';
import { BugReportsService } from './bug-reports.service';
import { GitHubClient } from './github.client';
import { GitHubWebhookController } from './github.webhook';

@Module({
  imports: [AuthModule],
  controllers: [BugReportsController, BugReportsAdminController, BugFixAdminController, BugFixAgentController, GitHubWebhookController],
  providers: [BugReportsService, BugFixService, GitHubClient, AdminWriter, S3Service],
  exports: [BugReportsService, BugFixService],
})
export class BugReportsModule {}
