import { sql } from 'drizzle-orm';
import type { DB } from '../../infra/core.module';
import { DEMO_EMAIL } from '../analytics/real-users';

/**
 * The one definition of "a paying member", used by the Dashboard, the Subscriptions screen and the live ticker: a real person
 * (not a test or demo account) with a live subscription that came from a store or Stripe. Free trials, free gifts, founding
 * grants and website (Podia) members come from RevenueCat as `promotional` and are not paying.
 * SQL over `entitlements` aliased `e`.
 */
export const REAL_ENTITLEMENT = sql.raw(`e.store IS DISTINCT FROM 'promotional' AND NOT EXISTS (SELECT 1 FROM users tu WHERE tu.id = e.user_id AND (tu.is_test_account OR coalesce(tu.email, '') LIKE '${DEMO_EMAIL}'))`);
export const LIVE_ENTITLEMENT = sql.raw(`e.active AND (e.expires_at IS NULL OR e.expires_at > now())`);

/** Price per month when RevenueCat has not reported a price for the product yet (list prices). */
export const MONTHLY_USD: Record<string, number> = { wehum_annual_founding: 59 / 12, wehum_annual: 79 / 12, wehum_monthly: 9.99 };

export async function payingStats(db: DB) {
  const [counts, prices] = await Promise.all([
    db.execute<{ product: string | null; trial: boolean; n: number }>(sql`SELECT e.product_id AS product, (e.period_type = 'trial') AS trial, count(*)::int AS n FROM entitlements e WHERE ${LIVE_ENTITLEMENT} AND ${REAL_ENTITLEMENT} AND e.product_id IS NOT NULL GROUP BY 1, 2`),
    db.execute<{ product: string; price: string }>(sql`SELECT DISTINCT ON (product_id) product_id AS product, price_usd::text AS price FROM subscription_events WHERE price_usd > 0 AND product_id IS NOT NULL ORDER BY product_id, event_at DESC`),
  ]);
  const price = new Map(prices.rows.map((p) => [p.product, Number(p.price)]));
  let paying = 0, trial = 0, mrr = 0;
  for (const r of counts.rows) {
    if (r.trial) { trial += r.n; continue; }
    paying += r.n;
    // MRR = monthly + annual ÷ 12, at the latest USD price RevenueCat reported for the product (never invented)
    const reported = price.get(r.product ?? '');
    mrr += r.n * (reported !== undefined ? reported / (/monthly/i.test(r.product ?? '') ? 1 : 12) : (MONTHLY_USD[r.product ?? ''] ?? 0));
  }
  return { paying, trial, mrrUsd: Math.round(mrr * 100) / 100 };
}
