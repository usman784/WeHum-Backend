import { sql, type SQL } from 'drizzle-orm';

/**
 * Who is left out of every Analytics and Dashboard number: beta testers / test accounts and the fictional demo audience
 * (`seed:demo` gives each one an e-mail ending @demo.wehum). Website (Podia) members are real people and stay in.
 */
export const DEMO_EMAIL = '%@demo.wehum';

/** For a query that already has the users table as `alias`. */
export const isInternal = (alias = 'u'): SQL => sql.raw(`(${alias}.is_test_account OR coalesce(${alias}.email, '') LIKE '${DEMO_EMAIL}')`);

/** For a table with a user id column: true when that user is a real person (or the row has no user at all). */
export const byRealUser = (col: string): SQL => sql.raw(`NOT EXISTS (SELECT 1 FROM users tu WHERE tu.id = ${col} AND (tu.is_test_account OR coalesce(tu.email, '') LIKE '${DEMO_EMAIL}'))`);
