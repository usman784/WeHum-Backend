import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { foundingGrants, users, websiteMemberships } from '../../db/schema';
import { DRIZZLE, type DB } from '../../infra/core.module';
import { ConfigService } from '../config/config.service';
import { RcProcessor } from './rc.processor';
import { RevenueCatClient } from './revenuecat.client';

/** Founding members get the release day + 13 months (one month free). */
export const FOUNDING_MONTHS = 13;

/** Release day (YYYY-MM-DD, UTC midnight) and the end of the term: +13 calendar months, clamped (31 Jan + 1 month = 28 Feb). */
export function foundingTerm(releaseDate: string, months = FOUNDING_MONTHS) {
  const start = new Date(`${releaseDate}T00:00:00Z`);
  const y = start.getUTCFullYear(), m = start.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return { start, end: new Date(Date.UTC(y, m, Math.min(start.getUTCDate(), lastDay))) };
}

/**
 * Podia buyers: when a verified account with a listed email signs in, it gets premium from the release date (CMS → Settings →
 * Releases) for 13 months, as a RevenueCat promotional grant plus a website_memberships row. Never throws: a failure only means
 * the next sign-in tries again, and login itself must not depend on RevenueCat.
 */
@Injectable()
export class FoundingService {
  private readonly log = new Logger('Founding');
  constructor(@Inject(DRIZZLE) private readonly db: DB, private readonly config: ConfigService, private readonly rc: RevenueCatClient, private readonly proc: RcProcessor) {}

  /** What sign-in awaits: the grant usually finishes inside the first sign-in, but a slow RevenueCat never holds the login longer than `ms`. */
  async applyFast(userId: string, ms = 3000): Promise<void> {
    await Promise.race([this.apply(userId), new Promise<void>((r) => setTimeout(r, ms).unref())]);
  }

  async apply(userId: string): Promise<void> {
    try {
      const { releaseDate } = await this.config.value<{ releaseDate?: string }>('main');
      if (!releaseDate) return; // no date set yet: nothing to count from
      const [u] = await this.db.select({ email: users.email, verifiedAt: users.emailVerifiedAt }).from(users).where(eq(users.id, userId));
      if (!u?.email || !u.verifiedAt) return; // an unverified address proves nothing: anyone could type a buyer's email
      const [g] = await this.db.select({ email: foundingGrants.email }).from(foundingGrants).where(eq(foundingGrants.email, u.email.toLowerCase()));
      if (!g) return;
      const { start, end } = foundingTerm(releaseDate);
      if (end.getTime() <= Date.now()) return;
      const [w] = await this.db.select({ endsAt: websiteMemberships.endsAt, renewing: websiteMemberships.renewing }).from(websiteMemberships).where(eq(websiteMemberships.userId, userId));
      if (w?.renewing) return; // already a paying website member in the CMS: never overwrite their row (the renewal job owns it)
      if (w && w.endsAt.getTime() >= end.getTime()) return; // already applied (or something longer): a later release date re-applies here
      await this.rc.grantPromotional(userId, end);
      await this.proc.syncUser(userId);
      // the row goes last: if anything above failed it is missing, so the next sign-in repairs it
      // not renewing: the founding year ends on its own; renewal is a separate decision
      const row = { plan: 'yearly', startedAt: start, endsAt: end, renewing: false, updatedAt: new Date() };
      await this.db.insert(websiteMemberships).values({ userId, ...row }).onConflictDoUpdate({ target: websiteMemberships.userId, set: row });
    } catch (e) {
      this.log.warn(`founding grant for ${userId} not applied: ${(e as Error).message}`);
    }
  }
}
