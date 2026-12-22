/**
 * WeHum — PostgreSQL schema (Drizzle ORM). Authoritative data model (backend spec §4).
 * Conventions: UUID v7 ids generated in the app, snake_case columns, timestamptz UTC,
 * `version` int on CMS-edited rows for optimistic locking.
 * Migrations: `npm run db:generate` (drizzle-kit → ./drizzle/*.sql) then `npm run db:migrate`.
 */
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint, bigserial, boolean, char, check, customType, date, index, inet, integer, jsonb, numeric,
  pgEnum, pgTable, primaryKey, real, smallint, text, timestamp, uniqueIndex, uuid, varchar,
} from 'drizzle-orm/pg-core';

const citext = customType<{ data: string }>({ dataType: () => 'citext' });
const ts = (name: string) => timestamp(name, { withTimezone: true, precision: 3, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();
const updatedAt = () => ts('updated_at').notNull().defaultNow().$onUpdate(() => new Date());

// ───────────── Enums ─────────────
export const themePref = pgEnum('theme_pref', ['dark', 'light', 'system']);
export const authProvider = pgEnum('auth_provider', ['device', 'apple', 'google', 'email']);
export const platform = pgEnum('platform', ['ios', 'android']);
export const store = pgEnum('store', ['app_store', 'play_store', 'promotional', 'stripe']);
export const periodType = pgEnum('period_type', ['trial', 'normal', 'intro', 'promotional']);
export const sessionType = pgEnum('session_type', ['audio', 'video', 'youtube']);
export const access = pgEnum('access', ['free', 'premium']);
export const contentStatus = pgEnum('content_status', ['draft', 'scheduled', 'live', 'archived']);
export const meditationKind = pgEnum('meditation_kind', ['motd', 'group', 'solo', 'silence', 'custom', 'program', 'sos', 'free']);
export const messageType = pgEnum('message_type', ['audio', 'video', 'text']);
export const blockKind = pgEnum('block_kind', ['opening', 'core', 'closing', 'sound', 'bell', 'loop']);
export const dedicationStatus = pgEnum('dedication_status', ['visible', 'hidden', 'flagged']);
export const adminRole = pgEnum('admin_role', ['owner', 'admin', 'editor', 'moderator']);
export const adminStatus = pgEnum('admin_status', ['invited', 'active', 'disabled']);
export const jobType = pgEnum('job_type', ['media_probe', 'media_loudness', 'media_transcode', 'image_process', 'youtube_resolve', 'user_export', 'user_delete', 'push_send', 'rc_reconcile', 'beta_generate', 'beta_bulk']);
export const jobStatus = pgEnum('job_status', ['queued', 'running', 'done', 'failed', 'cancelled']);
export const notificationStatus = pgEnum('notification_status', ['draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed']);
export const gratitudeKind = pgEnum('gratitude_kind', ['gratitude', 'affirmation', 'love']);
export const audience = pgEnum('audience', ['all', 'members', 'free', 'trial', 'guests', 'country', 'founding']);
export const sendMode = pgEnum('send_mode', ['now', 'user_reminder_time', 'scheduled']);
export const emailTokenPurpose = pgEnum('email_token_purpose', ['verify', 'magic_link', 'password_reset', 'admin_invite', 'admin_reset']);
export const mediaStatus = pgEnum('media_status', ['uploading', 'processing', 'ready', 'failed']);
export const challengeCounts = pgEnum('challenge_counts', ['any', 'sleep', 'group']);
/** In-app feedback (bug-reporting spec §3.1). 'feature' = a feature suggestion: no severity, never fixed automatically. */
export const bugType = pgEnum('bug_type', ['crash', 'bug', 'ui', 'audio', 'subscription', 'content', 'other', 'feature']);
export const bugSeverity = pgEnum('bug_severity', ['critical', 'high', 'medium', 'low']);
export const fixState = pgEnum('fix_state', ['queued', 'running', 'pr_open', 'needs_approval', 'merging', 'merged', 'deployed', 'failed', 'needs_human', 'rejected', 'reverted']);
export const bugStatus = pgEnum('bug_status', ['new', 'planned', 'fixing', 'needs_approval', 'fixed_pending_release', 'deployed', 'resolved', 'rejected', 'duplicate']);

// ───────────── Users & auth ─────────────
export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  firstName: varchar('first_name', { length: 30 }),
  lastName: varchar('last_name', { length: 30 }),
  bio: varchar('bio', { length: 200 }),
  /** When this address was added to the newsletter list (null = not yet); `newsletterError` is set when the list refused it for good. */
  newsletterSyncedAt: ts('newsletter_synced_at'),
  newsletterError: varchar('newsletter_error', { length: 120 }),
  /** Public handle (3–20 of a-z 0-9 . _), unique ignoring case; changeable once per 7 days. */
  username: citext('username').unique(),
  usernameChangedAt: ts('username_changed_at'),
  /** Storage key of an uploaded photo, or the absolute URL the social provider gave us. */
  avatarUrl: text('avatar_url'),
  email: citext('email').unique(),
  emailVerifiedAt: ts('email_verified_at'),
  isGuest: boolean('is_guest').notNull().default(true),
  country: char('country', { length: 2 }),
  /** City for the CMS city map: the name and a position rounded to ~10 km (the server rounds), shown only while "show my country" is on. */
  city: varchar('city', { length: 80 }),
  cityLat: real('city_lat'),
  cityLng: real('city_lng'),
  timezone: varchar('timezone', { length: 64 }).notNull().default('UTC'),
  locale: varchar('locale', { length: 10 }).notNull().default('en'),
  theme: themePref('theme').notNull().default('dark'),
  reminderEnabled: boolean('reminder_enabled').notNull().default(true),
  reminderTime: char('reminder_time', { length: 5 }).notNull().default('07:00'),
  groupWarning: boolean('group_warning').notNull().default(false),
  dailyMessagePush: boolean('daily_message_push').notNull().default(true),
  showCountry: boolean('show_country').notNull().default(true),
  /** Stitch: weekly sit goal (1–7 days) shown on the streak strip. */
  weeklyGoal: smallint('weekly_goal').notNull().default(5),
  mutedAt: ts('muted_at'),
  /** Beta testers: set by the server when an admin generates or imports the account, never inferred from the e-mail or name. */
  isTestAccount: boolean('is_test_account').notNull().default(false),
  betaBatchId: uuid('beta_batch_id'),
  createdByAdminId: uuid('created_by_admin_id'),
  seedPreset: varchar('seed_preset', { length: 20 }),
  /** Free-text note an admin keeps about this person (e.g. what a beta tester is checking); never shown in the app. */
  adminNote: varchar('admin_note', { length: 1000 }),
  /** Contact e-mail an admin typed by hand. Not the login e-mail, not unique: it never blocks the person from registering with it. */
  contactEmail: varchar('contact_email', { length: 254 }),
  /** Suspension (not community muting): login, refresh, API and sockets are refused while set. */
  suspendedAt: ts('suspended_at'),
  suspendedReason: varchar('suspended_reason', { length: 200 }),
  /** Set the moment a deletion is accepted: access is blocked before the slow cleanup starts. */
  deletingAt: ts('deleting_at'),
  /** Monotonic revision stamped on every `entitlement:changed` event so clients can drop stale ones. */
  accessRev: integer('access_rev').notNull().default(0),
  tokenVersion: integer('token_version').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  lastActiveAt: ts('last_active_at').notNull().defaultNow(),
  deletedAt: ts('deleted_at'),
}, (t) => [
  index('users_guest_created_idx').on(t.isGuest, t.createdAt.desc()),
  index('users_test_batch_idx').on(t.betaBatchId, t.username).where(sql`${t.isTestAccount}`),
  index('users_last_active_idx').on(t.lastActiveAt.desc()),
  index('users_reminder_idx').on(t.timezone, t.reminderTime),
  index('users_first_name_trgm').using('gin', sql`${t.firstName} gin_trgm_ops`),
]);

export const authIdentities = pgTable('auth_identities', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  provider: authProvider('provider').notNull(),
  providerUid: varchar('provider_uid', { length: 255 }).notNull(),
  passwordHash: text('password_hash'),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('auth_identities_provider_uid').on(t.provider, t.providerUid), index('auth_identities_user_idx').on(t.userId)]);

export const devices = pgTable('devices', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  installId: varchar('install_id', { length: 64 }).notNull().unique(),
  platform: platform('platform').notNull(),
  pushToken: varchar('push_token', { length: 512 }).unique(),
  appVersion: varchar('app_version', { length: 20 }).notNull(),
  osVersion: varchar('os_version', { length: 40 }),
  model: varchar('model', { length: 80 }),
  /** The phone shows the daily reminder itself at the local wall-clock time (iOS), so the server does not push the nudge to it. */
  localReminder: boolean('local_reminder').notNull().default(false),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  createdAt: createdAt(),
}, (t) => [index('devices_user_idx').on(t.userId)]);

export const refreshTokens = pgTable('refresh_tokens', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  familyId: uuid('family_id').notNull(),
  tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
  deviceId: uuid('device_id'),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  revokedAt: ts('revoked_at'),
  createdAt: createdAt(),
}, (t) => [index('refresh_tokens_user_idx').on(t.userId), index('refresh_tokens_family_idx').on(t.familyId), index('refresh_tokens_exp_idx').on(t.expiresAt)]);

export const emailTokens = pgTable('email_tokens', {
  id: uuid('id').primaryKey(),
  purpose: emailTokenPurpose('purpose').notNull(),
  email: citext('email').notNull(),
  userId: uuid('user_id'),
  adminId: uuid('admin_id'),
  tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: createdAt(),
}, (t) => [index('email_tokens_email_purpose_idx').on(t.email, t.purpose)]);

export const entitlements = pgTable('entitlements', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  active: boolean('active').notNull().default(false),
  productId: varchar('product_id', { length: 80 }),
  store: store('store'),
  periodType: periodType('period_type'),
  startedAt: ts('started_at'),
  expiresAt: ts('expires_at'),
  willRenew: boolean('will_renew').notNull().default(false),
  billingIssue: boolean('billing_issue').notNull().default(false),
  isFounding: boolean('is_founding').notNull().default(false),
  /** Bought in the App Store / Play sandbox (TestFlight, testers): gives access, but is never paying or revenue. */
  sandbox: boolean('sandbox').notNull().default(false),
  lastEventAt: ts('last_event_at'),
  updatedAt: updatedAt(),
}, (t) => [index('entitlements_active_period_idx').on(t.active, t.periodType), index('entitlements_product_idx').on(t.productId)]);

/**
 * A membership bought on Raphael's website and added in the CMS. Premium itself is a RevenueCat promotional grant until
 * `endsAt`; this row keeps what RevenueCat cannot: the real start date and whether it renews. While `renewing`, the
 * server extends it by one more term before `endsAt`; unticked, access simply ends at `endsAt`.
 */
export const websiteMemberships = pgTable('website_memberships', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  plan: varchar('plan', { length: 10 }).notNull(), // monthly | yearly
  startedAt: ts('started_at').notNull(),
  endsAt: ts('ends_at').notNull(),
  renewing: boolean('renewing').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('website_memberships_renew_idx').on(t.renewing, t.endsAt)]);

/** Podia buyers (CSV import). A verified account with one of these emails gets one founding year from the release date (see FoundingService). */
export const foundingGrants = pgTable('founding_grants', {
  email: varchar('email', { length: 254 }).primaryKey(), // lower case
  name: varchar('name', { length: 200 }),
  createdAt: createdAt(),
});

export const userStats = pgTable('user_stats', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  minutesTotal: integer('minutes_total').notNull().default(0),
  meditationsTotal: integer('meditations_total').notNull().default(0),
  groupTotal: integer('group_total').notNull().default(0),
  dedicationsTotal: integer('dedications_total').notNull().default(0),
  firstMeditationAt: ts('first_meditation_at'),
  lastMeditationAt: ts('last_meditation_at'),
  updatedAt: updatedAt(),
});

export const userDailyStats = pgTable('user_daily_stats', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  localDate: date('local_date').notNull(),
  minutes: integer('minutes').notNull().default(0),
  meditations: integer('meditations').notNull().default(0),
  groupCount: integer('group_count').notNull().default(0),
}, (t) => [primaryKey({ columns: [t.userId, t.localDate] })]);

// ───────────── Content ─────────────
export const mediaAssets = pgTable('media_assets', {
  id: uuid('id').primaryKey(),
  kind: varchar('kind', { length: 20 }).notNull(),
  storageKey: text('storage_key').notNull().unique(),
  originalName: text('original_name'),
  mime: varchar('mime', { length: 80 }).notNull(),
  bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
  checksum: char('checksum', { length: 64 }),
  durationSec: integer('duration_sec'),
  loudnessLufs: numeric('loudness_lufs', { precision: 5, scale: 2 }),
  width: integer('width'),
  height: integer('height'),
  blurhash: varchar('blurhash', { length: 64 }),
  hlsKey: text('hls_key'),
  /** 30-second preview clip of an audio file (Stitch preview sheet). */
  previewKey: text('preview_key'),
  status: mediaStatus('status').notNull().default('uploading'),
  error: text('error'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
}, (t) => [index('media_assets_checksum_idx').on(t.checksum)]);

export const themes = pgTable('themes', {
  id: uuid('id').primaryKey(),
  slug: varchar('slug', { length: 60 }).notNull().unique(),
  name: varchar('name', { length: 60 }).notNull(),
  subtitle: varchar('subtitle', { length: 120 }),
  description: text('description'),
  iconKey: varchar('icon_key', { length: 40 }),
  iconMediaId: uuid('icon_media_id'),
  order: integer('order').notNull().default(0),
  visible: boolean('visible').notNull().default(true),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('themes_visible_order_idx').on(t.visible, t.order)]);

export const teachers = pgTable('teachers', {
  id: uuid('id').primaryKey(),
  name: varchar('name', { length: 80 }).notNull(),
  role: varchar('role', { length: 80 }),
  specialty: varchar('specialty', { length: 120 }),
  bio: text('bio'),
  quote: varchar('quote', { length: 280 }),
  photoMediaId: uuid('photo_media_id'),
  photoUrl: text('photo_url'),
  youtubeUrl: text('youtube_url'),
  instagramUrl: text('instagram_url'),
  websiteUrl: text('website_url'),
  visible: boolean('visible').notNull().default(true),
  canLeadGroup: boolean('can_lead_group').notNull().default(false),
  adminId: uuid('admin_id').unique(),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey(),
  slug: varchar('slug', { length: 120 }).notNull().unique(),
  title: varchar('title', { length: 120 }).notNull(),
  description: text('description'),
  type: sessionType('type').notNull(),
  access: access('access').notNull().default('premium'),
  themeId: uuid('theme_id').references(() => themes.id, { onDelete: 'set null' }),
  teacherId: uuid('teacher_id').references(() => teachers.id, { onDelete: 'set null' }),
  tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
  durationSec: integer('duration_sec').notNull(),
  mediaId: uuid('media_id'),
  youtubeId: varchar('youtube_id', { length: 20 }),
  coverMediaId: uuid('cover_media_id'),
  coverUrl: text('cover_url'),
  downloadable: boolean('downloadable').notNull().default(true),
  isSos: boolean('is_sos').notNull().default(false),
  sosFeeling: varchar('sos_feeling', { length: 40 }),
  sosSubtitle: varchar('sos_subtitle', { length: 80 }),
  sosOrder: integer('sos_order'),
  /** Chapters shown in the player: `[{ atSec, title }]`. */
  phases: jsonb('phases').notNull().default(sql`'[]'::jsonb`),
  status: contentStatus('status').notNull().default('draft'),
  publishAt: ts('publish_at'),
  plays: integer('plays').notNull().default(0),
  completions: integer('completions').notNull().default(0),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  updatedBy: uuid('updated_by'),
}, (t) => [
  index('sessions_status_publish_idx').on(t.status, t.publishAt),
  index('sessions_theme_status_idx').on(t.themeId, t.status),
  index('sessions_access_status_idx').on(t.access, t.status),
  index('sessions_sos_idx').on(t.isSos, t.sosOrder),
  index('sessions_tags_gin').using('gin', t.tags),
  index('sessions_title_trgm').using('gin', sql`${t.title} gin_trgm_ops`),
]);

export const programs = pgTable('programs', {
  id: uuid('id').primaryKey(),
  slug: varchar('slug', { length: 120 }).notNull().unique(),
  title: varchar('title', { length: 120 }).notNull(),
  description: text('description'),
  coverMediaId: uuid('cover_media_id'),
  coverUrl: text('cover_url'),
  access: access('access').notNull().default('premium'),
  unlockRule: varchar('unlock_rule', { length: 30 }).notNull().default('next_day_0700'),
  status: contentStatus('status').notNull().default('draft'),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const programDays = pgTable('program_days', {
  programId: uuid('program_id').notNull().references(() => programs.id, { onDelete: 'cascade' }),
  day: integer('day').notNull(),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'restrict' }),
  title: varchar('title', { length: 120 }),
}, (t) => [primaryKey({ columns: [t.programId, t.day] })]);

export const programProgress = pgTable('program_progress', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  programId: uuid('program_id').notNull().references(() => programs.id, { onDelete: 'cascade' }),
  startedAt: ts('started_at').notNull().defaultNow(),
  currentDay: integer('current_day').notNull().default(1),
  completedDays: integer('completed_days').array().notNull().default(sql`'{}'::int[]`),
  lastDayCompletedAt: ts('last_day_completed_at'),
  completedAt: ts('completed_at'),
}, (t) => [primaryKey({ columns: [t.userId, t.programId] })]);

export const challenges = pgTable('challenges', {
  id: uuid('id').primaryKey(),
  name: varchar('name', { length: 80 }).notNull(),
  days: integer('days').notNull(),
  counts: challengeCounts('counts').notNull().default('any'),
  minMinutes: integer('min_minutes').notNull().default(3),
  membersOnly: boolean('members_only').notNull().default(true),
  showOnYou: boolean('show_on_you').notNull().default(true),
  coverMediaId: uuid('cover_media_id'),
  startsAt: ts('starts_at'),
  /** Cohort sprint content (Stitch challenge detail). */
  blurb: text('blurb'),
  leadTeacherId: uuid('lead_teacher_id'),
  badgeName: varchar('badge_name', { length: 60 }),
  graceDays: smallint('grace_days').notNull().default(1),
  /** Local time each day unlocks, `HH:mm`. */
  unlockTime: char('unlock_time', { length: 5 }).notNull().default('07:00'),
  /** `[{ day, title, minutes, summary }]` */
  schedule: jsonb('schedule').notNull().default(sql`'[]'::jsonb`),
  status: contentStatus('status').notNull().default('draft'),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
});

export const challengeParticipants = pgTable('challenge_participants', {
  challengeId: uuid('challenge_id').notNull().references(() => challenges.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  joinedAt: ts('joined_at').notNull().defaultNow(),
  completedDays: integer('completed_days').notNull().default(0),
  /** The user's local date of the last day that counted (one count per day; missed days never reset progress). */
  lastDay: date('last_day'),
  finishedAt: ts('finished_at'),
}, (t) => [primaryKey({ columns: [t.challengeId, t.userId] }), index('challenge_participants_user_idx').on(t.userId)]);

export const motdDays = pgTable('motd_days', {
  date: date('date').primaryKey(),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'restrict' }),
  groupStartUtc: char('group_start_utc', { length: 5 }),
  groupLengthMin: integer('group_length_min'),
  practicedToday: integer('practiced_today').notNull().default(0),
  groupJoined: integer('group_joined').notNull().default(0),
  soloCount: integer('solo_count').notNull().default(0),
  version: integer('version').notNull().default(1),
  updatedAt: updatedAt(),
}, (t) => [index('motd_days_session_idx').on(t.sessionId)]);

export const motdVariants = pgTable('motd_variants', {
  date: date('date').notNull().references(() => motdDays.date, { onDelete: 'cascade' }),
  lengthMin: integer('length_min').notNull(),
  mediaId: uuid('media_id').notNull(),
}, (t) => [primaryKey({ columns: [t.date, t.lengthMin] }), check('motd_variants_length_chk', sql`${t.lengthMin} IN (10, 30, 45)`)]);

export const dailyMessages = pgTable('daily_messages', {
  date: date('date').primaryKey(),
  type: messageType('type').notNull(),
  title: varchar('title', { length: 120 }).notNull(),
  text: text('text'),
  mediaId: uuid('media_id'),
  imageMediaId: uuid('image_media_id'),
  durationSec: integer('duration_sec'),
  themeTag: varchar('theme_tag', { length: 40 }),
  /** Timed lines: `[{ t (sec), text, section? }]`. */
  transcript: jsonb('transcript').notNull().default(sql`'[]'::jsonb`),
  videoMediaId: uuid('video_media_id'),
  access: access('access').notNull().default('premium'),
  status: contentStatus('status').notNull().default('draft'),
  /** Scheduled messages go live at this moment (or at 00:00 UTC of their day when empty). */
  publishAt: ts('publish_at'),
  /** Local time (HH:mm) of the push for this message; empty = each person's reminder time. */
  pushTime: char('push_time', { length: 5 }),
  version: integer('version').notNull().default(1),
  updatedAt: updatedAt(),
}, (t) => [
  index('daily_messages_status_date_idx').on(t.status, t.date.desc()),
  index('daily_messages_theme_date_idx').on(t.themeTag, t.date.desc()),
  index('daily_messages_title_trgm').using('gin', sql`${t.title} gin_trgm_ops`),
]);

export const soundBlocks = pgTable('sound_blocks', {
  id: uuid('id').primaryKey(),
  kind: blockKind('kind').notNull(),
  name: varchar('name', { length: 80 }).notNull(),
  mediaId: uuid('media_id').notNull(),
  durationSec: integer('duration_sec').notNull(),
  loopable: boolean('loopable').notNull().default(false),
  loudnessLufs: numeric('loudness_lufs', { precision: 5, scale: 2 }),
  /** For `kind = 'bell'`: where the Silence Room offers it. */
  bellRole: varchar('bell_role', { length: 10 }),
  access: access('access').notNull().default('premium'),
  order: integer('order').notNull().default(0),
  visible: boolean('visible').notNull().default(true),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
}, (t) => [index('sound_blocks_kind_idx').on(t.kind, t.visible, t.order)]);

// ───────────── User activity ─────────────
export const meditations = pgTable('meditations', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
  recipeId: uuid('recipe_id'),
  kind: meditationKind('kind').notNull(),
  lengthVariant: integer('length_variant'),
  startedAt: ts('started_at').notNull(),
  endedAt: ts('ended_at').notNull(),
  durationSec: integer('duration_sec').notNull(),
  counted: boolean('counted').notNull().default(false),
  completed: boolean('completed').notNull().default(false),
  offline: boolean('offline').notNull().default(false),
  localDate: date('local_date').notNull(),
  country: char('country', { length: 2 }),
  /** Optional, from Apple Health / Health Connect on the phone (Stitch payoff). */
  hrDeltaBpm: smallint('hr_delta_bpm'),
  hrAvgBpm: smallint('hr_avg_bpm'),
  createdAt: createdAt(),
}, (t) => [
  index('meditations_user_started_idx').on(t.userId, t.startedAt.desc()),
  index('meditations_session_started_idx').on(t.sessionId, t.startedAt),
  index('meditations_started_idx').on(t.startedAt),
]);

export const recipes = pgTable('recipes', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 60 }).notNull(),
  lengthMin: integer('length_min').notNull(),
  openingId: uuid('opening_id'),
  closingId: uuid('closing_id'),
  soundId: uuid('sound_id'),
  soundLevel: integer('sound_level').notNull().default(50),
  texture: varchar('texture', { length: 10 }).notNull().default('simple'),
  bells: jsonb('bells').notNull().default({ start: true, end: true, intervalMin: 0 }),
  blocks: jsonb('blocks').notNull().default([]),
  shareSlug: varchar('share_slug', { length: 16 }).unique(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('recipes_user_updated_idx').on(t.userId, t.updatedAt.desc())]);

// ───────────── Community ─────────────
export const dedications = pgTable('dedications', {
  id: uuid('id').primaryKey(),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  meditationId: uuid('meditation_id').notNull().unique(),
  firstName: varchar('first_name', { length: 30 }).notNull(),
  country: char('country', { length: 2 }),
  /** "London, UK" when the poster chose to show the place. */
  place: varchar('place', { length: 80 }),
  authorKind: varchar('author_kind', { length: 10 }).notNull().default('user'),
  text: varchar('text', { length: 200 }).notNull(),
  status: dedicationStatus('status').notNull().default('visible'),
  autoFlags: text('auto_flags').array().notNull().default(sql`'{}'::text[]`),
  reportCount: integer('report_count').notNull().default(0),
  holdingCount: integer('holding_count').notNull().default(0),
  moderatedBy: uuid('moderated_by'),
  moderatedAt: ts('moderated_at'),
  createdAt: createdAt(),
}, (t) => [
  index('dedications_session_status_idx').on(t.sessionId, t.status, t.createdAt.desc()),
  index('dedications_status_idx').on(t.status, t.createdAt.desc()),
  index('dedications_user_idx').on(t.userId, t.createdAt.desc()),
]);

export const dedicationHolds = pgTable('dedication_holds', {
  dedicationId: uuid('dedication_id').notNull().references(() => dedications.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.dedicationId, t.userId] })]);

export const sessionKudos = pgTable('session_kudos', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  localDate: date('local_date').notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.sessionId, t.localDate] }), index('session_kudos_session_date_idx').on(t.sessionId, t.localDate)]);

export const groupIntentions = pgTable('group_intentions', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  startsAt: ts('starts_at').notNull(),
  intention: varchar('intention', { length: 60 }).notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.startsAt] }), index('group_intentions_starts_idx').on(t.startsAt)]);

export const savedMessages = pgTable('saved_messages', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  date: date('date').notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.date] })]);

/** A member's favourite meditations (their "Favourites" list in You). One row per person and meditation. */
export const favoriteSessions = pgTable('favorite_sessions', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.sessionId] }), index('favorite_sessions_user_idx').on(t.userId, t.createdAt)]);

export const reports = pgTable('reports', {
  id: uuid('id').primaryKey(),
  dedicationId: uuid('dedication_id').notNull().references(() => dedications.id, { onDelete: 'cascade' }),
  reporterId: uuid('reporter_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  reason: varchar('reason', { length: 40 }).notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('reports_unique').on(t.dedicationId, t.reporterId)]);

export const userBlocks = pgTable('user_blocks', {
  blockerId: uuid('blocker_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  blockedId: uuid('blocked_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.blockerId, t.blockedId] })]);

// ───────────── Config, offers, revenue ─────────────
export const appConfig = pgTable('app_config', {
  key: varchar('key', { length: 40 }).primaryKey(),
  value: jsonb('value').notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: updatedAt(),
  updatedBy: uuid('updated_by'),
});

export const offers = pgTable('offers', {
  id: varchar('id', { length: 40 }).primaryKey(),
  cap: integer('cap').notNull(),
  taken: integer('taken').notNull().default(0),
  open: boolean('open').notNull().default(true),
  productId: varchar('product_id', { length: 80 }).notNull(),
  openedAt: ts('opened_at').notNull().defaultNow(),
  closedAt: ts('closed_at'),
});

export const subscriptionEvents = pgTable('subscription_events', {
  id: varchar('id', { length: 80 }).primaryKey(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  type: varchar('type', { length: 40 }).notNull(),
  productId: varchar('product_id', { length: 80 }),
  periodType: varchar('period_type', { length: 20 }),
  priceUsd: numeric('price_usd', { precision: 10, scale: 2 }),
  currency: char('currency', { length: 3 }),
  store: varchar('store', { length: 20 }),
  eventAt: ts('event_at').notNull(),
  receivedAt: ts('received_at').notNull().defaultNow(),
  /** Set once the processor has applied the event: a retried job must not count it twice (founding counter). */
  processedAt: ts('processed_at'),
  raw: jsonb('raw').notNull(),
}, (t) => [
  index('sub_events_at_idx').on(t.eventAt.desc()),
  index('sub_events_user_idx').on(t.userId, t.eventAt.desc()),
  index('sub_events_type_idx').on(t.type, t.eventAt.desc()),
]);

// ───────────── Notifications ─────────────
export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey(),
  title: varchar('title', { length: 50 }).notNull(),
  body: varchar('body', { length: 150 }).notNull(),
  audience: audience('audience').notNull().default('all'),
  countries: text('countries').array().notNull().default(sql`'{}'::text[]`),
  deepLink: varchar('deep_link', { length: 200 }),
  sendMode: sendMode('send_mode').notNull().default('now'),
  sendAt: ts('send_at'),
  status: notificationStatus('status').notNull().default('draft'),
  targeted: integer('targeted').notNull().default(0),
  delivered: integer('delivered').notNull().default(0),
  opened: integer('opened').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
  version: integer('version').notNull().default(1),
}, (t) => [index('notifications_status_send_idx').on(t.status, t.sendAt)]);

export const autoNotifications = pgTable('auto_notifications', {
  key: varchar('key', { length: 40 }).primaryKey(),
  enabled: boolean('enabled').notNull().default(true),
  title: varchar('title', { length: 50 }).notNull(),
  body: varchar('body', { length: 150 }).notNull(),
  delivered: integer('delivered').notNull().default(0),
  opened: integer('opened').notNull().default(0),
  updatedAt: updatedAt(),
});

export const pushLog = pgTable('push_log', {
  userId: uuid('user_id').notNull(),
  key: varchar('key', { length: 60 }).notNull(),
  localDate: date('local_date').notNull(),
  sentAt: ts('sent_at').notNull().defaultNow(),
  openedAt: ts('opened_at'),
}, (t) => [primaryKey({ columns: [t.userId, t.key, t.localDate] }), index('push_log_sent_idx').on(t.sentAt)]);

export const inboxItems = pgTable('inbox_items', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  type: varchar('type', { length: 30 }).notNull(),
  title: varchar('title', { length: 80 }).notNull(),
  body: varchar('body', { length: 200 }).notNull(),
  deepLink: varchar('deep_link', { length: 200 }),
  audience: audience('audience').notNull().default('all'),
  readAt: ts('read_at'),
  createdAt: createdAt(),
}, (t) => [index('inbox_user_idx').on(t.userId, t.createdAt.desc()), index('inbox_audience_idx').on(t.audience, t.createdAt.desc())]);

// ───────────── Admin ─────────────
export const adminUsers = pgTable('admin_users', {
  id: uuid('id').primaryKey(),
  email: citext('email').notNull().unique(),
  name: varchar('name', { length: 80 }).notNull(),
  role: adminRole('role').notNull(),
  status: adminStatus('status').notNull().default('invited'),
  passwordHash: text('password_hash'),
  totpSecret: text('totp_secret'),
  mfaEnabled: boolean('mfa_enabled').notNull().default(false),
  recoveryCodes: text('recovery_codes').array().notNull().default(sql`'{}'::text[]`),
  failedLogins: integer('failed_logins').notNull().default(0),
  lockedUntil: ts('locked_until'),
  lastSignInAt: ts('last_sign_in_at'),
  invitedBy: uuid('invited_by'),
  createdAt: createdAt(),
});

export const adminSessions = pgTable('admin_sessions', {
  id: uuid('id').primaryKey(),
  adminId: uuid('admin_id').notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
  userAgent: text('user_agent'),
  ip: inet('ip'),
  lastUsedAt: ts('last_used_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  revokedAt: ts('revoked_at'),
}, (t) => [index('admin_sessions_admin_idx').on(t.adminId)]);

export const auditLog = pgTable('audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  actorId: uuid('actor_id'),
  actorRole: varchar('actor_role', { length: 20 }),
  action: varchar('action', { length: 60 }).notNull(),
  targetType: varchar('target_type', { length: 40 }).notNull(),
  targetId: varchar('target_id', { length: 80 }),
  before: jsonb('before'),
  after: jsonb('after'),
  ip: inet('ip'),
  requestId: varchar('request_id', { length: 40 }),
  at: ts('at').notNull().defaultNow(),
}, (t) => [
  index('audit_target_idx').on(t.targetType, t.targetId, t.at.desc()),
  index('audit_actor_idx').on(t.actorId, t.at.desc()),
  index('audit_at_idx').on(t.at.desc()),
]);

export const jobs = pgTable('jobs', {
  id: uuid('id').primaryKey(),
  type: jobType('type').notNull(),
  status: jobStatus('status').notNull().default('queued'),
  progress: integer('progress').notNull().default(0),
  payload: jsonb('payload').notNull(),
  result: jsonb('result'),
  error: text('error'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('jobs_type_status_idx').on(t.type, t.status)]);

export const outboxEvents = pgTable('outbox_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  topic: varchar('topic', { length: 60 }).notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: createdAt(),
  publishedAt: ts('published_at'),
}, (t) => [index('outbox_unpublished_idx').on(t.publishedAt, t.id)]);

// ───────────── Analytics ─────────────
export const dailyAggregates = pgTable('daily_aggregates', {
  date: date('date').primaryKey(),
  meditations: integer('meditations').notNull().default(0),
  minutes: integer('minutes').notNull().default(0),
  groupMeditations: integer('group_meditations').notNull().default(0),
  activeUsers: integer('active_users').notNull().default(0),
  newUsers: integer('new_users').notNull().default(0),
  newTrials: integer('new_trials').notNull().default(0),
  newPaid: integer('new_paid').notNull().default(0),
  cancellations: integer('cancellations').notNull().default(0),
  revenueUsd: numeric('revenue_usd', { precision: 12, scale: 2 }).notNull().default('0'),
  peakLive: integer('peak_live').notNull().default(0),
  countries: jsonb('countries').notNull().default({}),
  byTheme: jsonb('by_theme').notNull().default({}),
  funnel: jsonb('funnel').notNull().default({}),
  updatedAt: updatedAt(),
});

export const analyticsEvents = pgTable('analytics_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id'),
  installId: varchar('install_id', { length: 64 }),
  name: varchar('name', { length: 40 }).notNull(),
  props: jsonb('props').notNull().default({}),
  platform: platform('platform'),
  appVersion: varchar('app_version', { length: 20 }),
  at: ts('at').notNull(),
}, (t) => [index('analytics_name_at_idx').on(t.name, t.at), index('analytics_at_idx').on(t.at)]);


// ───────────── P11 coming soon: gratitude feed, breathwork, milestones

/** One post in the gratitude feed (app screen 70). Same rules as dedications: members post, moderated, first name + country only. */
export const gratitudePosts = pgTable('gratitude_posts', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: gratitudeKind('kind').notNull().default('gratitude'),
  firstName: varchar('first_name', { length: 30 }).notNull(),
  country: char('country', { length: 2 }),
  text: varchar('text', { length: 200 }).notNull(),
  status: dedicationStatus('status').notNull().default('visible'),
  autoFlags: text('auto_flags').array().notNull().default(sql`'{}'::text[]`),
  reportCount: integer('report_count').notNull().default(0),
  moderatedBy: uuid('moderated_by'),
  moderatedAt: ts('moderated_at'),
  createdAt: createdAt(),
}, (t) => [
  index('gratitude_kind_status_idx').on(t.kind, t.status, t.createdAt.desc()),
  index('gratitude_status_idx').on(t.status, t.createdAt.desc()),
  index('gratitude_user_idx').on(t.userId, t.createdAt.desc()),
]);

export const gratitudeReports = pgTable('gratitude_reports', {
  postId: uuid('post_id').notNull().references(() => gratitudePosts.id, { onDelete: 'cascade' }),
  reporterId: uuid('reporter_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  reason: varchar('reason', { length: 20 }).notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.postId, t.reporterId] })]);

/** Breathing templates the team curates (app screen 71 "Start from a template"): seconds per beat. */
export const breathPatterns = pgTable('breath_patterns', {
  id: uuid('id').primaryKey(),
  name: varchar('name', { length: 40 }).notNull(),
  subtitle: varchar('subtitle', { length: 80 }).notNull().default(''),
  inhaleSec: integer('inhale_sec').notNull(),
  hold1Sec: integer('hold1_sec').notNull().default(0),
  exhaleSec: integer('exhale_sec').notNull(),
  hold2Sec: integer('hold2_sec').notNull().default(0),
  rounds: integer('rounds').notNull().default(10),
  sort: integer('sort').notNull().default(0),
  status: contentStatus('status').notNull().default('draft'),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Patterns a person made in the pattern designer (app screen 72). */
export const userBreathPatterns = pgTable('user_breath_patterns', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 40 }).notNull(),
  inhaleSec: integer('inhale_sec').notNull(),
  hold1Sec: integer('hold1_sec').notNull().default(0),
  exhaleSec: integer('exhale_sec').notNull(),
  hold2Sec: integer('hold2_sec').notNull().default(0),
  rounds: integer('rounds').notNull().default(10),
  createdAt: createdAt(),
}, (t) => [index('user_breath_patterns_user_idx').on(t.userId, t.createdAt.desc())]);

/** When a person first reached each milestone (app screen 73). Written when first seen reached. */
export const userMilestones = pgTable('user_milestones', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  key: varchar('key', { length: 40 }).notNull(),
  reachedAt: ts('reached_at').notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.key] })]);

// ───────────── Beta testers ─────────────
/** A generated or imported group of test accounts ("Beta Round 1"). `grantExpiresAt` is fixed when the batch is created so retries never move it. */
export const betaBatches = pgTable('beta_batches', {
  id: uuid('id').primaryKey(),
  name: varchar('name', { length: 80 }).notNull(),
  prefix: varchar('prefix', { length: 16 }).notNull(),
  emailDomain: varchar('email_domain', { length: 120 }).notNull(),
  total: integer('total').notNull(),
  premiumCount: integer('premium_count').notNull().default(0),
  grantExpiresAt: ts('grant_expires_at'),
  seedPreset: varchar('seed_preset', { length: 20 }).notNull().default('blank'),
  source: varchar('source', { length: 10 }).notNull().default('generate'),
  status: varchar('status', { length: 12 }).notNull().default('creating'),
  jobId: uuid('job_id'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
}, (t) => [index('beta_batches_created_idx').on(t.createdAt.desc())]);

/** One row per planned account: the stable operation reference that makes generation idempotent, and the intended grant. */
export const betaOps = pgTable('beta_ops', {
  opRef: varchar('op_ref', { length: 120 }).primaryKey(),
  batchId: uuid('batch_id').notNull().references(() => betaBatches.id, { onDelete: 'cascade' }),
  login: varchar('login', { length: 40 }).notNull(),
  email: citext('email').notNull(),
  userId: uuid('user_id'),
  intendedPremium: boolean('intended_premium').notNull().default(false),
  /** Fixed when the plan is made (the batch's shared expiry, or the CSV row's own), so a retry never moves it. */
  grantExpiresAt: ts('grant_expires_at'),
  /** pending → created → ready, or failed with the step that broke. */
  state: varchar('state', { length: 10 }).notNull().default('pending'),
  error: varchar('error', { length: 300 }),
  /** True while the password is still the generated one; cleared on any reset or change, so the credentials export never lists a stale pair. */
  initialPasswordActive: boolean('initial_password_active').notNull().default(true),
  displayName: varchar('display_name', { length: 30 }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('beta_ops_login_idx').on(t.login), index('beta_ops_batch_idx').on(t.batchId, t.state), index('beta_ops_user_idx').on(t.userId)]);

/** Beta premium, kept apart from `entitlements` so removing it can never touch a paid or support-gift subscription. */
export const betaGrants = pgTable('beta_grants', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: ts('expires_at').notNull(),
  grantedBy: uuid('granted_by'),
  revokedAt: ts('revoked_at'),
  expiryNotifiedAt: ts('expiry_notified_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('beta_grants_expiry_idx').on(t.expiresAt)]);

// ───────────── In-app feedback ─────────────
/** A tester's problem report or feature suggestion. Shown as BR-0001 (problems) or FR-0001 (features) from `code`. */
export const bugReports = pgTable('bug_reports', {
  id: uuid('id').primaryKey(),
  code: bigserial('code', { mode: 'number' }).notNull().unique(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: bugType('type').notNull(),
  severity: bugSeverity('severity'),
  title: varchar('title', { length: 120 }),
  description: text('description').notNull(),
  screen: varchar('screen', { length: 120 }),
  /** The app flavor that sent it (prod | staging | dev), from X-App-Flavor. */
  flavor: varchar('flavor', { length: 10 }).notNull(),
  /** Device and app details the app attaches (version, device, OS, network, logs…). */
  context: jsonb('context').notNull().default({}),
  status: bugStatus('status').notNull().default('new'),
  duplicateOf: uuid('duplicate_of').references((): AnyPgColumn => bugReports.id, { onDelete: 'set null' }),
  adminNote: text('admin_note'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  resolvedAt: ts('resolved_at'),
}, (t) => [index('bug_reports_status_idx').on(t.status, t.createdAt), index('bug_reports_user_idx').on(t.userId, t.createdAt)]);

export const bugReportImages = pgTable('bug_report_images', {
  id: uuid('id').primaryKey(),
  reportId: uuid('report_id').notNull().references(() => bugReports.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  position: smallint('position').notNull(),
  /** True for the screenshot the app took itself. */
  auto: boolean('auto').notNull().default(false),
}, (t) => [index('bug_report_images_report_idx').on(t.reportId, t.position)]);

/**
 * One automated fix attempt for a report (operator only, never shown to client admins). `prs` holds one entry per repo
 * the fix touched: {repo, number, url, headSha, ci, additions, deletions, files, merged, mergedAt, deployed, revertUrl}.
 */
export const bugFixRuns = pgTable('bug_fix_runs', {
  id: uuid('id').primaryKey(),
  reportId: uuid('report_id').notNull().references(() => bugReports.id, { onDelete: 'cascade' }),
  trigger: varchar('trigger', { length: 10 }).notNull(), // auto | admin
  state: fixState('state').notNull().default('queued'),
  hint: text('hint'),
  approvedBy: uuid('approved_by'),
  runUrl: text('run_url'),
  prs: jsonb('prs').notNull().default([]),
  summary: text('summary'),
  /** Why it needs approval, or why it failed. */
  reason: text('reason'),
  /** Safety-gate result: { ok, reasons[] }. */
  gate: jsonb('gate'),
  releaseTarget: jsonb('release_target').notNull().default([]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  finishedAt: ts('finished_at'),
}, (t) => [index('bug_fix_runs_report_idx').on(t.reportId, t.createdAt), index('bug_fix_runs_state_idx').on(t.state)]);

/** Deletion progress per account; survives the user row so a failed cleanup can resume from its step. */
export const betaDeletions = pgTable('beta_deletions', {
  userId: uuid('user_id').primaryKey(),
  batchId: uuid('batch_id'),
  jobId: uuid('job_id'),
  step: varchar('step', { length: 12 }).notNull().default('blocked'),
  error: varchar('error', { length: 300 }),
  attempts: integer('attempts').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Tombstone: a late webhook for this id must not recreate the user, and the login is never handed out again. */
export const deletedIdentities = pgTable('deleted_identities', {
  userId: uuid('user_id').primaryKey(),
  login: varchar('login', { length: 40 }),
  deletedAt: ts('deleted_at').notNull().defaultNow(),
}, (t) => [index('deleted_identities_login_idx').on(t.login)]);

/** Rows created by a sample-data preset, so "Reset sample data" removes only these. */
export const seedFixtures = pgTable('seed_fixtures', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 20 }).notNull(),
  refId: varchar('ref_id', { length: 80 }).notNull(),
  createdAt: createdAt(),
}, (t) => [index('seed_fixtures_user_idx').on(t.userId)]);
