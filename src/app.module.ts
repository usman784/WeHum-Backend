import { DynamicModule, Module } from '@nestjs/common';
import { CoreModule } from './infra/core.module';
import { HealthController } from './modules/health/health.controller';
import { JobsModule } from './jobs/jobs.module';
import { GatewaysModule, RealtimeCoreModule } from './realtime/realtime.module';
import { AuthModule } from './modules/auth/auth.module';
import { ActivityModule } from './modules/activity.module';
import { AdminModule } from './modules/admin/admin.module';
import { SubscriptionsModule } from './modules/subscriptions/subscriptions.module';
import { CommunityModule } from './modules/community/community.module';
import { ComingSoonModule } from './modules/coming-soon/coming-soon.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { BetaModule } from './modules/beta/beta.module';
import { BugReportsModule } from './modules/bug-reports/bug-reports.module';
import { UsersAdminModule } from './modules/users-admin/users-admin.module';
import { FcmModule } from './modules/push/fcm.module';
import { PushModule } from './modules/push/push.module';
import { ContentModule } from './modules/catalog/content.module';

/** One codebase, three roles (spec §3). Feature modules are added per phase. */
@Module({})
export class AppModule {
  static forRole(role: 'api' | 'worker' | 'scheduler'): DynamicModule {
    if (role === 'api') {
      return { module: AppModule, imports: [CoreModule, FcmModule, AuthModule, ContentModule, AdminModule, ActivityModule, JobsModule, GatewaysModule, SubscriptionsModule, CommunityModule, ComingSoonModule, PushModule, AnalyticsModule, UsersAdminModule, BetaModule, BugReportsModule], controllers: [HealthController] };
    }
    return { module: AppModule, imports: [CoreModule, FcmModule, JobsModule, RealtimeCoreModule, PushModule, AnalyticsModule, UsersAdminModule, BetaModule, BugReportsModule] };
  }
}
