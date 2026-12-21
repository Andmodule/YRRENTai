/**
 * «Цена для гостя» (no React): what a guest really pays on a channel for a stay, line by line —
 * the breakdown Booking shows in «Данные бронирования».
 *
 * `guestPriceBreakdown` and the helpers next to it are a copy of backend
 * `backend/src/pricing/guest-price.util.ts`: the server recalculates every calibration with its copy
 * and logs a drift, so keep the two in step (their specs share the Booking case of 2026-10-22).
 * Booking order: cheapest rate → Genius → hand-typed → the visible deal → Mobile / Country,
 * one after another; cleaning is not discounted; VAT sits inside the room price only.
 */

import type { AirbnbDeals, ChannelProfile } from '../api';
import { liveDeal, weekdayOf, type CellPromotion } from './pricing-ui';

export type GuestDiscountKind = 'rate_plan' | 'genius' | 'extra' | 'deal' | 'targeting' | 'length_of_stay' | 'last_minute' | 'early_bird';

export type GuestDiscount = { kind: GuestDiscountKind; label: string; pct: number };

export type StayNightInput = { date: string; rack: number; discounts: readonly GuestDiscount[] };

export type StayFeeKind = 'cleaning' | 'pets' | 'other';

export type StayFee = { kind: StayFeeKind; label: string; amount: number };

export type GuestPriceInput = {
  nights: readonly StayNightInput[];
  fees?: readonly StayFee[];
  taxesOnTop?: readonly { label: string; amount: number }[];
  vatIncludedPct?: number | null;
};

export type GuestPriceLineKind = 'rack' | GuestDiscountKind | StayFeeKind | 'tax';

export type GuestPriceLine = { kind: GuestPriceLineKind; label: string; amount: number };

export type GuestPriceBreakdown = {
  lines: GuestPriceLine[];
  original: number;
  room: number;
  fees: number;
  taxesOnTop: number;
  total: number;
  vatIncluded: number | null;
  roomPerNight: { date: string; amount: number }[];
};

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function clampPct(pct: number): number {
  return Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
}

export function guestPriceBreakdown(input: GuestPriceInput): GuestPriceBreakdown {
  let rackTotal = 0;
  const discountTotals = new Map<string, GuestPriceLine>();
  const roomPerNight: { date: string; amount: number }[] = [];

  for (const night of input.nights) {
    const rack = Math.max(0, night.rack);
    rackTotal += rack;
    let price = rack;
    for (const d of night.discounts) {
      const pct = clampPct(d.pct);
      if (pct === 0) continue;
      const cut = (price * pct) / 100;
      price -= cut;
      const key = `${d.kind}|${d.label}`;
      const line = discountTotals.get(key) ?? { kind: d.kind, label: d.label, amount: 0 };
      line.amount -= cut;
      discountTotals.set(key, line);
    }
    roomPerNight.push({ date: night.date, amount: round2(price) });
  }

  const rackLine: GuestPriceLine = { kind: 'rack', label: 'Тариф', amount: round2(rackTotal) };
  const discountLines = [...discountTotals.values()]
    .map((l) => ({ ...l, amount: round2(l.amount) }))
    .filter((l) => l.amount !== 0);
  const feeLines: GuestPriceLine[] = (input.fees ?? [])
    .filter((f) => f.amount > 0)
    .map((f) => ({ kind: f.kind, label: f.label, amount: round2(f.amount) }));
  const taxLines: GuestPriceLine[] = (input.taxesOnTop ?? [])
    .filter((t) => t.amount > 0)
    .map((t) => ({ kind: 'tax' as const, label: t.label, amount: round2(t.amount) }));

  const ratePlanCut = discountLines.filter((l) => l.kind === 'rate_plan').reduce((s, l) => s + l.amount, 0);
  const room = round2(rackLine.amount + discountLines.reduce((s, l) => s + l.amount, 0));
  const fees = round2(feeLines.reduce((s, l) => s + l.amount, 0));
  const taxesOnTop = round2(taxLines.reduce((s, l) => s + l.amount, 0));
  const vatPct = input.vatIncludedPct;
  const vatIncluded = vatPct != null && vatPct > 0 ? round2((room * vatPct) / (100 + vatPct)) : null;

  return {
    lines: [rackLine, ...discountLines, ...feeLines, ...taxLines],
    original: round2(rackLine.amount + ratePlanCut + fees),
    room,
    fees,
    taxesOnTop,
    total: round2(room + fees + taxesOnTop),
    vatIncluded,
    roomPerNight,
  };
}

/**
 * Airbnb length-of-stay discount: one of them, the one with the most nights the stay reaches — monthly (28),
 * weekly (7) or a «Продолжительность поездки» one (`stayDiscounts`). Airbnb applies it to the nights only.
 * Which one wins when several are reached is not checked against Airbnb: the longest is assumed.
 */
export function airbnbLengthOfStayRule(
  nights: number,
  p: { weeklyPct?: number | null; monthlyPct?: number | null; stayDiscounts?: readonly { nights: number; pct: number }[] | null },
): { nights: number; pct: number } | null {
  const rules = [
    { nights: 28, pct: p.monthlyPct ?? 0 },
    { nights: 7, pct: p.weeklyPct ?? 0 },
    ...(p.stayDiscounts ?? []).filter((s) => s.nights !== 7 && s.nights !== 28),
  ];
  let best: { nights: number; pct: number } | null = null;
  for (const r of rules) if (r.pct > 0 && r.nights <= nights && (!best || r.nights > best.nights)) best = r;
  return best;
}

export function airbnbLengthOfStayDiscount(
  nights: number,
  p: { weeklyPct?: number | null; monthlyPct?: number | null; stayDiscounts?: readonly { nights: number; pct: number }[] | null },
): GuestDiscount | null {
  const r = airbnbLengthOfStayRule(nights, p);
  if (!r) return null;
  const label = r.nights === 28 ? 'Скидка за месяц' : r.nights === 7 ? 'Скидка за неделю' : `Скидка от ${r.nights} ночей`;
  return { kind: 'length_of_stay', label, pct: r.pct };
}

/** Whole days from `fromYmd` to `toYmd` (calendar dates, no time zone involved). */
function daysBetween(fromYmd: string, toYmd: string): number {
  const [a, b] = [fromYmd, toYmd].map((d) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))));
  return Math.round((b! - a!) / 86_400_000);
}

/** `ymd` + `months` calendar months; the day is clamped to the month's end (31.01 + 1 → 28/29.02). */
function addMonthsYmd(ymd: string, months: number): string {
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(5, 7)) - 1 + months;
  const ty = y + Math.floor(m / 12);
  const tm = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  const d = Math.min(Number(ymd.slice(8, 10)), last);
  return `${ty}-${String(tm + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Airbnb's own lead-time discount for a stay checking in on `checkIn`, booked `today`: «последняя минута» when the
 * check-in is 0…N days away, «раннее бронирование» when it is N months or more away. One at a time (Airbnb applies
 * one promotion per night; a weekly / monthly discount wins over both — see `airbnbStayInput`). Where both windows
 * cover a check-in (e.g. 28 days and 1 month in February) the last-minute one is taken — Airbnb's own tie rule is
 * not documented. Months are calendar months (day clamped to the month's end).
 */
export function airbnbLeadDeal(
  checkIn: string,
  today: string,
  deals: AirbnbDeals | null | undefined,
  labels: { lastMinute: string; earlyBird: string } = { lastMinute: 'Последняя минута', earlyBird: 'Раннее бронирование' },
): GuestDiscount | null {
  if (!deals) return null;
  const ahead = daysBetween(today, checkIn);
  if (ahead < 0) return null;
  if (deals.lastMinutePct && deals.lastMinuteDays != null && ahead <= deals.lastMinuteDays) {
    return { kind: 'last_minute', label: labels.lastMinute, pct: deals.lastMinutePct };
  }
  if (deals.earlyBirdPct && deals.earlyBirdMonths && checkIn >= addMonthsYmd(today, deals.earlyBirdMonths)) {
    return { kind: 'early_bird', label: labels.earlyBird, pct: deals.earlyBirdPct };
  }
  return null;
}

/** Whole units, never under the minimum (rounded up) — `wholeAboveMin` of the calendar. */
function wholeAtLeast(price: number, minPrice: number | null | undefined): number {
  const p = Math.round(price);
  return minPrice != null && minPrice > 0 && p < minPrice ? Math.ceil(minPrice) : p;
}

/** One night on Airbnb: what the guest pays for the room after Airbnb's own lead-time discount (whole złoty). */
export function airbnbGuestNight(price: number, deal: GuestDiscount | null): number {
  return deal ? Math.round((price * (100 - deal.pct)) / 100) : price;
}

export function nightsBelowMinPrice(
  breakdown: Pick<GuestPriceBreakdown, 'roomPerNight'>,
  minPrice: number | null | undefined,
): string[] {
  if (!minPrice || minPrice <= 0) return [];
  return breakdown.roomPerNight.filter((n) => n.amount < minPrice).map((n) => n.date);
}

/**
 * The minimum price against the whole stay (decision 2026-10-25): what the guest pays for the room after every
 * discount plus the stay fees (cleaning) must not be below `minPrice` × nights. null when it is not below.
 */
export function stayBelowMin(
  breakdown: Pick<GuestPriceBreakdown, 'room' | 'fees' | 'roomPerNight'>,
  minPrice: number | null | undefined,
): { total: number; floor: number; nights: number } | null {
  if (!minPrice || minPrice <= 0) return null;
  const nights = breakdown.roomPerNight.length;
  if (nights === 0) return null;
  const total = round2(breakdown.room + breakdown.fees);
  const floor = round2(minPrice * nights);
  return total < floor ? { total, floor, nights } : null;
}

/**
 * `stayBelowMin` for the picked nights at the prices RentAI sets (calendar cells): only nights a guest could book —
 * from today, open on Booking, with a price; cleaning only when there is such a night.
 */
export function pickedStayBelowMin(
  nights: readonly { ymd: string; past: boolean; open: boolean; minGuest: number | null }[],
  cleaningFee: number | null | undefined,
  minPrice: number | null | undefined,
): { total: number; floor: number; nights: number } | null {
  const room = nights
    .filter((n) => !n.past && n.open && n.minGuest != null)
    .map((n) => ({ date: n.ymd, amount: n.minGuest as number }));
  return stayBelowMin(
    { room: round2(room.reduce((s, r) => s + r.amount, 0)), fees: room.length > 0 ? (cleaningFee ?? 0) : 0, roomPerNight: room },
    minPrice,
  );
}

export function compareWithObserved(
  calculatedTotal: number,
  observedTotal: number,
  tolerancePct = 1,
): { deltaPct: number; withinTolerance: boolean } {
  if (!(observedTotal > 0)) return { deltaPct: 0, withinTolerance: false };
  const deltaPct = round2(((calculatedTotal - observedTotal) / observedTotal) * 100);
  return { deltaPct, withinTolerance: Math.abs(deltaPct) <= tolerancePct };
}

// ─── What the panel prices (browser only) ────────────────────────────────────

/** `min` — the lowest price any guest can get; `regular` — a guest without Genius, from a computer. */
export type GuestPriceScenario = 'min' | 'regular';

/** A night as the calendar knows it. */
export type BookingNightSource = {
  ymd: string;
  /** Standard rate on Booking. */
  rack: number | null;
  /** Cheapest open rate (often non-refundable). */
  rackFrom: number | null;
  rateName: string | null;
  /** Free and open on Booking; a booked or closed night has no price a guest could pay. */
  onSale: boolean;
  promotions: readonly CellPromotion[];
  targetingPct: number | null;
};

/** The server accepts line labels up to this length (Booking and RentAI discount names). */
const LABEL_MAX = 120;

export type StayQuoteInput = {
  input: GuestPriceInput;
  /** Nights left out: no price known for them (or not on sale) — the total is not for the whole stay. */
  missing: string[];
};

function feesAndTaxes(
  profile: ChannelProfile | null,
  nights: number,
  guests: number,
  labels: { cleaning: string; cityTax: string },
): Pick<GuestPriceInput, 'fees' | 'taxesOnTop' | 'vatIncludedPct'> {
  const fees: StayFee[] = profile?.cleaningFee ? [{ kind: 'cleaning', label: labels.cleaning, amount: profile.cleaningFee }] : [];
  const tax = profile?.cityTaxPerGuestNight ? profile.cityTaxPerGuestNight * guests * nights : 0;
  return {
    fees,
    taxesOnTop: tax > 0 ? [{ label: labels.cityTax, amount: tax }] : [],
    vatIncludedPct: profile?.vatIncludedPct ?? null,
  };
}

/** Booking, for the picked nights: the cheapest rate and every stacking discount (`min`), or a regular guest. */
export function bookingStayInput(p: {
  nights: readonly BookingNightSource[];
  scenario: GuestPriceScenario;
  geniusPct: number | null;
  profile: ChannelProfile | null;
  guests: number;
  labels: { cleaning: string; cityTax: string; mobile: string };
  /** Price for this many guests vs the standard two (`occupancyFactor`); 1 = as Booking has it. */
  occupancy?: number;
}): StayQuoteInput {
  const factor = p.occupancy ?? 1;
  const nights: StayNightInput[] = [];
  const missing: string[] = [];
  for (const n of p.nights) {
    const rate = p.scenario === 'min' ? (n.rackFrom ?? n.rack) : n.rack;
    const rack = rate != null ? round2(rate * factor) : null;
    if (!n.onSale || rack == null || !(rack > 0)) {
      missing.push(n.ymd);
      continue;
    }
    const deal = liveDeal(n.promotions);
    const discounts: GuestDiscount[] = [];
    if (p.scenario === 'min' && p.geniusPct) discounts.push({ kind: 'genius', label: 'Genius', pct: p.geniusPct });
    if (p.scenario === 'min') {
      for (const x of p.profile?.extraDiscounts ?? []) if (x.pct) discounts.push({ kind: 'extra', label: x.label.slice(0, LABEL_MAX), pct: x.pct });
    }
    if (deal) discounts.push({ kind: 'deal', label: deal.name.slice(0, LABEL_MAX), pct: deal.discountPct });
    if (p.scenario === 'min' && n.targetingPct) discounts.push({ kind: 'targeting', label: p.labels.mobile, pct: n.targetingPct });
    nights.push({ date: n.ymd, rack, discounts });
  }
  return { input: { nights, ...feesAndTaxes(p.profile, nights.length, p.guests, p.labels) }, missing };
}

/**
 * Airbnb's price of a night: typed for the date; else the base price with the Airbnb markup (when the
 * night has a base price); else the profile's weekend (Fri, Sat) or weekday price.
 */
export function airbnbNightPrice(
  ymd: string,
  profile: ChannelProfile | null,
  nightPrices: Readonly<Record<string, number>>,
  fromBase?: { base: Readonly<Record<string, number>>; markupPct: number } | null,
): number | null {
  const typed = nightPrices[ymd];
  if (typed != null && typed > 0) return typed;
  const b = fromBase?.base[ymd];
  if (b != null && b > 0) return channelPriceFromBase(b, fromBase!.markupPct);
  const wd = weekdayOf(ymd);
  const weekend = wd === 'Fri' || wd === 'Sat' ? profile?.weekendNightly : null;
  return weekend ?? profile?.nightly ?? null;
}

/** Airbnb, for the picked nights: nightly price, length-of-stay discount (by all picked nights), fees. */
export function airbnbStayInput(p: {
  dates: readonly string[];
  profile: ChannelProfile | null;
  nightPrices: Readonly<Record<string, number>>;
  guests: number;
  labels: { cleaning: string; cityTax: string; weekly: string; monthly: string; stay?: (nights: number) => string };
  fromBase?: { base: Readonly<Record<string, number>>; markupPct: number } | null;
  /** Price for this many guests vs the standard two (`occupancyFactor`). */
  occupancy?: number;
  /** Airbnb's own lead-time discounts and today (property time zone): applied when no weekly / monthly one is. */
  deals?: AirbnbDeals | null;
  today?: string;
  dealLabels?: { lastMinute: string; earlyBird: string };
  /**
   * «Скидка» of RentAI on Airbnb: night → percent; lowers the price RentAI sends (RentAI's own prices only). Pass it
   * only where Airbnb takes RentAI's own price (not connected, or the rule «Airbnb from the base» on).
   */
  rentaiDiscountPct?: Readonly<Record<string, number>>;
  /** The property's minimum price: the discounted night never goes under it (as RentAI sends Airbnb). */
  minPrice?: number | null;
}): StayQuoteInput {
  const factor = p.occupancy ?? 1;
  const rule = airbnbLengthOfStayRule(p.dates.length, p.profile ?? {});
  const losLabel = (n: number) =>
    n === 28 ? p.labels.monthly : n === 7 ? p.labels.weekly : (p.labels.stay?.(n) ?? `Скидка от ${n} ночей`);
  const losLabelled: GuestDiscount | null = rule ? { kind: 'length_of_stay', label: losLabel(rule.nights), pct: rule.pct } : null;
  // One promotion per night: length of stay first, else the lead-time one (by the check-in day).
  const lead = !losLabelled && p.today && p.dates.length > 0 ? airbnbLeadDeal(p.dates[0]!, p.today, p.deals, p.dealLabels) : null;
  const stayDiscount = losLabelled ?? lead;
  const nights: StayNightInput[] = [];
  const missing: string[] = [];
  for (const ymd of p.dates) {
    const made = airbnbNightPrice(ymd, p.profile, p.nightPrices, p.fromBase);
    const own = (p.nightPrices[ymd] ?? 0) > 0 || (p.fromBase?.base[ymd] ?? 0) > 0;
    const off = own ? p.rentaiDiscountPct?.[ymd] : undefined;
    // As RentAI sends Airbnb: whole złoty, the discount, then the minimum (rounded up).
    const price =
      made != null && own && (off || p.minPrice)
        ? wholeAtLeast(off ? discountedPrice(Math.round(made), off).price : made, p.minPrice)
        : made;
    const rack = price != null ? round2(price * factor) : null;
    if (rack == null) {
      missing.push(ymd);
      continue;
    }
    nights.push({ date: ymd, rack, discounts: stayDiscount ? [stayDiscount] : [] });
  }
  return { input: { nights, ...feesAndTaxes(p.profile, nights.length, p.guests, p.labels) }, missing };
}

/**
 * Nights a guest cannot buy on Booking: booked, blocked or closed there. A night with no price at all
 * (`unknown` — Booking did not answer or sent nothing) is not one of them: it is only «no price».
 */
export function countBookedOrClosed(nights: readonly { kind: string }[]): number {
  return nights.filter((n) => n.kind === 'booked' || n.kind === 'blocked' || n.kind === 'closed').length;
}

// ─── «Базовая цена» — same as backend base-price.util.ts ──────────────────────

/** base × (100 + markupPct) / 100, rounded to whole units; without a markup the base as it is (89,90 stays). */
export function channelPriceFromBase(base: number, markupPct: number | null | undefined): number {
  const pct = Number.isFinite(markupPct) ? (markupPct as number) : 0;
  if (pct === 0) return Math.round(base * 100) / 100;
  return Math.round((base * (100 + pct)) / 100);
}

/**
 * «Автоцены» — same as backend autoprice.util.ts: the base moved by `pct` in whole units, then the channel
 * markup, never below the minimum price.
 */
export function autoChannelPrice(base: number, pct: number, markupPct: number | null | undefined, minPrice: number | null | undefined): number {
  const adjusted = pct ? Math.round((base * (100 + pct)) / 100) : base;
  const price = channelPriceFromBase(adjusted, markupPct);
  return minPrice != null && minPrice > 0 && price < minPrice ? minPrice : price;
}

/** What RentAI sets on a channel for a night: typed for it, else base × markup; null = neither. */
export function channelNightPrice(
  ymd: string,
  base: Readonly<Record<string, number>>,
  typed: Readonly<Record<string, number>>,
  markupPct: number | null | undefined,
): number | null {
  const t = typed[ymd];
  if (t != null && t > 0) return t;
  const b = base[ymd];
  return b != null && b > 0 ? channelPriceFromBase(b, markupPct) : null;
}

/**
 * Price for `guests` against the standard two: one guest pays `singleGuestPct` less, each guest above
 * two adds `extraGuestPct`. Without a rule (or for two guests) — 1.
 */
export function occupancyFactor(
  guests: number,
  rule: { singleGuestPct: number | null; extraGuestPct: number | null } | null | undefined,
): number {
  if (!rule) return 1;
  if (guests <= 1) return rule.singleGuestPct ? (100 - rule.singleGuestPct) / 100 : 1;
  if (guests > 2) return rule.extraGuestPct ? 1 + (rule.extraGuestPct * (guests - 2)) / 100 : 1;
  return 1;
}

export type BookingCell = {
  /** Price RentAI sets on Booking for the night. */
  price: number;
  /** Typed for this night (an exception), not from the base price. */
  typed: boolean;
  /** Booking has another price now on a night open for sale — the new one is not sent yet. */
  pending: boolean;
  /** What Booking has now when `pending` (shown next to the new price); null otherwise. */
  current: number | null;
  /** Lowest room price a guest can see for the night at that price (no cleaning). */
  minGuest: number;
  /** «Автоцены» moved the price of the night by this percent (only when it did). */
  autoPct?: number;
  /** «Скидка» lowered the price by this percent (only when it did). */
  discountPct?: number;
  /** The discount stopped at the minimum price. */
  atMin?: boolean;
};

/**
 * «Скидка» — same as backend discount.util.ts: the price lowered by `pct` in whole units, never below the
 * minimum (a price already under it is left as it was).
 */
export function discountedPrice(
  price: number,
  pct: number | null | undefined,
  minPrice?: number | null,
): { price: number; atMin: boolean } {
  if (!pct || !(pct > 0)) return { price, atMin: false };
  const lowered = Math.round((price * (100 - pct)) / 100);
  if (minPrice != null && minPrice > 0 && lowered < minPrice) return price < minPrice ? { price, atMin: false } : { price: minPrice, atMin: true };
  return { price: lowered, atMin: false };
}

/**
 * One calendar cell, Booking row: the price RentAI sets and what the cheapest guest pays for it. A cheaper
 * open rate Booking has (non-refundable) keeps its ratio to Standard.
 */
export function bookingCell(
  n: BookingNightSource,
  p: {
    base: Readonly<Record<string, number>>;
    typed: Readonly<Record<string, number>>;
    markupPct: number;
    geniusPct: number | null;
    profile: ChannelProfile | null;
    /** «Автоцены»: night → percent the rule put on the base price; a typed price still wins. */
    auto?: Readonly<Record<string, number>>;
    minPrice?: number | null;
    /** «Скидка» on Booking: night → percent; lowers the price RentAI makes (typed or from the base). */
    discountPct?: Readonly<Record<string, number>>;
  },
): BookingCell | null {
  const autoPct = p.auto?.[n.ymd];
  const b = p.base[n.ymd];
  const typedHere = p.typed[n.ymd] != null && p.typed[n.ymd]! > 0;
  const made =
    autoPct && !typedHere && b != null && b > 0
      ? autoChannelPrice(b, autoPct, p.markupPct, p.minPrice)
      : channelNightPrice(n.ymd, p.base, p.typed, p.markupPct);
  // A night with no price of RentAI's own has nothing to lower: the discount waits for a base price.
  const discountPct = made != null ? p.discountPct?.[n.ymd] : undefined;
  const lowered = made != null && discountPct ? discountedPrice(made, discountPct, p.minPrice) : null;
  const own = lowered ? lowered.price : made;
  // No base and no typed price for the night: the row shows what Booking has now, nothing to send.
  const price = own ?? (n.rack != null && n.rack > 0 ? n.rack : null);
  if (price == null) return null;
  const from = n.rack && n.rackFrom && n.rackFrom < n.rack ? round2((price * n.rackFrom) / n.rack) : null;
  const q = bookingStayInput({
    nights: [{ ...n, rack: price, rackFrom: from, onSale: true }],
    scenario: 'min',
    geniusPct: p.geniusPct,
    profile: p.profile,
    guests: 2,
    labels: { cleaning: '', cityTax: '', mobile: '' },
  });
  const minGuest = guestPriceBreakdown(q.input).roomPerNight[0]?.amount ?? price;
  const t = p.typed[n.ymd];
  // A closed / booked night is never re-priced by a run: no «not sent» mark for it.
  const pending = own != null && n.onSale && n.rack != null && Math.abs(n.rack - price) >= 0.005;
  return {
    price,
    typed: t != null && t > 0,
    pending,
    current: pending ? n.rack : null,
    minGuest,
    ...(autoPct && !typedHere && b != null && b > 0 ? { autoPct } : {}),
    ...(lowered ? { discountPct, ...(lowered.atMin ? { atMin: true } : {}) } : {}),
  };
}

/** How much more (+) or less (−) `other` costs than `base`, in %; null when `base` is not a price. */
export function gapPct(base: number, other: number): number | null {
  if (!(base > 0)) return null;
  return round2(((other - base) / base) * 100);
}
