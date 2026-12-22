import { sql } from 'drizzle-orm';
import type { DB } from '../../infra/core.module';
import { DEMO_EMAIL } from '../analytics/real-users';
import { paidLiveSql } from '../entitlements/access';

/**
 * The one definition of "a paying member", used by the Dashboard, the Subscriptions screen, the Users list and the live ticker:
 * a real person (not a test, demo or deleted account) with a live purchase from Apple or Google through RevenueCat, made with real
 * money (not the sandbox). Trials, free gifts, founding grants and website (Podia) members come as trial/`promotional` and are not paying.
 * `alias` is the SQL name of the `entitlements` row.
 */
export const realEntitlementSql = (a: string) => sql.raw(`(${a}.store IN ('app_store', 'play_store') AND NOT ${a}.sandbox AND EXISTS (SELECT 1 FROM users tu WHERE tu.id = ${a}.user_id AND tu.deleted_at IS NULL AND NOT tu.is_test_account AND coalesce(tu.email, '') NOT LIKE '${DEMO_EMAIL}'))`);
export const REAL_ENTITLEMENT = realEntitlementSql('e');
/** Same rule for a `subscription_events` row: an Apple or Google purchase made with real money (RevenueCat marks test purchases SANDBOX). */
export const realMoneyEventSql = (a: string) => sql.raw(`(${a}.store IN ('APP_STORE', 'MAC_APP_STORE', 'PLAY_STORE') AND coalesce(${a}.raw->'event'->>'environment', '') <> 'SANDBOX')`);
/** Same "live" rule the app uses for access (renewals get a short grace while the webhook is on its way). */
export const LIVE_ENTITLEMENT = paidLiveSql('e');

/** Price per month when RevenueCat has not reported a price for the product yet (list prices). */
export const MONTHLY_USD: Record<string, number> = { wehum_annual_founding: 59 / 12, wehum_annual: 79 / 12, wehum_monthly: 9.99 };

/** Monthly value of one member on `product`: monthly as is, annual ÷ 12, a one-time (lifetime) purchase adds nothing recurring. */
export function monthlyValue(product: string | null, reported: number | undefined) {
  const p = product ?? '';
  if (/lifetime/i.test(p)) return 0;
  return reported !== undefined ? reported / (/monthly/i.test(p) ? 1 : 12) : (MONTHLY_USD[p] ?? 0);
}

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
    // MRR at the latest USD price RevenueCat reported for the product (never invented)
    mrr += r.n * monthlyValue(r.product, price.get(r.product ?? ''));
  }
  return { paying, trial, mrrUsd: Math.round(mrr * 100) / 100 };
}
