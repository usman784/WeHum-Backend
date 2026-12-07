import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, lt } from 'drizzle-orm';
import { websiteMemberships } from '../../db/schema';
import { DRIZZLE, type DB } from '../../infra/core.module';
import { RcProcessor } from './rc.processor';
import { RevenueCatClient } from './revenuecat.client';

export const DAY = 86_400_000;
/** Website memberships (CMS "Add member"): Monthly = 31 days, Yearly = 366 days. */
export const PLAN_DAYS = { monthly: 31, yearly: 366 } as const;
export type Plan = keyof typeof PLAN_DAYS;
export const termEnd = (start: Date, plan: Plan) => new Date(start.getTime() + PLAN_DAYS[plan] * DAY);
/** Renewing website memberships are extended this long before their term ends, so access never has a gap. */
export const RENEW_AHEAD_MS = DAY;

/** Worker job (hourly): renewing website memberships that end within a day get one more term through RevenueCat. */
@Injectable()
export class WebsiteRenewal {
  private readonly log = new Logger('WebsiteRenewal');
  constructor(@Inject(DRIZZLE) private readonly db: DB, private readonly rc: RevenueCatClient, private readonly proc: RcProcessor) {}

  /** A failed grant leaves the row as it was, so the next run tries again (still before the term ends). Unticked rows simply run out. */
  async run(now = Date.now()) {
    const due = await this.db.select().from(websiteMemberships)
      .where(and(eq(websiteMemberships.renewing, true), lt(websiteMemberships.endsAt, new Date(now + RENEW_AHEAD_MS))));
    let renewed = 0;
    for (const w of due) {
      const plan = w.plan as Plan;
      if (!PLAN_DAYS[plan]) continue;
      let end = termEnd(w.endsAt, plan);
      while (end.getTime() <= now) end = termEnd(end, plan);
      try {
        await this.rc.grantPromotional(w.userId, end);
        // only if nobody changed the row meanwhile (two runs at once never extend twice)
        await this.db.update(websiteMemberships).set({ endsAt: end, updatedAt: new Date() })
          .where(and(eq(websiteMemberships.userId, w.userId), eq(websiteMemberships.endsAt, w.endsAt)));
        await this.proc.syncUser(w.userId).catch(() => null); // the RevenueCat webhook brings it too
        renewed++;
      } catch (e) {
        this.log.warn(`website membership ${w.userId} not renewed: ${(e as Error).message}`);
      }
    }
    return { due: due.length, renewed };
  }
}
