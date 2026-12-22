import type { LadderStep, LoweringSettings } from '../api';

/** The smooth slide moves in steps of this many percent, 1 % when it is under 10 % (backend lowering.util.ts). */
export const SMOOTH_STEP = 5;

/** Ladder steps in the order they are reached: by days (far first), then the hours of the arrival day. */
export function sortLadder(steps: readonly LadderStep[]): LadderStep[] {
  const key = (s: LadderStep) => (s.kind === 'days' ? -s.days * 100 : s.hour);
  return [...steps].sort((a, b) => key(a) - key(b));
}

/** Every number filled in with a whole number (the server checks the ranges and says what is wrong). */
export function loweringFilled(s: LoweringSettings): boolean {
  const nums: number[] = [
    ...s.lead.ladder.flatMap((x) => (x.kind === 'days' ? [x.days, x.pct] : [x.hour, x.pct])),
    s.lead.smooth.startDays,
    s.lead.smooth.maxPct,
    ...s.occupancy.pacing.windows.flatMap((w) => [w.fromDay, w.toDay, w.targetPct]),
    s.occupancy.pacing.stepPoints,
    s.occupancy.pacing.stepPct,
    s.occupancy.pacing.maxDownPct,
    s.occupancy.pacing.maxUpPct,
    s.occupancy.month.daysBefore,
    ...s.occupancy.month.tiers.flatMap((t) => [t.unsoldPct, t.pct]),
    s.gap.maxNights,
    s.gap.pct,
    s.limits.maxDiscountPct,
    s.limits.maxRaisePct,
    s.limits.checkInHour,
    s.limits.horizonDays,
  ];
  return nums.every((n) => Number.isInteger(n));
}

/** Equal for the same settings, whatever order the ladder was typed in. */
export function loweringKey(enabled: boolean, s: LoweringSettings): string {
  return JSON.stringify([enabled, { ...s, lead: { ...s.lead, ladder: sortLadder(s.lead.ladder) } }]);
}

export type TimelineMoment =
  | { kind: 'days'; days: number; stepPct: number; totalPct: number; capped: boolean }
  | { kind: 'hour'; hour: number; stepPct: number; totalPct: number; capped: boolean }
  | { kind: 'smooth'; days: number; hour: number; totalPct: number; capped: boolean };

/**
 * «Как снижается цена свободной ночи» for the example on the page: each moment the discount grows, with the total
 * after it (the largest discount kept). Occupancy and gaps are told apart.
 */
export function leadTimeline(s: LoweringSettings): TimelineMoment[] {
  const cap = s.limits.maxDiscountPct;
  if (s.lead.mode === 'ladder') {
    let sum = 0;
    return sortLadder(s.lead.ladder).map((st) => {
      sum += st.pct;
      const totalPct = Math.min(sum, cap);
      return st.kind === 'days'
        ? { kind: 'days', days: st.days, stepPct: st.pct, totalPct, capped: sum > cap }
        : { kind: 'hour', hour: st.hour, stepPct: st.pct, totalPct, capped: sum > cap };
    });
  }
  if (s.lead.mode === 'smooth') {
    const { startDays, maxPct } = s.lead.smooth;
    const checkIn = s.limits.checkInHour;
    const span = startDays * 24;
    // As on the server: steps of SMOOTH_STEP %.
    const at = (days: number, hour: number) => {
      const left = days * 24 + checkIn - hour;
      const step = maxPct >= 2 * SMOOTH_STEP ? SMOOTH_STEP : 1;
      return left >= span ? 0 : left <= 0 ? maxPct : Math.min(maxPct, Math.floor((maxPct * (span - left)) / span / step) * step);
    };
    const days = [...new Set([startDays, Math.round(startDays / 2), 7, 3, 1].filter((d) => d >= 1 && d <= startDays))].sort((a, b) => b - a);
    const out: TimelineMoment[] = days.map((d) => ({ kind: 'smooth', days: d, hour: checkIn, totalPct: Math.min(at(d, checkIn), cap), capped: at(d, checkIn) > cap }));
    out.push({ kind: 'smooth', days: 0, hour: checkIn, totalPct: Math.min(maxPct, cap), capped: maxPct > cap });
    return out;
  }
  return [];
}

/** Example price after a discount: whole units, as the channels get them. */
export const examplePrice = (base: number, pct: number) => Math.round((base * (100 - pct)) / 100);

export function signed(pct: number): string {
  return pct > 0 ? `+${pct} %` : pct < 0 ? `−${Math.abs(pct)} %` : '0 %';
}

/** yyyy-MM-dd + n days. */
export function addDaysYmd(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
