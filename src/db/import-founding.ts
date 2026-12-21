/** Usage: npm run founding:import -- path/to/paid-customers.csv   (header: Name,Email; safe to run again) */
import { readFileSync } from 'node:fs';
import { parseFounding } from '../modules/subscriptions/founding.import';
import { createDb, createPool } from './client';
import { foundingGrants } from './schema';

export async function importFounding(text: string, url?: string) {
  const { rows, fileError } = parseFounding(text);
  if (fileError) throw new Error(fileError);
  const ok = rows.filter((r) => r.status === 'ok');
  const skipped = rows.length - ok.length;
  const pool = createPool(url);
  try {
    const db = createDb(pool);
    const inserted = ok.length ? await db.insert(foundingGrants).values(ok.map((r) => ({ email: r.email, name: r.name }))).onConflictDoNothing().returning({ e: foundingGrants.email }) : [];
    return { listed: ok.length, added: inserted.length, skipped };
  } finally { await pool.end(); }
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('Usage: npm run founding:import -- <file.csv>'); process.exit(1); }
  importFounding(readFileSync(file, 'utf8')).then((r) => { console.log(r); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
}
