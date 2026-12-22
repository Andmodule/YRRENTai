import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChannelProfile } from '../api';
import {
  airbnbNightPrice,
  airbnbLengthOfStayRule,
  airbnbStayInput,
  bookingStayInput,
  countBookedOrClosed,
  bookingCell,
  airbnbLeadDeal,
  airbnbGuestNight,
  discountedPrice,
  channelNightPrice,
  channelPriceFromBase,
  occupancyFactor,
  compareWithObserved,
  gapPct,
  guestPriceBreakdown,
  nightsBelowMinPrice,
  stayBelowMin,
  pickedStayBelowMin,
  type BookingNightSource,
} from './guest-price';
import type { CellPromotion } from './pricing-ui';

const labels = { cleaning: 'Уборка', cityTax: 'Городской налог', mobile: 'Мобильная цена', weekly: 'Неделя', monthly: 'Месяц' };

function profile(over: Partial<ChannelProfile> = {}): ChannelProfile {
  return {
    channel: 'booking',
    cleaningFee: null,
    vatIncludedPct: null,
    cityTaxPerGuestNight: null,
    extraDiscounts: [],
    weeklyPct: null,
    monthlyPct: null,
    nightly: null,
    weekendNightly: null,
    isDefault: false,
    ...over,
  };
}

function promo(over: Partial<CellPromotion> = {}): CellPromotion {
  return {
    id: 'p1',
    name: 'RentAI −10',
    discountPct: 10,
    source: 'rentai',
    promotionType: 'basic',
    state: 'on',
    confirmed: true,
    errorCode: null,
    ...over,
  };
}

function night(over: Partial<BookingNightSource> & { ymd: string }): BookingNightSource {
  return { rack: null, rackFrom: null, rateName: null, onSale: true, promotions: [], targetingPct: null, ...over };
}

describe('guestPriceBreakdown (same cases as the backend copy)', () => {
  it('reproduces the Booking breakdown of 25 → 26 Oct 2026 to the grosz', () => {
    const b = guestPriceBreakdown({
      nights: [
        {
          date: '2026-10-25',
          rack: 241.4,
          discounts: [
            { kind: 'genius', label: 'Genius', pct: 10 },
            { kind: 'extra', label: 'Не видна RentAI', pct: 10 },
            { kind: 'deal', label: 'Акция', pct: 10 },
            { kind: 'targeting', label: 'Мобильная цена', pct: 10 },
          ],
        },
      ],
      fees: [{ kind: 'cleaning', label: 'Уборка', amount: 59 }],
      vatIncludedPct: 8,
    });
    assert.deepEqual(
      b.lines.map((l) => l.amount),
      [241.4, -24.14, -21.73, -19.55, -17.6, 59],
    );
    assert.equal(b.room, 158.38);
    assert.equal(b.total, 217.38);
    assert.equal(b.vatIncluded, 11.73);
    assert.equal(b.original, 300.4);
  });

  it('flags the old formula as ~22 % off', () => {
    const cmp = compareWithObserved(266.04, 217.38);
    assert.equal(cmp.withinTolerance, false);
    assert.equal(cmp.deltaPct, 22.38);
  });

  it('below-minimum nights and tolerance edges', () => {
    assert.deepEqual(nightsBelowMinPrice({ roomPerNight: [{ date: 'a', amount: 158.38 }, { date: 'b', amount: 160 }] }, 160), ['a']);
    assert.deepEqual(compareWithObserved(101, 100), { deltaPct: 1, withinTolerance: true });
    assert.equal(compareWithObserved(101.01, 100).withinTolerance, false);
    assert.equal(compareWithObserved(1, 0).withinTolerance, false);
  });
});

describe('bookingStayInput', () => {
  const nights = [
    night({ ymd: '2026-10-25', rack: 284, rackFrom: 241.4, promotions: [promo()], targetingPct: 10 }),
    night({ ymd: '2026-10-26', rack: 290, rackFrom: null, promotions: [], targetingPct: null }),
  ];

  it('min: cheapest rate, Genius, hand-typed, live deal, mobile; fees from the profile', () => {
    const { input, missing } = bookingStayInput({
      nights,
      scenario: 'min',
      geniusPct: 10,
      profile: profile({ cleaningFee: 59, vatIncludedPct: 8, extraDiscounts: [{ label: 'X', pct: 10 }] }),
      guests: 2,
      labels,
    });
    assert.deepEqual(missing, []);
    assert.deepEqual(
      input.nights.map((n) => [n.date, n.rack, n.discounts.map((d) => d.kind)]),
      [
        ['2026-10-25', 241.4, ['genius', 'extra', 'deal', 'targeting']],
        // no cheaper rate known → Standard; no deal and no mobile rate that night
        ['2026-10-26', 290, ['genius', 'extra']],
      ],
    );
    assert.deepEqual(input.fees, [{ kind: 'cleaning', label: 'Уборка', amount: 59 }]);
    assert.equal(input.vatIncludedPct, 8);
  });

  it('regular: Standard rate and the live deal only', () => {
    const { input } = bookingStayInput({ nights, scenario: 'regular', geniusPct: 10, profile: null, guests: 2, labels });
    assert.deepEqual(
      input.nights.map((n) => [n.rack, n.discounts.map((d) => d.kind)]),
      [
        [284, ['deal']],
        [290, []],
      ],
    );
    assert.deepEqual(input.fees, []);
    assert.equal(input.vatIncludedPct, null);
  });

  it('a deal that is not on Booking (pending, unconfirmed, not sent) does not count', () => {
    for (const p of [promo({ state: 'pending' }), promo({ confirmed: false }), promo({ state: 'skipped' })]) {
      const { input } = bookingStayInput({
        nights: [night({ ymd: '2026-10-25', rack: 284, promotions: [p] })],
        scenario: 'regular',
        geniusPct: null,
        profile: null,
        guests: 2,
        labels,
      });
      assert.deepEqual(input.nights[0]!.discounts, []);
    }
  });

  it('nights with no price are left out and listed', () => {
    const { input, missing } = bookingStayInput({
      nights: [night({ ymd: '2026-10-25', rack: null }), night({ ymd: '2026-10-26', rack: 0 }), night({ ymd: '2026-10-27', rack: 300 })],
      scenario: 'min',
      geniusPct: null,
      profile: null,
      guests: 2,
      labels,
    });
    assert.deepEqual(missing, ['2026-10-25', '2026-10-26']);
    assert.equal(input.nights.length, 1);
  });

  it('a booked or closed night is left out even when Booking sent a price for it', () => {
    const { input, missing } = bookingStayInput({
      nights: [night({ ymd: '2026-10-25', rack: 284, onSale: false }), night({ ymd: '2026-10-26', rack: 290 })],
      scenario: 'min',
      geniusPct: 10,
      profile: null,
      guests: 2,
      labels,
    });
    assert.deepEqual(missing, ['2026-10-25']);
    assert.deepEqual(input.nights.map((n) => n.date), ['2026-10-26']);
  });

  it('a deal name longer than the server takes is cut to 120 characters', () => {
    const { input } = bookingStayInput({
      nights: [night({ ymd: '2026-10-25', rack: 284, promotions: [promo({ name: 'x'.repeat(200) })] })],
      scenario: 'regular',
      geniusPct: null,
      profile: null,
      guests: 2,
      labels,
    });
    assert.equal(input.nights[0]!.discounts[0]!.label.length, 120);
  });

  it('city tax is per guest per priced night', () => {
    const { input } = bookingStayInput({
      nights,
      scenario: 'regular',
      geniusPct: null,
      profile: profile({ cityTaxPerGuestNight: 2.5 }),
      guests: 3,
      labels,
    });
    assert.deepEqual(input.taxesOnTop, [{ label: 'Городской налог', amount: 15 }]);
  });
});

describe('Airbnb prices', () => {
  const p = profile({ channel: 'airbnb', nightly: 290, weekendNightly: 350, cleaningFee: 59, weeklyPct: 15, monthlyPct: 20 });

  it('a typed price wins; else Fri / Sat take the weekend price; else the weekday one', () => {
    assert.equal(airbnbNightPrice('2026-10-25', p, { '2026-10-25': 276 }), 276); // Sun, typed
    assert.equal(airbnbNightPrice('2026-10-30', p, {}), 350); // Fri
    assert.equal(airbnbNightPrice('2026-10-31', p, {}), 350); // Sat
    assert.equal(airbnbNightPrice('2026-11-01', p, {}), 290); // Sun
    assert.equal(airbnbNightPrice('2026-10-30', profile({ nightly: 290 }), {}), 290); // no weekend price
    assert.equal(airbnbNightPrice('2026-10-25', null, {}), null);
    assert.equal(airbnbNightPrice('2026-10-25', null, { '2026-10-25': 0 }), null);
  });

  it('1 night: price + cleaning, no length-of-stay discount', () => {
    const { input, missing } = airbnbStayInput({ dates: ['2026-10-25'], profile: p, nightPrices: { '2026-10-25': 276 }, guests: 2, labels });
    assert.deepEqual(missing, []);
    assert.equal(guestPriceBreakdown(input).total, 335);
  });

  it('7 nights: weekly discount on the nights only; 28 nights: monthly', () => {
    const week = Array.from({ length: 7 }, (_, i) => `2026-11-0${i + 2}`); // Mon 2 … Sun 8
    const w = guestPriceBreakdown(airbnbStayInput({ dates: week, profile: p, nightPrices: {}, guests: 2, labels }).input);
    // 5 × 290 + 2 × 350 = 2150; −15 % = 1827.50; + 59
    assert.equal(w.room, 1827.5);
    assert.equal(w.total, 1886.5);
    assert.equal(w.lines.find((l) => l.kind === 'length_of_stay')?.label, 'Неделя');

    const month = Array.from({ length: 28 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 10, 2 + i));
      return d.toISOString().slice(0, 10);
    });
    const m = guestPriceBreakdown(airbnbStayInput({ dates: month, profile: p, nightPrices: {}, guests: 2, labels }).input);
    assert.equal(m.lines.find((l) => l.kind === 'length_of_stay')?.label, 'Месяц');
  });

  it('«Продолжительность поездки»: the discount with the most nights reached wins, one only', () => {
    const q = (n: number, prof: Parameters<typeof airbnbLengthOfStayRule>[1]) => airbnbLengthOfStayRule(n, prof);
    const bagno = { weeklyPct: 15, monthlyPct: 30, stayDiscounts: [{ nights: 3, pct: 10 }] };
    assert.equal(q(2, bagno), null);
    assert.deepEqual(q(3, bagno), { nights: 3, pct: 10 });
    assert.deepEqual(q(6, bagno), { nights: 3, pct: 10 });
    assert.deepEqual(q(7, bagno), { nights: 7, pct: 15 });
    assert.deepEqual(q(27, bagno), { nights: 7, pct: 15 });
    assert.deepEqual(q(28, bagno), { nights: 28, pct: 30 });
    // a longer custom one beats the weekly even when smaller; no weekly → the custom one goes on
    assert.deepEqual(q(14, { weeklyPct: 15, stayDiscounts: [{ nights: 10, pct: 12 }] }), { nights: 10, pct: 12 });
    assert.deepEqual(q(9, { stayDiscounts: [{ nights: 3, pct: 10 }] }), { nights: 3, pct: 10 });
    // 0 % and a 7 / 28 among custom ones are ignored; nothing set → null
    assert.equal(q(5, { weeklyPct: 0, stayDiscounts: [{ nights: 3, pct: 0 }] }), null);
    assert.deepEqual(q(7, { weeklyPct: 15, stayDiscounts: [{ nights: 7, pct: 50 }] }), { nights: 7, pct: 15 });
    assert.equal(q(30, {}), null);
  });

  it('3 nights at Bagno: −10 % on the nights, labelled with the nights', () => {
    const dates = ['2026-11-02', '2026-11-03', '2026-11-04'];
    const prof = profile({ channel: 'airbnb', nightly: 300, weeklyPct: 15, stayDiscounts: [{ nights: 3, pct: 10 }] });
    const b = guestPriceBreakdown(
      airbnbStayInput({ dates, profile: prof, nightPrices: {}, guests: 2, labels: { ...labels, stay: (n) => `от ${n}` } }).input,
    );
    assert.equal(b.room, 810);
    assert.equal(b.lines.find((l) => l.kind === 'length_of_stay')?.label, 'от 3');
    const two = guestPriceBreakdown(airbnbStayInput({ dates: dates.slice(0, 2), profile: prof, nightPrices: {}, guests: 2, labels }).input);
    assert.equal(two.lines.some((l) => l.kind === 'length_of_stay'), false);
  });

  it('nights with no Airbnb price are listed; the discount still goes by all picked nights', () => {
    const dates = Array.from({ length: 7 }, (_, i) => `2026-11-0${i + 2}`);
    const { input, missing } = airbnbStayInput({
      dates,
      profile: profile({ channel: 'airbnb', weeklyPct: 15 }),
      nightPrices: { '2026-11-02': 300 },
      guests: 2,
      labels,
    });
    assert.equal(missing.length, 6);
    assert.equal(input.nights.length, 1);
    assert.equal(input.nights[0]!.discounts[0]?.kind, 'length_of_stay');
  });
});

describe('gapPct', () => {
  it('Airbnb 335 vs Booking 217,38 → +54,11 %', () => {
    assert.equal(gapPct(217.38, 335), 54.11);
    assert.equal(gapPct(100, 90), -10);
    assert.equal(gapPct(0, 90), null);
  });
});

describe('countBookedOrClosed', () => {
  it('counts booked, blocked and closed nights — not nights without a price', () => {
    const kinds = ['booked', 'blocked', 'closed', 'open', 'unknown', 'unknown'].map((kind) => ({ kind }));
    assert.equal(countBookedOrClosed(kinds), 3);
    assert.equal(countBookedOrClosed([{ kind: 'unknown' }, { kind: 'open' }]), 0);
    assert.equal(countBookedOrClosed([]), 0);
  });
});

describe('base price helpers (same as backend base-price.util)', () => {
  it('channelPriceFromBase rounds to whole units, half up', () => {
    assert.equal(channelPriceFromBase(500, 10), 550);
    assert.equal(channelPriceFromBase(500, -5), 475);
    assert.equal(channelPriceFromBase(284, 10), 312);
    assert.equal(channelPriceFromBase(290, -15), 247);
    assert.equal(channelPriceFromBase(500, null), 500);
    assert.equal(channelPriceFromBase(500, Number.NaN), 500);
    // no markup: the base as it is (a euro price 89,90 must not become 90)
    assert.equal(channelPriceFromBase(89.9, 0), 89.9);
    assert.equal(channelPriceFromBase(89.9, null), 89.9);
    assert.equal(channelPriceFromBase(89.9, 10), 99);
  });

  it('channelNightPrice: typed wins, else base × markup, else null', () => {
    const base = { '2026-11-01': 500, '2026-11-02': 500 };
    const typed = { '2026-11-02': 450, '2026-11-03': 480 };
    assert.equal(channelNightPrice('2026-11-01', base, typed, 10), 550);
    assert.equal(channelNightPrice('2026-11-02', base, typed, 10), 450);
    assert.equal(channelNightPrice('2026-11-03', base, typed, 10), 480);
    assert.equal(channelNightPrice('2026-11-04', base, typed, 10), null);
  });

  it('occupancyFactor: 1 guest − single %, each above two + extra %, no rule = 1', () => {
    const rule = { singleGuestPct: 10, extraGuestPct: 20 };
    assert.equal(occupancyFactor(1, rule), 0.9);
    assert.equal(occupancyFactor(2, rule), 1);
    assert.equal(occupancyFactor(3, rule), 1.2);
    assert.equal(occupancyFactor(4, rule), 1.4);
    assert.equal(occupancyFactor(1, null), 1);
    assert.equal(occupancyFactor(1, { singleGuestPct: null, extraGuestPct: null }), 1);
  });

  it('occupancy scales the rack of Booking and Airbnb nights', () => {
    const b = bookingStayInput({ nights: [night({ ymd: '2026-11-01', rack: 500 })], scenario: 'regular', geniusPct: null, profile: null, guests: 1, labels, occupancy: 0.9 });
    assert.equal(b.input.nights[0]!.rack, 450);
    const a = airbnbStayInput({ dates: ['2026-11-02'], profile: profile({ nightly: 300 }), nightPrices: {}, guests: 1, labels, occupancy: 0.9 });
    assert.equal(a.input.nights[0]!.rack, 270);
  });

  it('airbnbNightPrice: typed → base × Airbnb markup → profile price', () => {
    const p = profile({ channel: 'airbnb', nightly: 290, weekendNightly: 350 });
    const fromBase = { base: { '2026-11-02': 500 }, markupPct: -5 };
    assert.equal(airbnbNightPrice('2026-11-02', p, { '2026-11-02': 400 }, fromBase), 400);
    assert.equal(airbnbNightPrice('2026-11-02', p, {}, fromBase), 475);
    assert.equal(airbnbNightPrice('2026-11-03', p, {}, fromBase), 290);
    assert.equal(airbnbNightPrice('2026-11-03', p, {}, null), 290);
  });

  it('pickedStayBelowMin: only bookable nights count; cleaning only with one of them', () => {
    const n = (ymd: string, minGuest: number | null, o: { past?: boolean; open?: boolean } = {}) => ({
      ymd,
      past: o.past ?? false,
      open: o.open ?? true,
      minGuest,
    });
    // 2 open nights 139 + past + closed + no price: 278 + 59 = 337 ≥ 320 — fine
    assert.equal(
      pickedStayBelowMin([n('a', 139), n('b', 139), n('c', 50, { past: true }), n('d', 50, { open: false }), n('e', null)], 59, 160),
      null,
    );
    // 3 open nights 139: 417 + 59 = 476 < 480
    assert.deepEqual(pickedStayBelowMin([n('a', 139), n('b', 139), n('c', 139)], 59, 160), { total: 476, floor: 480, nights: 3 });
    // no bookable night: no check, no cleaning on its own
    assert.equal(pickedStayBelowMin([n('a', 100, { past: true }), n('b', 100, { open: false })], 59, 160), null);
    // no cleaning in the profile
    assert.deepEqual(pickedStayBelowMin([n('a', 150)], null, 160), { total: 150, floor: 160, nights: 1 });
  });

  it('stayBelowMin: room after discounts + cleaning against minimum × nights', () => {
    // 1 night: 158.38 room + 59 cleaning = 217.38 ≥ 160 — fine even though the room alone is below
    assert.equal(stayBelowMin({ room: 158.38, fees: 59, roomPerNight: [{ date: 'a', amount: 158.38 }] }, 160), null);
    // 3 nights: 3 × 139 + 59 = 476 < 480
    const r = [139, 139, 139].map((amount, i) => ({ date: String(i), amount }));
    assert.deepEqual(stayBelowMin({ room: 417, fees: 59, roomPerNight: r }, 160), { total: 476, floor: 480, nights: 3 });
    // exactly the minimum is not below
    assert.equal(stayBelowMin({ room: 421, fees: 59, roomPerNight: r }, 160), null);
    // no cleaning: the room alone
    assert.deepEqual(stayBelowMin({ room: 150, fees: 0, roomPerNight: [{ date: 'a', amount: 150 }] }, 160), { total: 150, floor: 160, nights: 1 });
    // no minimum, zero minimum, no nights
    assert.equal(stayBelowMin({ room: 10, fees: 0, roomPerNight: [{ date: 'a', amount: 10 }] }, null), null);
    assert.equal(stayBelowMin({ room: 10, fees: 0, roomPerNight: [{ date: 'a', amount: 10 }] }, 0), null);
    assert.equal(stayBelowMin({ room: 0, fees: 59, roomPerNight: [] }, 160), null);
  });

  it('discountedPrice: −pct in whole units, never below the minimum, a price already under it kept', () => {
    assert.deepEqual(discountedPrice(300, 10), { price: 270, atMin: false });
    assert.deepEqual(discountedPrice(284, 10), { price: 256, atMin: false });
    assert.deepEqual(discountedPrice(300, 0), { price: 300, atMin: false });
    assert.deepEqual(discountedPrice(300, undefined), { price: 300, atMin: false });
    assert.deepEqual(discountedPrice(300, 10, 280), { price: 280, atMin: true });
    assert.deepEqual(discountedPrice(250, 10, 280), { price: 250, atMin: false });
  });

  it('bookingCell with «Скидка»: base × markup, then −pct; typed lowered too; no own price → nothing to lower', () => {
    const n = night({ ymd: '2026-11-02', rack: 500, rackFrom: 500 });
    const c = bookingCell(n, { base: { '2026-11-02': 300 }, typed: {}, markupPct: 10, geniusPct: null, profile: null, discountPct: { '2026-11-02': 10 } })!;
    // 300 +10 % = 330 → −10 % = 297
    assert.equal(c.price, 297);
    assert.equal(c.discountPct, 10);
    assert.equal(c.atMin, undefined);
    const typedCell = bookingCell(n, { base: {}, typed: { '2026-11-02': 400 }, markupPct: 0, geniusPct: null, profile: null, discountPct: { '2026-11-02': 25 } })!;
    assert.equal(typedCell.price, 300);
    const min = bookingCell(n, { base: { '2026-11-02': 300 }, typed: {}, markupPct: 0, geniusPct: null, profile: null, discountPct: { '2026-11-02': 10 }, minPrice: 280 })!;
    assert.equal(min.price, 280);
    assert.equal(min.atMin, true);
    const none = bookingCell(n, { base: {}, typed: {}, markupPct: 0, geniusPct: null, profile: null, discountPct: { '2026-11-02': 10 } })!;
    assert.equal(none.price, 500); // Booking's price shown as is, nothing sent
    assert.equal(none.discountPct, undefined);
  });

  it('bookingCell: price, pending against Booking, typed, cheapest guest (room only)', () => {
    const n = night({ ymd: '2026-11-02', rack: 500, rackFrom: 500, promotions: [promo({ discountPct: 20 })], targetingPct: 10 });
    const c = bookingCell(n, { base: { '2026-11-02': 500 }, typed: {}, markupPct: 0, geniusPct: 10, profile: null })!;
    // 500 → Genius −10 % → 450 → deal −20 % → 360 → mobile −10 % → 324
    assert.deepEqual(c, { price: 500, typed: false, pending: false, current: null, minGuest: 324 });
    const up = bookingCell(n, { base: { '2026-11-02': 500 }, typed: {}, markupPct: 10, geniusPct: 10, profile: null })!;
    assert.equal(up.price, 550);
    assert.equal(up.pending, true);
    assert.equal(up.current, 500); // what Booking has now, next to the new 550
    const typedCell = bookingCell(n, { base: {}, typed: { '2026-11-02': 600 }, markupPct: 0, geniusPct: null, profile: null })!;
    assert.equal(typedCell.typed, true);
    // No base, no typed price: what Booking has now, nothing to send.
    assert.deepEqual(bookingCell(n, { base: {}, typed: {}, markupPct: 0, geniusPct: 10, profile: null }), { price: 500, typed: false, pending: false, current: null, minGuest: 324 });
    const unknown = night({ ymd: '2026-11-02', rack: null, rackFrom: null });
    assert.equal(bookingCell(unknown, { base: {}, typed: {}, markupPct: 0, geniusPct: null, profile: null }), null);
  });

  it('bookingCell with «Автоцены»: base moved by the percent, then the markup; typed price wins; never below the minimum', () => {
    const n = { ymd: '2026-11-02', rack: 500, rackFrom: null, rateName: null, onSale: true, promotions: [], targetingPct: null };
    const base = { '2026-11-02': 500 };
    const down = bookingCell(n, { base, typed: {}, markupPct: 10, geniusPct: null, profile: null, auto: { '2026-11-02': -10 } })!;
    // 500 −10 % = 450 → +10 % = 495
    assert.equal(down.price, 495);
    assert.equal(down.autoPct, -10);
    assert.equal(down.pending, true);
    const typed = bookingCell(n, { base, typed: { '2026-11-02': 610 }, markupPct: 0, geniusPct: null, profile: null, auto: { '2026-11-02': -10 } })!;
    assert.equal(typed.price, 610);
    assert.equal(typed.autoPct, undefined);
    const min = bookingCell(n, { base, typed: {}, markupPct: 0, geniusPct: null, profile: null, auto: { '2026-11-02': -20 }, minPrice: 460 })!;
    assert.equal(min.price, 460);
    const other = bookingCell(n, { base, typed: {}, markupPct: 0, geniusPct: null, profile: null, auto: { '2026-11-03': -10 } })!;
    assert.equal(other.price, 500);
    assert.equal(other.autoPct, undefined);
  });

  it('bookingCell: no «not sent» mark on a night that is not on sale (closed placeholder price)', () => {
    const closed = night({ ymd: '2026-11-02', rack: 1180, onSale: false });
    const c = bookingCell(closed, { base: { '2026-11-02': 300 }, typed: {}, markupPct: 0, geniusPct: null, profile: null })!;
    assert.equal(c.price, 300);
    assert.equal(c.pending, false);
  });

  it('bookingCell keeps a cheaper open rate in proportion (non-refundable −15 %)', () => {
    const n = night({ ymd: '2026-11-02', rack: 300, rackFrom: 255 });
    const c = bookingCell(n, { base: { '2026-11-02': 400 }, typed: {}, markupPct: 0, geniusPct: null, profile: null })!;
    assert.equal(c.minGuest, 340);
  });
});

describe('Airbnb own lead-time discounts (display only)', () => {
  const PM = { lastMinutePct: 10, lastMinuteDays: 5, earlyBirdPct: 5, earlyBirdMonths: 1 };
  const T = '2026-11-24';

  it('last minute: check-in 0…N days ahead, not N + 1, never in the past', () => {
    assert.equal(airbnbLeadDeal('2026-11-24', T, PM)?.kind, 'last_minute');
    assert.equal(airbnbLeadDeal('2026-11-29', T, PM)?.pct, 10);
    assert.equal(airbnbLeadDeal('2026-11-30', T, PM), null);
    assert.equal(airbnbLeadDeal('2026-11-23', T, PM), null);
    // «за 0–0 дней» (Bagno): only the same day
    const same = { lastMinutePct: 10, lastMinuteDays: 0, earlyBirdPct: null, earlyBirdMonths: null };
    assert.equal(airbnbLeadDeal('2026-11-24', T, same)?.kind, 'last_minute');
    assert.equal(airbnbLeadDeal('2026-11-25', T, same), null);
  });

  it('early bird: check-in N months or more ahead; month end clamped', () => {
    assert.equal(airbnbLeadDeal('2026-12-23', T, PM), null);
    assert.equal(airbnbLeadDeal('2026-12-24', T, PM)?.kind, 'early_bird');
    assert.equal(airbnbLeadDeal('2027-06-01', T, PM)?.pct, 5);
    const eb = { lastMinutePct: null, lastMinuteDays: null, earlyBirdPct: 10, earlyBirdMonths: 1 };
    assert.equal(airbnbLeadDeal('2027-02-27', '2027-01-31', eb), null);
    assert.equal(airbnbLeadDeal('2027-02-28', '2027-01-31', eb)?.kind, 'early_bird');
    assert.equal(airbnbLeadDeal('2028-01-01', '2026-11-24', { ...eb, earlyBirdMonths: 12 })?.kind, 'early_bird');
  });

  it('nothing set / no deals → none; percent without its days is ignored', () => {
    assert.equal(airbnbLeadDeal('2026-11-25', T, null), null);
    assert.equal(airbnbLeadDeal('2026-11-25', T, { lastMinutePct: null, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null }), null);
    assert.equal(airbnbLeadDeal('2026-11-25', T, { lastMinutePct: 10, lastMinuteDays: null, earlyBirdPct: null, earlyBirdMonths: null }), null);
  });

  it('guest night: whole złoty after the deal; no deal → as is', () => {
    assert.equal(airbnbGuestNight(280, { kind: 'last_minute', label: '', pct: 10 }), 252);
    assert.equal(airbnbGuestNight(345, { kind: 'last_minute', label: '', pct: 10 }), 311); // 310.5
    assert.equal(airbnbGuestNight(280, null), 280);
  });

  it('stay: weekly wins over last minute; short stay gets last minute on every night', () => {
    const base: Record<string, number> = {};
    for (let d = 24; d <= 30; d++) base[`2026-11-${d}`] = 300;
    const labels = { cleaning: 'c', cityTax: 'x', weekly: 'w', monthly: 'm' };
    const profile = { weeklyPct: 18 } as unknown as ChannelProfile;
    const week = airbnbStayInput({ dates: Object.keys(base), profile, nightPrices: {}, guests: 2, labels, fromBase: { base, markupPct: 0 }, deals: PM, today: T });
    assert.deepEqual(week.input.nights[0]!.discounts.map((x) => x.kind), ['length_of_stay']);
    const two = airbnbStayInput({ dates: ['2026-11-25', '2026-11-26'], profile, nightPrices: {}, guests: 2, labels, fromBase: { base, markupPct: 0 }, deals: PM, today: T });
    assert.deepEqual(two.input.nights.map((n) => n.discounts.map((x) => x.kind)), [['last_minute'], ['last_minute']]);
    const noToday = airbnbStayInput({ dates: ['2026-11-25'], profile, nightPrices: {}, guests: 2, labels, fromBase: { base, markupPct: 0 }, deals: PM });
    assert.deepEqual(noToday.input.nights[0]!.discounts, []);
  });

  it('stay: RentAI «Скидка» on Airbnb lowers the night before Airbnb’s own deal', () => {
    const labels = { cleaning: 'c', cityTax: 'x', weekly: 'w', monthly: 'm' };
    const q = airbnbStayInput({
      dates: ['2026-11-25'],
      profile: null,
      nightPrices: {},
      guests: 2,
      labels,
      fromBase: { base: { '2026-11-25': 300 }, markupPct: 0 },
      deals: PM,
      today: T,
      rentaiDiscountPct: { '2026-11-25': 10 },
    });
    assert.equal(q.input.nights[0]!.rack, 270);
    assert.equal(q.input.nights[0]!.discounts[0]!.kind, 'last_minute');
  });

  it('overlapping windows (28 days and 1 month in February): last minute is taken', () => {
    const both = { lastMinutePct: 10, lastMinuteDays: 28, earlyBirdPct: 5, earlyBirdMonths: 1 };
    assert.equal(airbnbLeadDeal('2027-02-28', '2027-01-31', both)?.kind, 'last_minute');
  });

  it('stay: RentAI «Скидка» never takes the night under the minimum; not passed → not applied', () => {
    const labels = { cleaning: 'c', cityTax: 'x', weekly: 'w', monthly: 'm' };
    const base = { base: { '2026-11-25': 300 }, markupPct: 0 };
    const low = airbnbStayInput({ dates: ['2026-11-25'], profile: null, nightPrices: {}, guests: 2, labels, fromBase: base, rentaiDiscountPct: { '2026-11-25': 50 }, minPrice: 199.5 });
    assert.equal(low.input.nights[0]!.rack, 200);
    const off = airbnbStayInput({ dates: ['2026-11-25'], profile: null, nightPrices: {}, guests: 2, labels, fromBase: base });
    assert.equal(off.input.nights[0]!.rack, 300);
    // No discount, own price under the minimum: lifted to it, as RentAI sends Airbnb.
    const under = airbnbStayInput({ dates: ['2026-11-25'], profile: null, nightPrices: {}, guests: 2, labels, fromBase: { base: { '2026-11-25': 150 }, markupPct: 0 }, minPrice: 199.5 });
    assert.equal(under.input.nights[0]!.rack, 200);
  });
});

