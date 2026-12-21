import { NO_AIRBNB_DISCOUNTS, parseAirbnbDiscounts } from './airbnb-discounts.util';

const rule = (ruleType: string, thresholdOne: unknown, priceChange: unknown, priceChangeType = 'PERCENT') => ({
  ruleType,
  thresholdOne,
  priceChange,
  priceChangeType,
});
const answer = (rules: unknown) => ({ status: { returnCode: 200 }, response: { listingCurrency: 'PLN', defaultPricingRules: rules } });
const STAY = 'STAYED_AT_LEAST_X_DAYS';
const NONE = { ...NO_AIRBNB_DISCOUNTS, stayDiscounts: [] };
const LAST = 'BOOKED_WITHIN_AT_MOST_X_DAYS';
const EARLY = 'BOOKED_BEYOND_AT_LEAST_X_DAYS';

describe('parseAirbnbDiscounts', () => {
  it('Park Mokotow as typed in by hand: week 10, month 15, last minute 10 / 5 days, early 5 / 1 month', () => {
    const body = answer([rule(STAY, 7, -10), rule(STAY, 28, -15), rule(LAST, 5, -10), rule(EARLY, 30, -5)]);
    expect(parseAirbnbDiscounts(body)).toEqual({
      weeklyPct: 10, monthlyPct: 15, lastMinutePct: 10, lastMinuteDays: 5, earlyBirdPct: 5, earlyBirdMonths: 1, stayDiscounts: [], other: [],
    });
  });

  it('empty list = no discounts; no list at all = null, never «no discounts»', () => {
    expect(parseAirbnbDiscounts(answer([]))).toEqual({ ...NONE, other: [] });
    for (const b of [undefined, null, '', 'html', [], {}, { response: null }, { response: {} }, answer(null), answer('x'), answer({})]) {
      expect(parseAirbnbDiscounts(b)).toBeNull();
    }
  });

  it('finds the list at the top, in response, and one object below it', () => {
    const rules = [rule(STAY, 7, -10)];
    for (const b of [{ defaultPricingRules: rules }, answer(rules), { response: { pricingSettings: { defaultPricingRules: rules } } }]) {
      expect(parseAirbnbDiscounts(b)?.weeklyPct).toBe(10);
    }
  });

  it('numbers as strings and other letter case are read', () => {
    expect(parseAirbnbDiscounts(answer([rule(' stayed_at_least_x_days ', '7', '-10', 'percent')]))?.weeklyPct).toBe(10);
  });

  it('0 % is not a discount', () => {
    expect(parseAirbnbDiscounts(answer([rule(STAY, 7, 0), rule(LAST, 3, '0')]))).toEqual({ ...NONE, other: [] });
  });

  it.each([
    ['the document sample: threshold 0, −15.53', rule(STAY, 0, -15.53)],
    ['a fraction is not rounded', rule(STAY, 7, -15.5)],
    ['a surcharge', rule(STAY, 7, 10)],
    ['an amount, not a percent', rule(STAY, 7, -10, 'ABSOLUTE')],
    ['no change type', { ruleType: STAY, thresholdOne: 7, priceChange: -10 }],
    ['length of stay from 1 night', rule(STAY, 1, -10)],
    ['length of stay over a year', rule(STAY, 366, -10)],
    ['100 %', rule(STAY, 7, -100)],
    ['last minute over 28 days', rule(LAST, 29, -10)],
    ['last minute, negative days', rule(LAST, -1, -10)],
    ['early booking, not whole months', rule(EARLY, 45, -5)],
    ['early booking, 420 days = 14 or 15 months', rule(EARLY, 420, -5)],
    ['early booking, 0 days', rule(EARLY, 0, -5)],
    ['early booking over 36 months', rule(EARLY, 37 * 30, -5)],
    ['unknown type', rule('SEASONAL', 7, -10)],
    ['no threshold', rule(STAY, undefined, -10)],
    ['no price change', rule(STAY, 7, undefined)],
    ['not an object', 'text'],
    ['null', null],
  ])('%s → other, fields stay empty', (_n, r) => {
    const p = parseAirbnbDiscounts(answer([r]))!;
    expect(p.other).toHaveLength(1);
    expect(p).toEqual({ ...NONE, other: p.other });
  });

  it('borders: 1 and 99 %, last minute 0 and 28 days, early 28 / 30 / 1080 days', () => {
    expect(parseAirbnbDiscounts(answer([rule(STAY, 7, -1), rule(STAY, 28, -99)]))).toMatchObject({ weeklyPct: 1, monthlyPct: 99, other: [] });
    for (const d of [0, 28]) expect(parseAirbnbDiscounts(answer([rule(LAST, d, -5)]))).toMatchObject({ lastMinuteDays: d, other: [] });
    for (const [d, m] of [[28, 1], [30, 1], [90, 3], [1080, 36]]) {
      expect(parseAirbnbDiscounts(answer([rule(EARLY, d, -5)]))).toMatchObject({ earlyBirdMonths: m, other: [] });
    }
  });

  it('Bagno as in Airbnb: week 15, month 30, «Продолжительность поездки» from 3 nights 10 %', () => {
    const body = answer([rule(STAY, 7, -15), rule(STAY, 28, -30), rule(STAY, 3, -10), rule(LAST, 0, -10), rule(EARLY, 30, -10)]);
    expect(parseAirbnbDiscounts(body)).toEqual({
      weeklyPct: 15, monthlyPct: 30, lastMinutePct: 10, lastMinuteDays: 0, earlyBirdPct: 10, earlyBirdMonths: 1,
      stayDiscounts: [{ nights: 3, pct: 10 }], other: [],
    });
  });

  it('length of stay: borders 2 and 365 nights, sorted; the same nights twice, the eleventh one → other', () => {
    expect(parseAirbnbDiscounts(answer([rule(STAY, 365, -40), rule(STAY, 2, -3), rule(STAY, '14', '-12')]))!.stayDiscounts).toEqual([
      { nights: 2, pct: 3 }, { nights: 14, pct: 12 }, { nights: 365, pct: 40 },
    ]);
    const twice = parseAirbnbDiscounts(answer([rule(STAY, 3, -10), rule(STAY, 3, -5)]))!;
    expect(twice).toMatchObject({ stayDiscounts: [{ nights: 3, pct: 10 }], other: [JSON.stringify(rule(STAY, 3, -5))] });
    const many = parseAirbnbDiscounts(answer(Array.from({ length: 11 }, (_, i) => rule(STAY, 30 + i, -5))))!;
    expect(many.stayDiscounts).toHaveLength(10);
    expect(many.other).toEqual([JSON.stringify(rule(STAY, 40, -5))]);
    expect(parseAirbnbDiscounts(answer([rule(STAY, 3, -10.5), rule(STAY, 3, 5)]))!.stayDiscounts).toEqual([]);
  });

  it('a second rule of the same kind is reported, the list of others is capped', () => {
    expect(parseAirbnbDiscounts(answer([rule(LAST, 3, -10), rule(LAST, 14, -5)]))).toMatchObject({ lastMinuteDays: 3, other: [JSON.stringify(rule(LAST, 14, -5))] });
    expect(parseAirbnbDiscounts(answer(Array(30).fill('x')))!.other.slice(9)).toEqual(['"x"', 'и ещё 20']);
  });
});
