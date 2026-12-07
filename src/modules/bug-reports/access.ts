import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { betaGrants, users } from '../../db/schema';
import type { DB } from '../../infra/core.module';
import { env } from '../../config/env';
import type { ConfigService } from '../config/config.service';

export type Flavor = 'prod' | 'staging' | 'dev';
export interface BugReportConfig { enabled: boolean; environments: Flavor[]; audience: 'testers' | 'all'; button: boolean; suggestions: boolean; maxImages: number }

/** The app sends its build flavor in X-App-Flavor. Anything else (old store builds send nothing) counts as prod. */
export const flavorOf = (header: string | undefined): Flavor => (header === 'staging' || header === 'dev' ? header : 'prod');

/** Test accounts and users with a live beta grant. */
async function isTester(db: DB, userId: string) {
  const [r] = await db.select({ ok: sql<boolean>`${users.isTestAccount} OR EXISTS (SELECT 1 FROM ${betaGrants} WHERE ${and(eq(betaGrants.userId, userId), isNull(betaGrants.revokedAt), gt(betaGrants.expiresAt, sql`now()`))})` })
    .from(users).where(eq(users.id, userId));
  return !!r?.ok;
}

/**
 * Whether this user, on this app build, may send feedback. `on` is false when the feature is off for the build
 * (FEATURE_OFF); `eligible` also needs the user to be in the audience (NOT_ELIGIBLE).
 */
export async function bugReportAccess(db: DB, config: ConfigService, userId: string, flavor: Flavor) {
  const cfg = await config.value<BugReportConfig>('bugReport');
  const on = cfg.enabled && cfg.environments.includes(flavor);
  const eligible = on && (cfg.audience === 'all' || await isTester(db, userId));
  return { cfg, on, eligible };
}

const list = (s: string) => s.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);

/** The CMS admin who sees the fix tools: email in BUGFIX_OPERATOR_EMAILS and two-step login on (spec §3.5). */
export const isOperatorAdmin = (a: { email: string; mfaEnabled: boolean }) => a.mfaEnabled && list(env.BUGFIX_OPERATOR_EMAILS).includes(a.email.toLowerCase());
export const alertEmails = () => list(env.BUG_ALERT_EMAILS);

/** What client admins and the app see: the fix pipeline's own states fold into plain ones. */
export const clientStatus = (s: string) => (s === 'needs_approval' ? 'fixing' : s === 'deployed' ? 'resolved' : s);
