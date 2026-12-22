/**
 * Discounts set up in Airbnb itself, as `GET /airbnb-pricing-settings` returns them (`defaultPricingRules`). Pure.
 * Zodomus' document shows one example only (STAYED_AT_LEAST_X_DAYS); the other two rule names are Airbnb's own.
 * Anything not understood for certain goes to `other` — it is shown to the person and never guessed.
 */
export type AirbnbDiscounts = {
  weeklyPct: number | null;
  monthlyPct: number | null;
  lastMinutePct: number | null;
  lastMinuteDays: number | null;
  earlyBirdPct: number | null;
  earlyBirdMonths: number | null;
};

/** Airbnb «Продолжительность поездки»: from `nights` nights, `pct` % off (7 and 28 are the weekly / monthly fields). */
export type AirbnbStayDiscount = { nights: number; pct: number };

export type AirbnbDiscountsRead = AirbnbDiscounts & {
  /** Length-of-stay discounts other than 7 and 28 nights, by nights ascending. */
  stayDiscounts: AirbnbStayDiscount[];
  /** Rules RentAI has no field for (or cannot read), as short text. */
  other: string[];
};

export const NO_AIRBNB_DISCOUNTS: AirbnbDiscounts = {
  weeklyPct: null,
  monthlyPct: null,
  lastMinutePct: null,
  lastMinuteDays: null,
  earlyBirdPct: null,
  earlyBirdMonths: null,
};

const OTHER_MAX = 10;
const STAY_MAX = 10;
const STAY_NIGHTS_MAX = 365;

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** `defaultPricingRules` in the answer, in `response`, or one object below it; null = the answer has no such list. */
function rulesOf(body: unknown): unknown[] | null {
  const top = obj(body);
  if (!top) return null;
  const response = obj(top.response);
  const layers = [top, response, ...Object.values(response ?? {}).map(obj)];
  for (const l of layers) if (Array.isArray(l?.defaultPricingRules)) return l.defaultPricingRules;
  return null;
}

/** Airbnb counts early booking in days; RentAI's field is whole months (30 or 28 days each). */
function monthsOf(days: number): number | null {
  const by30 = days % 30 === 0;
  const by28 = days % 28 === 0;
  if (by30 === by28) return null; // neither, or both (420 = 14 or 15 months): not guessed
  const m = by30 ? days / 30 : days / 28;
  return m >= 1 && m <= 36 ? m : null;
}

function describe(rule: unknown): string {
  return (JSON.stringify(rule) ?? String(rule)).slice(0, 200);
}

/** null — the answer has no list of rules at all: that is not «no discounts». */
export function parseAirbnbDiscounts(body: unknown): AirbnbDiscountsRead | null {
  const rules = rulesOf(body);
  if (!rules) return null;
  const out: AirbnbDiscounts = { ...NO_AIRBNB_DISCOUNTS };
  const other: string[] = [];
  const stays: AirbnbStayDiscount[] = [];
  for (const rule of rules) {
    const r = obj(rule);
    const change = num(r?.priceChange);
    if (r && change === 0) continue; // set to 0 % = no discount
    const type = typeof r?.ruleType === 'string' ? r.ruleType.trim().toUpperCase() : '';
    const days = num(r?.thresholdOne);
    const pct = change == null ? null : -change;
    const percent = typeof r?.priceChangeType === 'string' && r.priceChangeType.trim().toUpperCase() === 'PERCENT';
    let known = false;
    if (percent && pct != null && Number.isInteger(pct) && pct >= 1 && pct <= 99 && days != null && Number.isInteger(days)) {
      if (type === 'STAYED_AT_LEAST_X_DAYS' && days === 7 && out.weeklyPct == null) {
        out.weeklyPct = pct;
        known = true;
      } else if (type === 'STAYED_AT_LEAST_X_DAYS' && days === 28 && out.monthlyPct == null) {
        out.monthlyPct = pct;
        known = true;
      } else if (type === 'BOOKED_WITHIN_AT_MOST_X_DAYS' && days >= 0 && days <= 28 && out.lastMinutePct == null) {
        out.lastMinutePct = pct;
        out.lastMinuteDays = days;
        known = true;
      } else if (type === 'BOOKED_BEYOND_AT_LEAST_X_DAYS' && monthsOf(days) != null && out.earlyBirdPct == null) {
        out.earlyBirdPct = pct;
        out.earlyBirdMonths = monthsOf(days);
        known = true;
      } else if (
        type === 'STAYED_AT_LEAST_X_DAYS' &&
        days >= 2 &&
        days <= STAY_NIGHTS_MAX &&
        days !== 7 &&
        days !== 28 &&
        stays.length < STAY_MAX &&
        !stays.some((s) => s.nights === days)
      ) {
        stays.push({ nights: days, pct });
        known = true;
      }
    }
    if (!known) other.push(describe(rule));
  }
  if (other.length > OTHER_MAX) other.splice(OTHER_MAX, other.length, `и ещё ${other.length - OTHER_MAX}`);
  stays.sort((a, b) => a.nights - b.nights);
  return { ...out, stayDiscounts: stays, other };
}
