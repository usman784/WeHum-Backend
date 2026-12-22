import { sql } from 'drizzle-orm';
import type { betaGrants, entitlements } from '../../db/schema';

type Paid = (Pick<typeof entitlements.$inferSelect, 'active' | 'expiresAt'> & { willRenew?: boolean }) | null | undefined;

/**
 * A renewing subscription stays live this long past its period end while the RENEWAL webhook is on its way (stores and
 * RevenueCat often send it minutes late). EXPIRATION/CANCELLATION end it at once (they clear `active`/`willRenew`).
 */
export const RENEWAL_GRACE_MS = 60 * 60 * 1000;

/** The one rule for "this paid entitlement gives access now". */
export function paidLive(p: Paid, now = new Date()): boolean {
  if (!p?.active) return false;
  if (!p.expiresAt) return true; // lifetime / non-renewing without an end
  return p.expiresAt.getTime() + (p.willRenew ? RENEWAL_GRACE_MS : 0) > now.getTime();
}

/** Same rule for SQL over an `entitlements` row aliased `e`. */
export const paidLiveSql = (a: string) => sql.raw(`(${a}.active and (${a}.expires_at is null or ${a}.expires_at + (case when ${a}.will_renew then interval '1 hour' else interval '0 hour' end) > now()))`);
export const PAID_LIVE_SQL = paidLiveSql('e');
type Grant = Pick<typeof betaGrants.$inferSelect, 'expiresAt' | 'revokedAt'> | null | undefined;

export type AccessSource = 'none' | 'paid' | 'beta' | 'paid+beta';

export interface Access {
  /** The one answer every premium check uses: account usable AND (live paid OR live beta grant). */
  active: boolean;
  source: AccessSource;
  paidActive: boolean;
  betaActive: boolean;
  betaExpiresAt: Date | null;
  /** Suspended or deleting: overrides any entitlement. */
  blocked: boolean;
  /** The soonest moment this answer can change by itself (an expiry), so caches never outlive it. */
  validUntil: Date | null;
}

/**
 * Pure rule (beta spec §7): suspension/deleting beat everything; paid and beta are tracked apart so removing a beta
 * grant can never touch a genuine subscription.
 */
export function resolveAccess(paid: Paid, grant: Grant, state: { suspended: boolean; deleting: boolean }, now = new Date()): Access {
  const blocked = state.suspended || state.deleting;
  const paidActive = paidLive(paid, now);
  const betaActive = !!grant && !grant.revokedAt && grant.expiresAt > now;
  const source: AccessSource = blocked ? 'none' : paidActive && betaActive ? 'paid+beta' : paidActive ? 'paid' : betaActive ? 'beta' : 'none';
  const paidEdge = paidActive && paid!.expiresAt ? new Date(paid!.expiresAt.getTime() + (paid!.willRenew ? RENEWAL_GRACE_MS : 0)) : null;
  const edges = [paidEdge, betaActive ? grant!.expiresAt : null].filter((d): d is Date => !!d);
  // with both live, access lasts until the later expiry; a paid entitlement without an expiry never lapses on its own
  const unbounded = paidActive && !paid!.expiresAt;
  const validUntil = unbounded || !edges.length ? null : new Date(Math.max(...edges.map((d) => d.getTime())));
  return { active: !blocked && (paidActive || betaActive), source, paidActive, betaActive, betaExpiresAt: grant && !grant.revokedAt ? grant.expiresAt : null, blocked, validUntil };
}
