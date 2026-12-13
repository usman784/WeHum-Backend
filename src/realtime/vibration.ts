export interface VibrationInput {
  meditations24h: number;        // counted meditations in the last 24 hours (rolling, no midnight reset)
  avg24h28d: number;             // average per 24 hours over the 28 days before that window
  groupJoinedLatest: number;     // people in the most recent group meditation (today's, or yesterday's if today's has not started)
  avgGroupJoined28d: number;
  previous: number | null;       // last smoothed value (null on the first run)
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const EMA_ALPHA = 0.3;
/** With little group history, the bonus compares against at least this many people, so one person cannot max it out. */
export const GROUP_FLOOR = 10;

/**
 * World Vibration 0–100 (spec §7.5): `70·r / (r + 0.4)` with r = last 24 h ÷ usual 24 h (a usual day = 50, rises ever more
 * slowly, never hits the cap), plus a group bonus `30·g / (g + max(avg, GROUP_FLOOR))` (usual attendance = +15), smoothed
 * with an EMA (α = 0.3). With no history, any activity counts as usual (r = 1).
 */
export function vibration(i: VibrationInput): number {
  const r = i.avg24h28d > 0 ? i.meditations24h / i.avg24h28d : i.meditations24h > 0 ? 1 : 0;
  const activity = (70 * r) / (r + 0.4);
  const g = Math.max(0, i.groupJoinedLatest);
  const bonus = (30 * g) / (g + Math.max(GROUP_FLOOR, i.avgGroupJoined28d));
  const raw = clamp(activity + bonus, 0, 100);
  const smoothed = i.previous === null ? raw : EMA_ALPHA * raw + (1 - EMA_ALPHA) * i.previous;
  return Math.round(clamp(smoothed, 0, 100) * 10) / 10;
}
