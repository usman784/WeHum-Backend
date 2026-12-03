import { z } from 'zod';

export const timezoneSchema = z.string().min(1).max(64).refine((value) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'Unknown time zone');

/** Older clients may omit this header. Ignore invalid values so auth and push registration still work. */
export function timezoneFromHeader(value: unknown): string | undefined {
  const result = timezoneSchema.safeParse(value);
  return result.success ? result.data : undefined;
}
