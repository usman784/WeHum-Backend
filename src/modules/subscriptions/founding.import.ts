import { parseCsv } from '../beta/beta.logins';

export const FOUNDING_TEMPLATE = 'Name,Email\nJane Example,jane@example.com\nSam Sample,sam@example.com\n';
export const FOUNDING_MAX_ROWS = 5000;
const EMAIL = /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/;

export interface FoundingRow { line: number; name: string | null; email: string; status: 'ok' | 'duplicate' | 'invalid'; error: string | null }

/** Header needs an Email column (Name optional, other columns ignored). Emails are lower-cased; one bad row never hides the others. */
export function parseFounding(text: string): { rows: FoundingRow[]; fileError: string | null } {
  const table = parseCsv(text).filter((r) => r.some((c) => c.trim() !== ''));
  const [head, ...body] = table;
  if (!head) return { rows: [], fileError: 'The file is empty. Use the template: a header row "Name,Email", then one buyer per row.' };
  const col = (n: string) => head.findIndex((h) => h.trim().toLowerCase() === n);
  const ei = col('email'), ni = col('name');
  if (ei < 0) return { rows: [], fileError: 'The first row must be a header with an "Email" column (and optionally "Name"). Download the template to see the format.' };
  if (body.length === 0) return { rows: [], fileError: 'The file has a header but no buyers.' };
  if (body.length > FOUNDING_MAX_ROWS) return { rows: [], fileError: `At most ${FOUNDING_MAX_ROWS} buyers per file. Split the file and import it in parts.` };
  const seen = new Map<string, number>();
  const rows = body.map((r, i): FoundingRow => {
    const line = i + 2, email = (r[ei] ?? '').trim().toLowerCase(), name = ni >= 0 ? (r[ni] ?? '').trim().slice(0, 200) || null : null;
    if (!email) return { line, name, email, status: 'invalid', error: 'No email' };
    if (email.length > 254 || !EMAIL.test(email)) return { line, name, email, status: 'invalid', error: 'Not a valid email address' };
    const first = seen.get(email);
    if (first) return { line, name, email, status: 'duplicate', error: `Same email as line ${first}` };
    seen.set(email, line);
    return { line, name, email, status: 'ok', error: null };
  });
  return { rows, fileError: null };
}
