import { Injectable, Logger } from '@nestjs/common';
import { env } from '../../config/env';
import { AppError } from '../../common/errors';

/** What we read from `GET /v1/subscribers/{id}` (only the fields the entitlement needs). */
export interface RcSubscriber {
  entitlement: { productId: string; expiresAt: Date | null; purchasedAt: Date | null } | null;
  subscription: { periodType: string | null; store: string | null; willRenew: boolean; billingIssue: boolean; sandbox: boolean } | null;
}

/**
 * RevenueCat REST (spec §8.4). Never called from a user request path except the explicit "sync" button; tests replace
 * `fetchImpl`. Prices and trials always come from RevenueCat and the stores, never from here.
 */
@Injectable()
export class RevenueCatClient {
  private readonly log = new Logger('RevenueCat');
  /** Replaced in tests. */
  fetchImpl: typeof fetch = (input, init) => fetch(input, init);

  private async call(path: string, init: RequestInit = {}) {
    // RevenueCat keys are per API version: a v2 secret key is refused (403) on the /v1 endpoints, so each path uses its own
    const key = path.startsWith('/v1/') ? env.REVENUECAT_API_KEY_V1 || env.REVENUECAT_API_KEY_V2 : env.REVENUECAT_API_KEY_V2;
    if (!key) throw new AppError('DEPENDENCY_DOWN', 'RevenueCat is not configured');
    const res = await this.fetchImpl(`${env.REVENUECAT_BASE_URL}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      this.log.warn(`${init.method ?? 'GET'} ${path} → ${res.status}`);
      throw new AppError('DEPENDENCY_DOWN', 'RevenueCat did not answer');
    }
    return (await res.json().catch(() => ({}))) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  async getSubscriber(appUserId: string): Promise<RcSubscriber | null> {
    const body = await this.call(`/v1/subscribers/${encodeURIComponent(appUserId)}`);
    if (!body) return null;
    const sub = body.subscriber ?? {};
    const ent = sub.entitlements?.premium;
    const prod = ent ? sub.subscriptions?.[ent.product_identifier] : undefined;
    // a one-time (lifetime) purchase is listed under non_subscriptions, newest last: it still has a store and a sandbox flag
    const once = ent && !prod ? sub.non_subscriptions?.[ent.product_identifier]?.at?.(-1) : undefined;
    return {
      entitlement: ent ? { productId: ent.product_identifier, expiresAt: ent.expires_date ? new Date(ent.expires_date) : null, purchasedAt: ent.purchase_date ? new Date(ent.purchase_date) : null } : null,
      subscription: prod ? { periodType: prod.period_type ?? null, store: prod.store ?? null, willRenew: !prod.unsubscribe_detected_at, billingIssue: !!prod.billing_issues_detected_at, sandbox: !!prod.is_sandbox }
        : once ? { periodType: 'normal', store: once.store ?? null, willRenew: false, billingIssue: false, sandbox: !!once.is_sandbox } : null,
    };
  }

  /** Free premium until `endsAt` (support gift). */
  async grantPromotional(appUserId: string, endsAt: Date) {
    const path = `/v1/subscribers/${encodeURIComponent(appUserId)}`;
    // RevenueCat answers 404 to a grant for a subscriber it has never seen (an account made in the CMS that never opened the app):
    // this read creates the subscriber first
    await this.call(path);
    const r = await this.call(`${path}/entitlements/premium/promotional`, { method: 'POST', body: JSON.stringify({ end_time_ms: endsAt.getTime() }) });
    if (!r) throw new AppError('DEPENDENCY_DOWN', 'RevenueCat did not grant premium'); // never report a gift that did not happen
  }

  /** Account deletion: RevenueCat forgets this subscriber (their store subscription is not cancelled by this). */
  async deleteSubscriber(appUserId: string) {
    await this.call(`/v1/subscribers/${encodeURIComponent(appUserId)}`, { method: 'DELETE' });
  }

  /** Make `regular` the current offering (the Founding offer is over). Idempotent on RevenueCat's side. */
  async switchOffering(lookupKey: string) {
    await this.call(`/v2/projects/${env.REVENUECAT_PROJECT_ID}/offerings/${encodeURIComponent(lookupKey)}`, { method: 'POST', body: JSON.stringify({ is_current: true }) });
  }
}
