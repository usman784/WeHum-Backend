# WeHum workspace (agent copy)

Three independent repos side by side. Run git and tools inside each folder.

| Folder | Stack |
|---|---|
| `backend/` | Node 22, NestJS on Fastify, PostgreSQL 16 via Drizzle, Redis, Socket.IO, BullMQ |
| `cms/` | React, TypeScript, Vite, Tailwind, TanStack Query, pnpm 9 |
| `app/` | Flutter, GetX, dio, socket_io_client, drift |

Each repo has a spec (`backend/WeHum_Backend_Spec.md`, `cms/WeHum_CMS_Spec.md`, `app/WeHum_App_Spec.md`); §0 is the source of truth.

## Backend
- One codebase, three roles by `APP_ROLE` (api, worker, scheduler). Modules in `src/modules/*`.
- Schema is `src/db/schema.ts`; never edit migrations or schema in a fix.
- Every success response is wrapped `{ data, meta? }`; errors use stable codes from `src/common/errors.ts` (`AppError`).
- Tests: vitest against real Postgres/Redis/MinIO. One file: `npx vitest run test/<name>.e2e.ts`. Never run two suites at once.
- `npm run typecheck` must pass.

## CMS
- Features in `src/features/*`, shared UI in `src/ui`. `src/lib/api-types.ts` is generated: never edit it.
- `pnpm lint` (zero warnings), `pnpm typecheck`, `pnpm exec vitest run <file>`.

## App
- GetX (never suggest other state management). Routes in `lib/app/routes/app_pages.dart`, bindings in `lib/app/bindings/`.
- Features in `lib/features/<name>/{controllers,views}`; network in `lib/core/network`.
- `flutter analyze` (no issues) and `flutter test <file>`.

## Rules
- Smallest fix for the root cause, with a test that reproduces the bug. No unrelated changes, no new dependencies.
- When a test finds a real bug, fix the code; never weaken or skip the test.
