/** BR-0001 for problem reports, FR-0001 for feature suggestions. */
export const codeOf = (r: { code: number; type: string }) => `${r.type === 'feature' ? 'FR' : 'BR'}-${String(r.code).padStart(4, '0')}`;
