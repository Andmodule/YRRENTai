/**
 * «Цены → Снижение цены» (pure): how the standard price of a free night moves, the way dynamic-pricing tools do it
 * (PriceLabs «last-minute», «occupancy-based adjustments», «orphan days»; Beyond, Wheelhouse alike):
 *
 * - close to the arrival: a ladder of steps (days before, then hours of the arrival day) or a smooth slide;
 * - how full the property is: against a target per window of days ahead (pacing), or the manager's month check;
 * - a short free gap between two bookings: its own discount;
 * - limits: the largest total discount, the largest raise, the minimum price, Airbnb's own deals counted in.
 *
 * Lead-time and gap discounts do not add up (the bigger one acts, like Airbnb's one promotion per night); the
 * occupancy adjustment (down or up) is added to it. No database, no channel here.
 */
import { adjustBase, autoChannelPrice } from './autoprice.util';
import { channelPriceFromBase } from './base-price.util';

export type LadderStep = { kind: 'days'; days: number; pct: number } | { kind: 'hour'; hour: number; pct: number };
export type LeadMode = 'off' | 'ladder' | 'smooth';
export type OccupancyMode = 'off' | 'pacing' | 'month';
/** Nights `fromDay`…`toDay` days ahead (0 = tonight) should be `targetPct` % sold by now. */
export type PacingWindow = { fromDay: number; toDay: number; targetPct: number };
/** «Не сдано от X % → −Y %». */
export type MonthTier = { unsoldPct: number; pct: number };

export type LoweringSettings = {
  lead: {
    mode: LeadMode;
    /** Steps add up as they are reached: 3 days −10, 1 day −5, 08:00 −5 … */
    ladder: LadderStep[];
    /** From `startDays` before the check-in hour the discount grows evenly, hour by hour, to `maxPct`. */
    smooth: { startDays: number; maxPct: number };
  };
  occupancy: {
    mode: OccupancyMode;
    /** Each `stepPoints` points behind the target: −`stepPct` %; ahead: +`stepPct` %; within the maxima. */
    pacing: { windows: PacingWindow[]; stepPoints: number; stepPct: number; maxDownPct: number; maxUpPct: number };
    /** From `daysBefore` days before a month starts (and through it): its unsold share picks a tier. */
    month: { daysBefore: number; tiers: MonthTier[] };
  };
  gap: { enabled: boolean; maxNights: number; pct: number };
  limits: {
    /** No night goes lower than this percent under its standard price — Airbnb's own deals counted in. */
    maxDiscountPct: number;
    /** No night goes higher than this percent over it (0 = never raised). */
    maxRaisePct: number;
    /** Local hour the guest arrives: the smooth slide ends there. */
    checkInHour: number;
    /** Airbnb's «последняя минута» / «раннее бронирование» take part of `maxDiscountPct` on Airbnb. */
    countAirbnbDeals: boolean;
    /** Nights looked at: tonight and this many days ahead. */
    horizonDays: number;
  };
};

export const LADDER_MAX = 8;
export const STEP_PCT_MAX = 50;
export const LADDER_DAYS_MAX = 60;
export const WINDOWS_MAX = 6;
export const TIERS_MAX = 4;
export const HORIZON_MIN = 14;
export const HORIZON_MAX = 180;
export const MAX_DISCOUNT_MAX = 70;
export const MAX_RAISE_MAX = 50;
/** The smooth slide moves in steps of this many percent (1 % when the whole slide is under 10 %). */
export const SMOOTH_STEP = 5;
export const smoothStep = (maxPct: number): number => (maxPct >= 2 * SMOOTH_STEP ? SMOOTH_STEP : 1);

/**
 * The manager's ladder (2026-12-09): not let 3 days before −10 %, the day before −5 %, on the arrival day at 08:00,
 * 13:00 and 18:00 −5 % each; the month check: 2 weeks before, over 80 % unsold −10 %, over 50 % −5 %.
 * Pacing targets and gap nights as PriceLabs suggests them by default (orphan days −20 % there; −15 % here).
 */
export const DEFAULT_LOWERING_SETTINGS: LoweringSettings = {
  lead: {
    mode: 'ladder',
    ladder: [
      { kind: 'days', days: 3, pct: 10 },
      { kind: 'days', days: 1, pct: 5 },
      { kind: 'hour', hour: 8, pct: 5 },
      { kind: 'hour', hour: 13, pct: 5 },
      { kind: 'hour', hour: 18, pct: 5 },
    ],
    smooth: { startDays: 14, maxPct: 25 },
  },
  occupancy: {
    mode: 'month',
    pacing: {
      windows: [
        { fromDay: 0, toDay: 7, targetPct: 70 },
        { fromDay: 8, toDay: 14, targetPct: 50 },
        { fromDay: 15, toDay: 30, targetPct: 35 },
        { fromDay: 31, toDay: 60, targetPct: 20 },
      ],
      stepPoints: 10,
      stepPct: 3,
      maxDownPct: 15,
      maxUpPct: 10,
    },
    month: {
      daysBefore: 14,
      tiers: [
        { unsoldPct: 80, pct: 10 },
        { unsoldPct: 50, pct: 5 },
      ],
    },
  },
  gap: { enabled: true, maxNights: 2, pct: 15 },
  limits: { maxDiscountPct: 30, maxRaisePct: 15, checkInHour: 15, countAirbnbDeals: true, horizonDays: 60 },
};

const whole = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/** Ladder steps in the order they are reached: by days (far first), then the hours of the arrival day. */
export function sortLadder(steps: readonly LadderStep[]): LadderStep[] {
  const key = (s: LadderStep) => (s.kind === 'days' ? -s.days * 100 : s.hour);
  return [...steps].sort((a, b) => key(a) - key(b));
}

/** null when the settings can be used; otherwise what is wrong, in one line (shown to the manager). */
export function loweringProblem(s: LoweringSettings): string | null {
  const { lead, occupancy, gap, limits } = s;
  if (!['off', 'ladder', 'smooth'].includes(lead?.mode)) return 'Неизвестный режим снижения к заезду';
  if (!['off', 'pacing', 'month'].includes(occupancy?.mode)) return 'Неизвестный режим заполненности';
  if (!Array.isArray(lead.ladder) || lead.ladder.length > LADDER_MAX) return `Не больше ${LADDER_MAX} ступеней`;
  if (lead.mode === 'ladder' && lead.ladder.length === 0) return 'В лесенке нужна хотя бы одна ступень';
  const seen = new Set<string>();
  for (const st of lead.ladder) {
    if (st.kind === 'days' ? !whole(st.days, 1, LADDER_DAYS_MAX) : st.kind === 'hour' ? !whole(st.hour, 0, 23) : true) {
      return `Ступень: за 1–${LADDER_DAYS_MAX} дней или час дня заезда 0–23`;
    }
    if (!whole(st.pct, 1, STEP_PCT_MAX)) return `Ступень снижает на 1–${STEP_PCT_MAX} %`;
    const k = st.kind === 'days' ? `d${st.days}` : `h${st.hour}`;
    if (seen.has(k)) return st.kind === 'days' ? `Ступень «за ${st.days} дн.» указана дважды` : `Ступень «в ${st.hour}:00» указана дважды`;
    seen.add(k);
  }
  if (!whole(lead.smooth?.startDays, 1, LADDER_DAYS_MAX)) return `Плавное снижение: начало за 1–${LADDER_DAYS_MAX} дней`;
  if (!whole(lead.smooth?.maxPct, 1, MAX_DISCOUNT_MAX)) return `Плавное снижение: до 1–${MAX_DISCOUNT_MAX} %`;

  const p = occupancy.pacing;
  if (!Array.isArray(p?.windows) || p.windows.length > WINDOWS_MAX) return `Не больше ${WINDOWS_MAX} окон`;
  if (occupancy.mode === 'pacing' && p.windows.length === 0) return 'Нужно хотя бы одно окно заполненности';
  const ws = [...p.windows].sort((a, b) => a.fromDay - b.fromDay);
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!;
    if (!whole(w.fromDay, 0, HORIZON_MAX) || !whole(w.toDay, 0, HORIZON_MAX) || w.toDay < w.fromDay) {
      return `Окно: дни от 0 до ${HORIZON_MAX}, «до» не раньше «от»`;
    }
    if (!whole(w.targetPct, 0, 100)) return 'Цель окна: 0–100 %';
    if (i > 0 && w.fromDay <= ws[i - 1]!.toDay) return `Окна ${ws[i - 1]!.fromDay}–${ws[i - 1]!.toDay} и ${w.fromDay}–${w.toDay} пересекаются`;
  }
  if (!whole(p.stepPoints, 1, 50)) return 'Шаг отставания: 1–50 пунктов';
  if (!whole(p.stepPct, 1, 20)) return 'Поправка за шаг: 1–20 %';
  if (!whole(p.maxDownPct, 0, MAX_DISCOUNT_MAX)) return `Наибольшее снижение по заполненности: 0–${MAX_DISCOUNT_MAX} %`;
  if (!whole(p.maxUpPct, 0, MAX_RAISE_MAX)) return `Наибольшее повышение по заполненности: 0–${MAX_RAISE_MAX} %`;

  const m = occupancy.month;
  if (!whole(m?.daysBefore, 1, 31)) return 'Проверка месяца: за 1–31 день до начала';
  if (!Array.isArray(m.tiers) || m.tiers.length > TIERS_MAX) return `Не больше ${TIERS_MAX} порогов`;
  if (occupancy.mode === 'month' && m.tiers.length === 0) return 'В проверке месяца нужен хотя бы один порог';
  const tiers = [...m.tiers].sort((a, b) => b.unsoldPct - a.unsoldPct);
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i]!;
    if (!whole(t.unsoldPct, 1, 100) || !whole(t.pct, 1, STEP_PCT_MAX)) return `Порог 1–100 %, снижение 1–${STEP_PCT_MAX} %`;
    if (i > 0 && t.unsoldPct === tiers[i - 1]!.unsoldPct) return `Порог «не сдано от ${t.unsoldPct} %» указан дважды`;
    if (i > 0 && t.pct > tiers[i - 1]!.pct) return 'Чем больше не сдано, тем больше снижение';
  }

  if (typeof gap?.enabled !== 'boolean') return 'Одиночные ночи: включено или нет';
  if (!whole(gap.maxNights, 1, 5)) return 'Одиночные ночи: окно 1–5 ночей';
  if (!whole(gap.pct, 1, STEP_PCT_MAX)) return `Одиночные ночи: скидка 1–${STEP_PCT_MAX} %`;

  if (!whole(limits?.maxDiscountPct, 1, MAX_DISCOUNT_MAX)) return `Общая скидка: 1–${MAX_DISCOUNT_MAX} %`;
  if (!whole(limits.maxRaisePct, 0, MAX_RAISE_MAX)) return `Поднимать: 0–${MAX_RAISE_MAX} %`;
  if (!whole(limits.checkInHour, 0, 23)) return 'Час заезда: 0–23';
  if (typeof limits.countAirbnbDeals !== 'boolean') return 'Учёт скидок Airbnb: да или нет';
  if (!whole(limits.horizonDays, HORIZON_MIN, HORIZON_MAX)) return `Сколько дней вперёд: ${HORIZON_MIN}–${HORIZON_MAX}`;
  return null;
}

/** Whole days from `from` to `to` (yyyy-MM-dd), negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function addDays(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The local day and hour «now» is in the property's zone. */
export type LocalNow = { day: string; hour: number };

/**
 * Lead-time discount (≥ 0) of a night `daysTo` days ahead at the local `hour`, and which steps made it.
 * Ladder steps add up; the smooth slide grows with the hours left, in steps of SMOOTH_STEP %, from `startDays` before the
 * check-in hour to `maxPct` at it.
 */
export function leadDiscount(
  lead: LoweringSettings['lead'],
  daysTo: number,
  hour: number,
  checkInHour: number,
): { pct: number; steps: LadderStep[] } {
  if (daysTo < 0 || lead.mode === 'off') return { pct: 0, steps: [] };
  if (lead.mode === 'smooth') {
    const span = lead.smooth.startDays * 24;
    const left = daysTo * 24 + checkInHour - hour;
    if (left >= span) return { pct: 0, steps: [] };
    if (left <= 0) return { pct: lead.smooth.maxPct, steps: [] };
    // Whole steps of SMOOTH_STEP %: a night's price moves a few times, not every hour (fewer Booking requests).
    const raw = (lead.smooth.maxPct * (span - left)) / span;
    const step = smoothStep(lead.smooth.maxPct);
    return { pct: Math.min(lead.smooth.maxPct, Math.floor(raw / step) * step), steps: [] };
  }
  const steps = sortLadder(lead.ladder).filter((s) => (s.kind === 'days' ? daysTo <= s.days : daysTo === 0 && hour >= s.hour));
  return { pct: steps.reduce((sum, s) => sum + s.pct, 0), steps };
}

/** Signed percent for a share behind (−) or ahead (+) of the target, in whole steps toward zero, within the maxima. */
export function pacingPct(soldPct: number, targetPct: number, p: LoweringSettings['occupancy']['pacing']): number {
  const diff = soldPct - targetPct;
  const steps = diff < 0 ? -Math.floor(-diff / p.stepPoints) : Math.floor(diff / p.stepPoints);
  const pct = steps * p.stepPct;
  return Math.max(-p.maxDownPct, Math.min(p.maxUpPct, pct)) || 0;
}

/** The deepest tier the unsold share reaches (compared as fractions: 8 of 10 unsold is exactly 80 %). */
export function monthTierPct(unsold: number, total: number, tiers: readonly MonthTier[]): number {
  if (!(total > 0)) return 0;
  const t = [...tiers].sort((a, b) => b.unsoldPct - a.unsoldPct).find((x) => unsold * 100 >= x.unsoldPct * total);
  return t ? -t.pct : 0;
}

/** Free runs of 1…`maxNights` nights with a booked night right before and right after (dates of those runs). */
export function gapNights(isBooked: (d: string) => boolean, from: string, to: string, maxNights: number): Set<string> {
  const out = new Set<string>();
  let d = from;
  for (let i = 0; d <= to && i < 1000; i++) {
    if (isBooked(d)) {
      d = addDays(d, 1);
      continue;
    }
    const run: string[] = [];
    let e = d;
    while (!isBooked(e) && run.length <= maxNights) {
      run.push(e);
      e = addDays(e, 1);
    }
    if (run.length <= maxNights && isBooked(addDays(d, -1)) && isBooked(e)) for (const x of run) out.add(x);
    d = addDays(d, Math.max(1, run.length));
  }
  return out;
}

/** Airbnb's own deals as typed / read in «Настройки площадок»: they come on top of the price RentAI sends. */
export type AirbnbDealsInput = {
  lastMinutePct: number | null;
  lastMinuteDays: number | null;
  earlyBirdPct: number | null;
  earlyBirdMonths: number | null;
} | null;

/** Percent Airbnb itself takes off a night `daysTo` days ahead (the bigger one when both apply). */
export function airbnbDealPct(deals: AirbnbDealsInput, daysTo: number): number {
  if (!deals) return 0;
  const last = deals.lastMinutePct && deals.lastMinuteDays != null && daysTo <= deals.lastMinuteDays ? deals.lastMinutePct : 0;
  const early = deals.earlyBirdPct && deals.earlyBirdMonths && daysTo >= deals.earlyBirdMonths * 30 ? deals.earlyBirdPct : 0;
  return Math.max(last, early);
}

export type LoweringNightInput = {
  date: string;
  booked: boolean;
  /** Standard (base) price of the night; null = none set. */
  base: number | null;
  typedBooking: boolean;
  typedAirbnb: boolean;
  /** «Скидка» on the night (positive percent, applied after us): counted inside the largest discount. */
  offBooking?: number;
  offAirbnb?: number;
};

export type LoweringReason =
  | { kind: 'ladder'; pct: number; steps: LadderStep[] }
  | { kind: 'smooth'; pct: number }
  | { kind: 'gap'; pct: number }
  | { kind: 'pacing'; pct: number; fromDay: number; toDay: number; soldPct: number; targetPct: number }
  | { kind: 'month'; pct: number; month: string; unsoldPct: number }
  | { kind: 'cap'; pct: number }
  | { kind: 'airbnb_deal'; pct: number }
  /** «Скидка» of the night on that channel: our lowering made smaller so the two stay within the limit. */
  | { kind: 'discount'; pct: number; channel: 'booking' | 'airbnb' };

export type LoweringNightStatus = 'changed' | 'minimum' | 'booked' | 'typed' | 'no_base' | 'none' | 'past';

export type LoweringNight = {
  date: string;
  daysTo: number;
  status: LoweringNightStatus;
  /** Signed percent on the standard price for Booking and for Airbnb (Airbnb's own deals kept within the limit). */
  pctBooking: number;
  pctAirbnb: number;
  reasons: LoweringReason[];
  base: number | null;
  bookingBefore: number | null;
  bookingAfter: number | null;
  airbnbBefore: number | null;
  airbnbAfter: number | null;
};

/** Occupancy of each window (pacing) or month (month check), for the page. */
export type OccupancyInfo =
  | { kind: 'pacing'; fromDay: number; toDay: number; from: string; to: string; total: number; booked: number; soldPct: number; targetPct: number; pct: number }
  | { kind: 'month'; month: string; from: string; to: string; total: number; booked: number; unsoldPct: number; pct: number; active: boolean };

export type LoweringPlanInput = {
  now: LocalNow;
  settings: LoweringSettings;
  /** Every night from the day before `now.day` to the end of the horizon (+ `gap.maxNights` + 1). */
  nights: ReadonlyMap<string, LoweringNightInput>;
  markupBooking: number | null | undefined;
  markupAirbnb: number | null | undefined;
  minPrice: number | null | undefined;
  airbnbDeals: AirbnbDealsInput;
};

/** Signed occupancy percent per night (only free nights of active windows / months), and what it is made of. */
export function occupancyPlan(
  p: Pick<LoweringPlanInput, 'now' | 'settings' | 'nights'>,
): { byNight: Map<string, LoweringReason>; info: OccupancyInfo[] } {
  const { now, settings, nights } = p;
  const byNight = new Map<string, LoweringReason>();
  const info: OccupancyInfo[] = [];
  const horizonEnd = addDays(now.day, settings.limits.horizonDays);
  const booked = (d: string) => nights.get(d)?.booked === true;
  const span = (from: string, to: string) => {
    let total = 0;
    let sold = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      total++;
      if (booked(d)) sold++;
    }
    return { total, sold };
  };
  if (settings.occupancy.mode === 'pacing') {
    const pc = settings.occupancy.pacing;
    for (const w of [...pc.windows].sort((a, b) => a.fromDay - b.fromDay)) {
      const from = addDays(now.day, w.fromDay);
      const last = addDays(now.day, w.toDay);
      const to = last > horizonEnd ? horizonEnd : last;
      if (from > to) continue;
      const { total, sold } = span(from, to);
      const soldPct = total > 0 ? Math.floor((sold * 100) / total) : 0;
      const pct = pacingPct(total > 0 ? (sold * 100) / total : 0, w.targetPct, pc);
      info.push({ kind: 'pacing', fromDay: w.fromDay, toDay: w.toDay, from, to, total, booked: sold, soldPct, targetPct: w.targetPct, pct });
      if (pct) {
        for (let d = from; d <= to; d = addDays(d, 1)) {
          if (!booked(d)) byNight.set(d, { kind: 'pacing', pct, fromDay: w.fromDay, toDay: w.toDay, soldPct, targetPct: w.targetPct });
        }
      }
    }
  } else if (settings.occupancy.mode === 'month') {
    const mc = settings.occupancy.month;
    for (let first = `${now.day.slice(0, 7)}-01`; first <= horizonEnd; first = `${addDays(first, 32).slice(0, 7)}-01`) {
      const end = addDays(`${addDays(first, 32).slice(0, 7)}-01`, -1);
      const from = first < now.day ? now.day : first;
      const to = end > horizonEnd ? horizonEnd : end;
      // Started, or starts within `daysBefore` days: checked; later months only listed.
      const active = daysBetween(now.day, first) <= mc.daysBefore;
      const { total, sold } = span(from, end);
      const unsoldPct = total > 0 ? Math.floor(((total - sold) * 100) / total) : 0;
      const pct = active ? monthTierPct(total - sold, total, mc.tiers) : 0;
      info.push({ kind: 'month', month: first.slice(0, 7), from, to: end, total, booked: sold, unsoldPct, pct, active });
      if (pct) {
        for (let d = from; d <= to; d = addDays(d, 1)) if (!booked(d)) byNight.set(d, { kind: 'month', pct, month: first.slice(0, 7), unsoldPct });
      }
    }
  }
  return { byNight, info };
}

/**
 * What the lowering does to every night of the horizon at `now`. Booked nights and nights with a price typed by hand
 * stay as they are (per channel); the minimum price holds; a «lowering» that would lift a night already under the
 * minimum leaves it alone.
 */
export function planLowering(p: LoweringPlanInput): { nights: LoweringNight[]; occupancy: OccupancyInfo[] } {
  const { now, settings, nights } = p;
  const { lead, gap, limits } = settings;
  const horizonEnd = addDays(now.day, limits.horizonDays);
  const booked = (d: string) => nights.get(d)?.booked === true;
  const gaps = gap.enabled ? gapNights(booked, now.day, horizonEnd, gap.maxNights) : new Set<string>();
  const occ = occupancyPlan(p);
  const out: LoweringNight[] = [];
  for (let d = now.day; d <= horizonEnd; d = addDays(d, 1)) {
    const n = nights.get(d) ?? { date: d, booked: false, base: null, typedBooking: false, typedAirbnb: false };
    const daysTo = daysBetween(now.day, d);
    const base = n.base != null && n.base > 0 ? n.base : null;
    const bookingBefore = base != null ? channelPriceFromBase(base, p.markupBooking) : null;
    const airbnbBefore = base != null ? channelPriceFromBase(base, p.markupAirbnb) : null;
    const night: LoweringNight = {
      date: d,
      daysTo,
      status: 'none',
      pctBooking: 0,
      pctAirbnb: 0,
      reasons: [],
      base,
      bookingBefore,
      bookingAfter: bookingBefore,
      airbnbBefore,
      airbnbAfter: airbnbBefore,
    };
    if (n.booked) {
      out.push({ ...night, status: 'booked' });
      continue;
    }
    if (base == null) {
      out.push({ ...night, status: 'no_base' });
      continue;
    }
    const reasons: LoweringReason[] = [];
    const ld = leadDiscount(lead, daysTo, now.hour, limits.checkInHour);
    const gapPct = gaps.has(d) ? gap.pct : 0;
    // Lead time and a gap do not add up: the bigger one acts.
    let cut = 0;
    if (ld.pct > 0 && ld.pct >= gapPct) {
      cut = ld.pct;
      reasons.push(lead.mode === 'smooth' ? { kind: 'smooth', pct: ld.pct } : { kind: 'ladder', pct: ld.pct, steps: ld.steps });
    } else if (gapPct > 0) {
      cut = gapPct;
      reasons.push({ kind: 'gap', pct: gapPct });
    }
    const o = occ.byNight.get(d);
    if (o) reasons.push(o);
    const raw = (o?.pct ?? 0) - cut;
    let total = Math.max(-limits.maxDiscountPct, Math.min(limits.maxRaisePct, raw));
    if (total !== raw) reasons.push({ kind: 'cap', pct: total });
    total = total || 0;
    // What else comes off after us - «Скидка» (both channels) and Airbnb's own deals - shares the largest discount:
    // our part shrinks so the sum stays within it. A raise is left as it is.
    const deal = limits.countAirbnbDeals ? airbnbDealPct(p.airbnbDeals, daysTo) : 0;
    const within = (other: number): number => {
      if (!(other > 0) || total >= 0) return total;
      const allowed = Math.max(0, limits.maxDiscountPct - other);
      return -total > allowed ? -allowed || 0 : total;
    };
    const offB = n.offBooking ?? 0;
    const offA = n.offAirbnb ?? 0;
    const totalBooking = within(offB);
    const totalAirbnb = within(offA + deal);
    if (totalBooking !== total) reasons.push({ kind: 'discount', pct: offB, channel: 'booking' });
    if (totalAirbnb !== total) {
      if (offA > 0) reasons.push({ kind: 'discount', pct: offA, channel: 'airbnb' });
      if (deal > 0) reasons.push({ kind: 'airbnb_deal', pct: deal });
    }
    const price = (pct: number, markup: number | null | undefined, typed: boolean, before: number) => {
      if (typed || !pct) return { pct: 0, after: before, min: false };
      const after = autoChannelPrice(base, pct, markup, p.minPrice);
      // Already under the minimum: «lowering» would lift it — left alone.
      if (pct < 0 && after > before) return { pct: 0, after: before, min: false };
      return { pct, after, min: after !== channelPriceFromBase(adjustBase(base, pct), markup) };
    };
    const b = price(totalBooking, p.markupBooking, n.typedBooking, bookingBefore!);
    const a = price(totalAirbnb, p.markupAirbnb, n.typedAirbnb, airbnbBefore!);
    const typedBoth = n.typedBooking && n.typedAirbnb;
    out.push({
      ...night,
      status: typedBoth ? 'typed' : !b.pct && !a.pct ? 'none' : b.min || a.min ? 'minimum' : 'changed',
      pctBooking: b.pct,
      pctAirbnb: a.pct,
      reasons,
      bookingAfter: b.after,
      airbnbAfter: a.after,
    });
  }
  return { nights: out, occupancy: occ.info };
}

/** What changed since the stored plan: nights to set (new or other percents) and nights to clear. Past nights never. */
export function diffLowering(
  current: ReadonlyMap<string, { b: number; a: number }>,
  wanted: ReadonlyMap<string, { b: number; a: number }>,
  today: string,
): { set: Map<string, { b: number; a: number }>; clear: string[] } {
  const set = new Map<string, { b: number; a: number }>();
  for (const [d, w] of wanted) {
    const c = current.get(d);
    if (d >= today && (!c || c.b !== w.b || c.a !== w.a)) set.set(d, w);
  }
  const clear = [...current.keys()].filter((d) => d >= today && !wanted.has(d)).sort();
  return { set, clear };
}

/** The nights the plan wants to carry a percent on (at least one channel). */
export function wantedOf(nights: readonly LoweringNight[]): Map<string, { b: number; a: number }> {
  return new Map(nights.filter((n) => n.pctBooking || n.pctAirbnb).map((n) => [n.date, { b: n.pctBooking, a: n.pctAirbnb }]));
}

/**
 * Settings as stored: missing parts → the defaults (an older row keeps working). A row that no longer passes the
 * check → null: the caller treats the lowering as switched off instead of running someone else's numbers.
 */
export function normalizeLowering(raw: unknown): LoweringSettings | null {
  const d = DEFAULT_LOWERING_SETTINGS;
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<LoweringSettings>;
  const s: LoweringSettings = {
    lead: { ...d.lead, ...(r.lead ?? {}), smooth: { ...d.lead.smooth, ...(r.lead?.smooth ?? {}) } },
    occupancy: {
      ...d.occupancy,
      ...(r.occupancy ?? {}),
      pacing: { ...d.occupancy.pacing, ...(r.occupancy?.pacing ?? {}) },
      month: { ...d.occupancy.month, ...(r.occupancy?.month ?? {}) },
    },
    gap: { ...d.gap, ...(r.gap ?? {}) },
    limits: { ...d.limits, ...(r.limits ?? {}) },
  };
  return loweringProblem(s) ? null : { ...s, lead: { ...s.lead, ladder: sortLadder(s.lead.ladder) } };
}
