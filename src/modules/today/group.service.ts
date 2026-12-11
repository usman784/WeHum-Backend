import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { K, REDIS } from '../../infra/redis';
import { ConfigService, type GlobalSitConfig, type GroupConfig } from '../config/config.service';
import { MotdService, addDaysIso } from '../motd/motd.service';

export type GroupState = 'scheduled' | 'lobby' | 'live' | 'ended';
const LOBBY_FRESH_MS = 90_000;
const HOUR_MS = 3_600_000;

/**
 * A slot id is the date (`2026-10-12`, the daily group sit), the date and UTC hour (`2026-10-12T08`, a group sit through the day)
 * or `G` and a date (`G2026-10-18`, the weekly Global meditation: its time and length are in the settings).
 */
export const SLOT = /^(G\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]))?)$/;
export const isGlobalSlot = (slot: string) => slot.startsWith('G');
export const globalSlot = (date: string) => `G${date}`;
export const slotDate = (slot: string) => (isGlobalSlot(slot) ? slot.slice(1, 11) : slot.slice(0, 10));
export const slotHour = (slot: string) => (!isGlobalSlot(slot) && slot.length > 10 ? Number(slot.slice(11, 13)) : null);
export const DEFAULT_GLOBAL: GlobalSitConfig = { enabled: true, weekday: 0, startUtc: '16:00', lengthMin: 30, lobbyOpenMin: 30, reminderMin: 60, title: 'Global meditation' };
const globalCfg = (cfg: GroupConfig): GlobalSitConfig => ({ ...DEFAULT_GLOBAL, ...(cfg.global ?? {}) });
/** Is this UTC hour one of the group sits through the day? */
const sitHour = (h: number, hourly: NonNullable<GroupConfig['hourly']>) => h >= hourly.fromHourUtc && h <= hourly.toHourUtc && (h - hourly.fromHourUtc) % (hourly.stepHours ?? 1) === 0;
export const hourSlot = (ms: number) => new Date(ms).toISOString().slice(0, 13);

/** Group meditation timing (spec §8.1). Everything is a UTC instant; the app shows local times. */
@Injectable()
export class GroupService {
  constructor(@Inject(REDIS) private readonly redis: Redis, private readonly config: ConfigService, private readonly motd: MotdService) {}

  /** The daily group sit of a date (one configured start time, or the MOTD day's override). */
  async forDate(date: string, now = Date.now()) { return this.forSlot(date, now); }

  /** One sit by slot id. Hourly slots start on the hour and use the MOTD of that date at the configured length. */
  async forSlot(slot: string, now = Date.now()) {
    const cfg = await this.config.value<GroupConfig>('group');
    const date = slotDate(slot), hour = slotHour(slot);
    const day = await this.motd.forDate(date).catch(() => null);
    const glob = globalCfg(cfg), isGlobal = isGlobalSlot(slot);
    let startsAt: number, lengthMin: number, lobbyOpenMin = cfg.lobbyOpenMin, reminderMin = cfg.reminderMin;
    if (isGlobal) {
      lengthMin = glob.lengthMin; lobbyOpenMin = glob.lobbyOpenMin; reminderMin = glob.reminderMin;
      startsAt = Date.parse(`${date}T${glob.startUtc}:00Z`);
    } else if (hour === null) {
      const startUtc = day?.group.startUtc ?? cfg.startUtc;
      lengthMin = day?.group.lengthMin ?? cfg.lengthMin;
      startsAt = Date.parse(`${date}T${startUtc}:00Z`);
    } else {
      lengthMin = cfg.hourly?.lengthMin ?? 10;
      startsAt = Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00Z`);
    }
    const endsAt = startsAt + lengthMin * 60_000, lobbyOpensAt = startsAt - lobbyOpenMin * 60_000;
    const state: GroupState = now < lobbyOpensAt ? 'scheduled' : now < startsAt ? 'lobby' : now < endsAt ? 'live' : 'ended';
    // people who are in the lobby right now (each lobby client refreshes its score; stale entries do not count)
    const waiting = await this.redis.zcount(K.lobby(slot), now - LOBBY_FRESH_MS, '+inf').catch(() => 0);
    return {
      date: slot, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString(), lobbyOpensAt: new Date(lobbyOpensAt).toISOString(),
      lengthMin, reminderMin, state, waiting, sessionId: day?.sessionId ?? null, title: isGlobal ? glob.title : (day?.title ?? null),
      kind: (isGlobal ? 'global' : 'group') as 'global' | 'group',
    };
  }

  /** Slot ids the lobby and the start scheduler have to watch right now. */
  async slots(now = Date.now()): Promise<string[]> {
    const today = new Date(now).toISOString().slice(0, 10);
    const cfg = await this.config.value<GroupConfig>('group');
    const out = [today, addDaysIso(today, 1)];
    if (cfg.cadence === 'hourly' && cfg.hourly) {
      for (let i = 0; i <= 2; i++) {
        const t = Math.floor(now / HOUR_MS) * HOUR_MS + i * HOUR_MS;
        if (sitHour(new Date(t).getUTCHours(), cfg.hourly)) out.push(hourSlot(t));
      }
    }
    const ng = await this.nextGlobal(now);
    if (ng) out.push(ng.date);
    return out;
  }

  /** The next sit that is not over: today's (or tomorrow's) daily sit, or the next hour inside the hourly window. */
  async next(now = Date.now()) {
    const cfg = await this.config.value<GroupConfig>('group');
    const today = new Date(now).toISOString().slice(0, 10);
    if (cfg.cadence === 'hourly' && cfg.hourly) {
      // look at most 48 hours ahead: the current hour (if still live) or the next one inside the window
      for (let i = -1; i < 48; i++) {
        const t = Math.floor(now / HOUR_MS) * HOUR_MS + i * HOUR_MS;
        if (!sitHour(new Date(t).getUTCHours(), cfg.hourly)) continue;
        const g = await this.forSlot(hourSlot(t), now);
        if (g.state !== 'ended') return g;
      }
    }
    const t = await this.forDate(today, now);
    return t.state === 'ended' ? this.forDate(addDaysIso(today, 1), now) : t;
  }

  /** Together's "Today's schedule": every group sit not over yet that starts on the person's local date, earliest first. */
  async remainingToday(timeZone: string, now = Date.now()) {
    const cfg = await this.config.value<GroupConfig>('group');
    const localDate = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(ms);
    const today = localDate(now), utcToday = new Date(now).toISOString().slice(0, 10);
    const slots = cfg.cadence === 'hourly' && cfg.hourly
      // the hour before (may still be live) through the next 25 hours cover any local day (zones run from UTC-12 to UTC+14)
      ? Array.from({ length: 27 }, (_, i) => Math.floor(now / HOUR_MS) * HOUR_MS + (i - 1) * HOUR_MS).filter((t) => sitHour(new Date(t).getUTCHours(), cfg.hourly!)).map(hourSlot)
      : [-1, 0, 1].map((d) => addDaysIso(utcToday, d));
    const out = [];
    for (const s of slots) {
      const g = await this.forSlot(s, now);
      if (g.state !== 'ended' && localDate(Date.parse(g.startsAt)) === today) out.push(g);
    }
    return out;
  }

  /** What Today shows as "the group": the next sit through the day when the settings say so, else the daily sit of that date. */
  async forToday(date: string, now = Date.now()) {
    const cfg = await this.config.value<GroupConfig>('group');
    return cfg.cadence === 'hourly' && cfg.hourly ? this.next(now) : this.forDate(date, now);
  }

  /**
   * The next Global meditation that is not over (the one that is live right now counts), or null when it is switched off. The date
   * is found with date arithmetic only, so at most two sits are looked up however often the scheduler asks.
   */
  async nextGlobal(now = Date.now()) {
    const glob = globalCfg(await this.config.value<GroupConfig>('group'));
    if (!glob.enabled) return null;
    const today = new Date(now).toISOString().slice(0, 10);
    const yesterday = addDaysIso(today, -1);
    let d = yesterday;
    while (new Date(`${d}T00:00:00Z`).getUTCDay() !== glob.weekday) d = addDaysIso(d, 1);
    const g = await this.forSlot(globalSlot(d), now);
    return g.state !== 'ended' ? g : this.forSlot(globalSlot(addDaysIso(d, 7)), now);
  }

  /** Cadence, intentions and the "today's focus" card for the lobby and the countdown screen. */
  async details() {
    const cfg = await this.config.value<GroupConfig>('group');
    return { cadence: cfg.cadence ?? 'daily', intentions: cfg.intentions ?? [], focus: cfg.focus?.title ? cfg.focus : null, doorsOpenSec: cfg.doorsOpenSec ?? 60 };
  }
}
