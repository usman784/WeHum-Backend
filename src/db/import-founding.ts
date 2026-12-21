/** Usage: npm run founding:import -- path/to/paid-customers.csv   (header: Name,Email; safe to run again) */
import { readFileSync } from 'node:fs';
import { parseCsv } from '../modules/beta/beta.logins';
import { createDb, createPool } from './client';
import { foundingGrants } from './schema';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export async function importFounding(text: string, url?: string) {
  const [head, ...rows] = parseCsv(text);
  const col = (n: string) => (head ?? []).findIndex((h) => h.trim().toLowerCase() === n);
  const ei = col('email'), ni = col('name');
  if (ei < 0) throw new Error('The CSV needs an "Email" column');
  const byEmail = new Map<string, string | null>();
  let skipped = 0;
  for (const r of rows) {
    const email = (r[ei] ?? '').trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) { skipped++; continue; }
    byEmail.set(email, ni >= 0 ? (r[ni] ?? '').trim().slice(0, 200) || null : null);
  }
  const pool = createPool(url);
  try {
    const db = createDb(pool);
    const inserted = byEmail.size ? await db.insert(foundingGrants).values([...byEmail].map(([email, name]) => ({ email, name }))).onConflictDoNothing().returning({ e: foundingGrants.email }) : [];
    return { listed: byEmail.size, added: inserted.length, skipped };
  } finally { await pool.end(); }
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('Usage: npm run founding:import -- <file.csv>'); process.exit(1); }
  importFounding(readFileSync(file, 'utf8')).then((r) => { console.log(r); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
}
