import { describe, expect, it } from 'vitest';
import { gate } from './gate';

const f = (filename: string, n = 5) => ({ filename, additions: n, deletions: 0 });

describe('fix safety gate', () => {
  it('passes a small fix with a test and no protected path', () => {
    expect(gate([{ repo: 'backend', files: [f('src/modules/today/today.service.ts'), f('test/p4-today.e2e.ts')] }], true)).toEqual({ ok: true, reasons: [], protectedHits: [] });
  });
  it('lists every broken rule', () => {
    const g = gate([{ repo: 'backend', files: [f('src/db/schema.ts', 400), ...Array.from({ length: 10 }, (_, i) => f(`src/x${i}.ts`))] }], false);
    expect(g.ok).toBe(false);
    expect(g.reasons).toEqual(['The fix did not finish', 'backend: 450 changed lines (max 300)', 'backend: 11 files (max 10)', 'No test was added or changed', 'Touches protected paths: backend/src/db/schema.ts']);
  });
  it('protects folders, per repo', () => {
    expect(gate([{ repo: 'app', files: [f('android/app/build.gradle.kts'), f('test/a_test.dart')] }], true).protectedHits).toEqual(['app/android/app/build.gradle.kts']);
    expect(gate([{ repo: 'cms', files: [f('src/features/x/Page.tsx'), f('src/features/x/Page.test.tsx')] }], true).ok).toBe(true);
    expect(gate([{ repo: 'backend', files: [f('src/modules/bug-reports/gate.ts'), f('test/a.e2e.ts')] }], true).ok).toBe(false); // the pipeline cannot change itself
  });
  it('no pull request is not ok', () => { expect(gate([], true).ok).toBe(false); });
  it('a rename out of a protected path, or other letter case, still counts', () => {
    expect(gate([{ repo: 'backend', files: [{ ...f('src/db/old.ts'), previous_filename: 'src/db/schema.ts' }, f('test/a.e2e.ts')] }], true).ok).toBe(false);
    expect(gate([{ repo: 'app', files: [f('Android/app/x.kt'), f('test/a_test.dart')] }], true).ok).toBe(false);
  });
});
