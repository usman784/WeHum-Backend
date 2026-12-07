import type { Repo } from './github.client';

/** Paths a fix may never change without a human (spec §6.4). `dir/**` = everything under dir. */
export const PROTECTED: Record<Repo, string[]> = {
  backend: [
    'src/db/schema.ts', 'drizzle/**', 'src/modules/auth/**', 'src/modules/admin-auth/**', 'src/modules/subscriptions/**', 'src/modules/entitlements/**',
    'src/modules/beta/**', 'src/modules/users-admin/**', 'src/modules/bug-reports/**', 'src/common/auth.ts', 'src/config/**', 'deploy/**', '.github/**',
    'ops/**', 'package.json', 'package-lock.json', 'openapi/**', 'src/realtime/socket-events.ts',
    // code that runs in CI or sets the security boundary
    '.npmrc', 'Dockerfile', 'docker-compose.yml', 'vitest.config.ts', 'tsconfig.json', 'tsconfig.build.json', 'scripts/**', 'src/main.ts', 'src/app.factory.ts',
    'src/app.module.ts', 'src/infra/**', 'src/common/**', 'src/modules/admin/**', 'test/setup-env.ts',
  ],
  cms: [
    '.github/**', 'deploy/**', 'package.json', 'pnpm-lock.yaml', 'src/lib/rbac.ts', 'openapi/**', 'src/lib/socket-events.ts', 'src/lib/api-types.ts',
    '.npmrc', 'vite.config.ts', 'vitest.config.ts', 'playwright.config.ts', 'tsconfig.json', 'scripts/**', 'src/lib/api.ts', 'src/lib/session.ts',
  ],
  app: ['.github/**', 'pubspec.yaml', 'pubspec.lock', 'android/**', 'ios/**', 'lib/core/realtime/socket_events.dart', 'lib/core/network/**', 'lib/core/config/**', 'env/**'],
};
const TEST_FILE = /(\.e2e\.ts|\.test\.tsx?|\.spec\.tsx?|_test\.dart)$/;
export const MAX_LINES = 300, MAX_FILES = 10;

const hit = (pattern: string, file: string) => {
  const p = pattern.toLowerCase(), f = file.toLowerCase(); // macOS/Windows checkouts are case-insensitive
  return p.endsWith('/**') ? f.startsWith(p.slice(0, -2)) : f === p;
};

export interface GatePr { repo: Repo; files: { filename: string; previous_filename?: string; additions: number; deletions: number }[] }

/** Whether a fix may merge without a human. Every failed rule is listed, in words the operator reads in the CMS. */
export function gate(prs: GatePr[], agentDone: boolean): { ok: boolean; reasons: string[]; protectedHits: string[] } {
  const reasons: string[] = [];
  // a rename counts for both names: moving a protected file out is a change to it
  const protectedHits = prs.flatMap((p) => p.files.filter((f) => [f.filename, f.previous_filename].some((n) => n && PROTECTED[p.repo].some((g) => hit(g, n)))).map((f) => `${p.repo}/${f.filename}`));
  if (!agentDone) reasons.push('The fix did not finish');
  if (!prs.length) reasons.push('No pull request');
  for (const p of prs) {
    const lines = p.files.reduce((s, f) => s + f.additions + f.deletions, 0);
    if (lines > MAX_LINES) reasons.push(`${p.repo}: ${lines} changed lines (max ${MAX_LINES})`);
    if (p.files.length > MAX_FILES) reasons.push(`${p.repo}: ${p.files.length} files (max ${MAX_FILES})`);
  }
  if (prs.length && !prs.some((p) => p.files.some((f) => TEST_FILE.test(f.filename)))) reasons.push('No test was added or changed');
  if (protectedHits.length) reasons.push(`Touches protected paths: ${protectedHits.join(', ')}`);
  return { ok: !reasons.length, reasons, protectedHits };
}
