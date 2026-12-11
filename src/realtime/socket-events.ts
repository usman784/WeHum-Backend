/**
 * Socket.IO contract (spec §7). Copy this file into the CMS (`src/lib/socket-events.ts`);
 * the Flutter app mirrors it in `lib/core/realtime/socket_events.dart`.
 */
export type Ack<T = unknown> = { ok: true; data: T } | { ok: false; code: string };

export type LiveRoom = 'today' | 'world' | 'silence' | `motd:${string}` | `session:${string}` | `lobby:${string}`;

export interface LiveAgg {
  total: number;              // unique users meditating now
  countries: number;
  top: { c: string; n: number }[]; // ISO-2, top 50
  todayTop?: { c: string; n: number }[]; // where people meditated today (ISO-2, top 50)
  belts?: { americas: number; emea: number; apac: number }; // the same people grouped (Stitch)
  cities?: { c: string; name: string; lat: number; lng: number; n: number }[]; // cities with 3+ people meditating now (position rounded to ~10 km)
  quiet: boolean;             // total < emptyRoomThreshold
  meditatedToday: number;
  vibration: number;          // 0–100
  at: number;                 // server ms
}

/** The Silence Room right now (room `silence`): totals, belts and countries (ISO-2, top 50), never who. */
export interface SilenceLive {
  people: number;
  countries: number;
  top: { c: string; n: number }[];
  todayTop: { c: string; n: number }[]; // where people meditated in silence today (the map of a quiet room)
  todayTotal: number; // silence sits finished today (counted or completed), so the room's "today" number moves live
  belts: { americas: number; emea: number; apac: number };
  quiet: boolean;
  at: number;
}

// ── /live (app)
export interface LiveClientToServer {
  'room:join': (p: { room: LiveRoom }, ack: (r: Ack) => void) => void;
  'room:leave': (p: { room: LiveRoom }) => void;
  'time:sync': (p: { t0: number }, ack: (r: Ack<{ t0: number; serverTime: number }>) => void) => void;
  'presence:start': (p: { meditationId: string; sessionId?: string; kind: string; lengthMin?: number; mode: 'solo' | 'group' | 'silence' },
    ack: (r: Ack<{ together: { people: number; countries: number } }>) => void) => void;
  'presence:beat': (p: { meditationId: string }) => void;
  'presence:stop': (p: { meditationId: string }) => void;
  'lobby:join': (p: { date: string }, ack: (r: Ack<{ startsAt: string; waiting: number }>) => void) => void;
  'lobby:leave': (p: { date: string }) => void;
  'auth:refresh': (p: { token: string }, ack: (r: Ack) => void) => void;
}

export interface LiveServerToClient {
  'live:agg': (p: LiveAgg) => void;
  /** The status of one of this user's feedback reports changed (room user:{id}). */
  'bugreport:changed': (p: { id: string; status: string }) => void;
  'session:live': (p: { sessionId: string; people: number; countries: number }) => void;
  'silence:live': (p: SilenceLive) => void;
  'motd:stats': (p: { date: string; practicedToday: number }) => void;
  'lobby:state': (p: { date: string; waiting: number; countries: number; regions: { r: string; n: number }[]; byBelt?: { americas: number; emea: number; apac: number }; intentions?: Record<string, number>; startsAt: string }) => void;
  'group:start': (p: { date: string; startsAt: string; sessionId: string; lengthMin: number; mediaKey: string }) => void;
  'dedication:new': (p: { sessionId: string; items: unknown[] }) => void;
  'dedication:holding': (p: { id: string; holdingCount: number }) => void;
  'dedication:removed': (p: { id: string }) => void;
  'gratitude:new': (p: { kind: 'gratitude' | 'affirmation' | 'love'; item: unknown }) => void;   // room gratitude:{kind} (P11)
  'gratitude:removed': (p: { kind: 'gratitude' | 'affirmation' | 'love'; id: string }) => void;
  /** `rev` grows with every change of the account's access: a client drops an event older than the one it has. `source` is none | paid | beta | paid+beta. */
  'entitlement:changed': (p: { active: boolean; productId: string | null; periodType: string | null; expiresAt: string | null; billingIssue: boolean; source?: string; betaExpiresAt?: string | null; rev?: number; willRenew?: boolean; isFounding?: boolean; userId?: string }) => void;
  /** Something about the account was changed from the CMS (reason `sample_reset` | `progress_reset`): refetch the profile and progress. Reason `stats`: a meditation was counted, refetch progress only. */
  'account:changed': (p: { reason: string }) => void;
  /** The person finished a meditation (any device): mark it practiced. */
  'practiced:changed': (p: { sessionId: string; at: string }) => void;
  'inbox:new': (p: { item: unknown }) => void;
  'config:changed': (p: { key: string; version: number }) => void;
  'catalog:changed': (p: { version: number }) => void;
  'auth:expiring': (p: { exp: number }) => void;
  /** reason: signed_out | account_suspended | account_deleted | password_reset | access_changed */
  'force:logout': (p: { reason: string }) => void;
  error: (p: { code: string }) => void;   // RATE_LIMITED, TOKEN_EXPIRED
}

// ── /admin (CMS)
export type EntityType = 'session' | 'media' | 'theme' | 'teacher' | 'program' | 'motd' | 'dailyMessage' | 'soundBlock' | 'sos'
  | 'config' | 'notification' | 'challenge' | 'admin' | 'user' | 'dedication' | 'breathPattern' | 'gratitude' | 'betaBatch' | 'bugReport';

export interface AdminClientToServer {
  subscribe: (p: { channels: string[] }, ack: (r: Ack<{ joined: string[] }>) => void) => void;
  unsubscribe: (p: { channels: string[] }) => void;
  'editing:start': (p: { type: EntityType; id: string }) => void;
  'editing:stop': (p: { type: EntityType; id: string }) => void;
  'auth:refresh': (p: { token: string }, ack: (r: Ack) => void) => void;
}

export interface AdminServerToClient {
  'entity:changed': (p: { type: EntityType; id: string; op: 'create' | 'update' | 'delete'; version: number; by: { id: string; name: string } | null }) => void;
  'dashboard:kpis': (p: { liveNow: number; meditationsToday: number; minutesToday: number; payingMembers: number; inTrial: number; mrrUsd: number; founding: { taken: number; cap: number; open: boolean }; moderationOpen: number; silenceNow?: number; silenceCountries?: { c: string; n: number }[];
    onlineNow?: number; onlineGuests?: number; onlineCountries?: { c: string; n: number }[];
    onlineCities?: { c: string; name: string; lat: number; lng: number; n: number }[]; meditatingCities?: { c: string; name: string; lat: number; lng: number; n: number }[]; at: number }) => void;
  'live:agg': (p: LiveAgg) => void;
  'moderation:new': (p: { dedication: unknown; flags: string[] }) => void;
  'moderation:count': (p: { open: number }) => void;
  'subs:event': (p: { event: unknown }) => void;
  'config:changed': (p: { key: string; version: number }) => void;
  'users:new': (p: { count: number }) => void;
  /** A tester sent a problem report or feature suggestion (rooms role:owner/admin/editor). */
  'bugreport:new': (p: { id: string; code: string; type: string; severity: string | null }) => void;
  /** A report's status changed (plain status; the operator refetches the fix details). */
  'bugreport:changed': (p: { id: string; status: string }) => void;
  /** A user opened or closed the app (room `users`). `lastActiveAt` comes with "offline". */
  'users:presence': (p: { id: string; online: boolean; at: number; lastActiveAt?: string }) => void;
  'job:progress': (p: { id: string; type: string; status: string; progress: number; error?: string; result?: unknown }) => void;
  'editing:presence': (p: { type: EntityType; id: string; admins: { id: string; name: string }[] }) => void;
  'notification:stats': (p: { id: string; delivered: number; opened: number; failed: number }) => void;
  'auth:expiring': (p: { exp: number }) => void;
  'force:logout': (p: { reason: string }) => void;
  error: (p: { code: string }) => void;
}
