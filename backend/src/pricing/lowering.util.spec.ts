import {
  DEFAULT_LOWERING_SETTINGS,
  addDays,
  airbnbDealPct,
  daysBetween,
  diffLowering,
  gapNights,
  leadDiscount,
  loweringProblem,
  monthTierPct,
  normalizeLowering,
  occupancyPlan,
  pacingPct,
  planLowering,
  sortLadder,
  wantedOf,
  type LoweringNightInput,
  type LoweringSettings,
} from './lowering.util';

const D = DEFAULT_LOWERING_SETTINGS;
const clone = (): LoweringSettings => JSON.parse(JSON.stringify(D));
const withS = (f: (s: LoweringSettings) => void): LoweringSettings => {
  const s = clone();
  f(s);
  return s;
};

/** Nights from `from` for `n` days, base 100, `booked` dates taken. */
function nightsMap(from: string, n: number, booked: string[] = [], over: Record<string, Partial<LoweringNightInput>> = {}) {
  const m = new Map<string, LoweringNightInput>();
  for (let i = 0; i < n; i++) {
    const d = addDays(from, i);
    m.set(d, { date: d, booked: booked.includes(d), base: 100, typedBooking: false, typedAirbnb: false, ...(over[d] ?? {}) });
  }
  return m;
}

/** Only the lead part (occupancy and gaps off) unless the settings say otherwise. */
const leadOnly = (f: (s: LoweringSettings) => void = () => {}) =>
  withS((s) => {
    s.occupancy.mode = 'off';
    s.gap.enabled = false;
    f(s);
  });

describe('lowering.util', () => {
  describe('dates', () => {
    it('daysBetween / addDays across months and years', () => {
      expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
      expect(daysBetween('2027-01-02', '2026-12-30')).toBe(-3);
      expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
      expect(addDays('2026-03-29', 1)).toBe('2026-03-30'); // summer time switch in Warsaw: plain dates
    });
  });

  describe('loweringProblem', () => {
    it('the defaults are valid', () => expect(loweringProblem(D)).toBeNull());

    const bad: Array<[string, (s: LoweringSettings) => void, RegExp]> = [
      ['unknown lead mode', (s) => ((s.lead as { mode: string }).mode = 'x'), /режим снижения/],
      ['unknown occupancy mode', (s) => ((s.occupancy as { mode: string }).mode = 'x'), /режим заполненности/],
      ['too many steps', (s) => (s.lead.ladder = Array.from({ length: 9 }, (_, i) => ({ kind: 'days' as const, days: i + 1, pct: 1 }))), /Не больше 8/],
      ['empty ladder in ladder mode', (s) => (s.lead.ladder = []), /хотя бы одна ступень/],
      ['step 0 days', (s) => (s.lead.ladder = [{ kind: 'days', days: 0, pct: 5 }]), /Ступень: за/],
      ['step 61 days', (s) => (s.lead.ladder = [{ kind: 'days', days: 61, pct: 5 }]), /Ступень: за/],
      ['hour 24', (s) => (s.lead.ladder = [{ kind: 'hour', hour: 24, pct: 5 }]), /час дня заезда/],
      ['pct 0', (s) => (s.lead.ladder = [{ kind: 'days', days: 3, pct: 0 }]), /снижает на 1/],
      ['pct 51', (s) => (s.lead.ladder = [{ kind: 'days', days: 3, pct: 51 }]), /снижает на 1/],
      ['fraction', (s) => (s.lead.ladder = [{ kind: 'days', days: 3, pct: 2.5 }]), /снижает на 1/],
      ['same day twice', (s) => (s.lead.ladder = [{ kind: 'days', days: 3, pct: 5 }, { kind: 'days', days: 3, pct: 6 }]), /дважды/],
      ['same hour twice', (s) => (s.lead.ladder = [{ kind: 'hour', hour: 8, pct: 5 }, { kind: 'hour', hour: 8, pct: 6 }]), /дважды/],
      ['smooth start 0', (s) => (s.lead.smooth.startDays = 0), /Плавное снижение: начало/],
      ['smooth max 71', (s) => (s.lead.smooth.maxPct = 71), /Плавное снижение: до/],
      ['empty windows in pacing', (s) => ((s.occupancy.mode = 'pacing'), (s.occupancy.pacing.windows = [])), /хотя бы одно окно/],
      ['window to < from', (s) => (s.occupancy.pacing.windows = [{ fromDay: 5, toDay: 3, targetPct: 50 }]), /не раньше/],
      ['window target 101', (s) => (s.occupancy.pacing.windows = [{ fromDay: 0, toDay: 3, targetPct: 101 }]), /Цель окна/],
      [
        'overlapping windows',
        (s) => (s.occupancy.pacing.windows = [{ fromDay: 0, toDay: 7, targetPct: 70 }, { fromDay: 7, toDay: 14, targetPct: 50 }]),
        /пересекаются/,
      ],
      ['step points 0', (s) => (s.occupancy.pacing.stepPoints = 0), /Шаг отставания/],
      ['step pct 21', (s) => (s.occupancy.pacing.stepPct = 21), /Поправка за шаг/],
      ['max up 51', (s) => (s.occupancy.pacing.maxUpPct = 51), /повышение по заполненности/],
      ['month days 0', (s) => (s.occupancy.month.daysBefore = 0), /Проверка месяца/],
      ['empty tiers in month mode', (s) => (s.occupancy.month.tiers = []), /хотя бы один порог/],
      ['tier twice', (s) => (s.occupancy.month.tiers = [{ unsoldPct: 50, pct: 5 }, { unsoldPct: 50, pct: 6 }]), /дважды/],
      ['deeper tier, smaller cut', (s) => (s.occupancy.month.tiers = [{ unsoldPct: 80, pct: 5 }, { unsoldPct: 50, pct: 10 }]), /тем больше снижение/],
      ['gap 6 nights', (s) => (s.gap.maxNights = 6), /окно 1–5/],
      ['gap pct 0', (s) => (s.gap.pct = 0), /скидка 1/],
      ['max discount 0', (s) => (s.limits.maxDiscountPct = 0), /Общая скидка/],
      ['max discount 71', (s) => (s.limits.maxDiscountPct = 71), /Общая скидка/],
      ['raise 51', (s) => (s.limits.maxRaisePct = 51), /Поднимать: 0/],
      ['check-in 24', (s) => (s.limits.checkInHour = 24), /Час заезда/],
      ['horizon 13', (s) => (s.limits.horizonDays = 13), /вперёд/],
      ['horizon 181', (s) => (s.limits.horizonDays = 181), /вперёд/],
    ];
    it.each(bad)('%s', (_n, f, re) => expect(loweringProblem(withS(f))).toMatch(re));

    it('an empty ladder is fine while the ladder is not used', () => {
      expect(loweringProblem(withS((s) => ((s.lead.mode = 'smooth'), (s.lead.ladder = []))))).toBeNull();
    });
    it('raise 0 (never raise) is fine', () => expect(loweringProblem(withS((s) => (s.limits.maxRaisePct = 0)))).toBeNull());
  });

  it('sortLadder: days far first, then the hours of the arrival day', () => {
    expect(
      sortLadder([
        { kind: 'hour', hour: 18, pct: 5 },
        { kind: 'days', days: 1, pct: 5 },
        { kind: 'hour', hour: 8, pct: 5 },
        { kind: 'days', days: 3, pct: 10 },
      ]),
    ).toEqual([
      { kind: 'days', days: 3, pct: 10 },
      { kind: 'days', days: 1, pct: 5 },
      { kind: 'hour', hour: 8, pct: 5 },
      { kind: 'hour', hour: 18, pct: 5 },
    ]);
  });

  describe('leadDiscount — the manager ladder (3 d −10, 1 d −5, 08/13/18 −5 each)', () => {
    const lead = D.lead;
    it.each([
      [10, 12, 0],
      [4, 23, 0],
      [3, 0, 10],
      [2, 12, 10],
      [1, 0, 15],
      [0, 7, 15],
      [0, 8, 20],
      [0, 12, 20],
      [0, 13, 25],
      [0, 17, 25],
      [0, 18, 30],
      [0, 23, 30],
    ])('%i days ahead at %i:00 → −%i %', (days, hour, pct) => expect(leadDiscount(lead, days, hour, 15).pct).toBe(pct));
    it('the hour steps act only on the arrival day', () => expect(leadDiscount(lead, 1, 23, 15).pct).toBe(15));
    it('past nights and mode off: nothing', () => {
      expect(leadDiscount(lead, -1, 12, 15).pct).toBe(0);
      expect(leadDiscount({ ...lead, mode: 'off' }, 0, 23, 15).pct).toBe(0);
    });
    it('names the steps reached', () => {
      expect(leadDiscount(lead, 0, 13, 15).steps.map((s) => (s.kind === 'days' ? `d${s.days}` : `h${s.hour}`))).toEqual(['d3', 'd1', 'h8', 'h13']);
    });
  });

  describe('leadDiscount — smooth (14 days to −25 % at the 15:00 check-in)', () => {
    const lead = { ...D.lead, mode: 'smooth' as const };
    it.each([
      [20, 12, 0],
      [14, 15, 0],
      [14, 14, 0], // 337 h left: not yet
      [7, 15, 10], // half way: 12.5 → steps of 5 → 10
      [1, 15, 20], // 23.2 → 20
      [0, 3, 20], // 24.1 → 20
      [0, 15, 25],
      [0, 22, 25],
    ])('%i days ahead at %i:00 → −%i %', (days, hour, pct) => expect(leadDiscount(lead, days, hour, 15).pct).toBe(pct));
    it('only whole steps of 5 %', () => {
      for (let d = 0; d <= 14; d++) for (let h = 0; h < 24; h++) expect(leadDiscount(lead, d, h, 15).pct % 5).toBe(0);
    });
    it('grows every hour', () => {
      const a = leadDiscount(lead, 2, 9, 15).pct;
      const b = leadDiscount(lead, 2, 15, 15).pct;
      expect(b).toBeGreaterThanOrEqual(a);
    });
  });

  describe('pacingPct (step 10 points → 3 %, −15 / +10)', () => {
    const p = D.occupancy.pacing;
    it.each([
      [70, 70, 0],
      [65, 70, 0],
      [60, 70, -3],
      [50, 70, -6],
      [0, 70, -15], // −21 → limited
      [79, 70, 0],
      [80, 70, 3],
      [100, 70, 9],
      [100, 50, 10], // +15 → limited
    ])('sold %i % vs target %i % → %i %', (sold, target, pct) => expect(pacingPct(sold, target, p)).toBe(pct));
    it('never −0', () => expect(Object.is(pacingPct(65, 70, p), -0)).toBe(false));
  });

  describe('monthTierPct (over 80 % unsold −10, over 50 % −5)', () => {
    const t = D.occupancy.month.tiers;
    it.each([
      [10, 10, -10],
      [8, 10, -10], // exactly 80 %
      [7, 10, -5],
      [5, 10, -5],
      [4, 10, 0],
      [0, 10, 0],
      [0, 0, 0],
    ])('%i of %i unsold → %i %', (u, n, pct) => expect(monthTierPct(u, n, t)).toBe(pct));
    it('tiers in any order', () => expect(monthTierPct(9, 10, [...t].reverse())).toBe(-10));
  });

  describe('gapNights', () => {
    const b = (set: string[]) => (d: string) => set.includes(d);
    it('one free night between two bookings', () => {
      expect([...gapNights(b(['2027-01-01', '2027-01-03']), '2027-01-01', '2027-01-10', 2)]).toEqual(['2027-01-02']);
    });
    it('two free nights with maxNights 2', () => {
      expect([...gapNights(b(['2027-01-01', '2027-01-04']), '2027-01-01', '2027-01-10', 2)]).toEqual(['2027-01-02', '2027-01-03']);
    });
    it('three free nights with maxNights 2: not a gap', () => {
      expect(gapNights(b(['2027-01-01', '2027-01-05']), '2027-01-01', '2027-01-10', 2).size).toBe(0);
    });
    it('free after the last booking: not a gap', () => {
      expect(gapNights(b(['2027-01-01']), '2027-01-01', '2027-01-10', 2).size).toBe(0);
    });
    it('a gap starting at the first day looks at the night before', () => {
      expect([...gapNights(b(['2026-12-31', '2027-01-02']), '2027-01-01', '2027-01-10', 1)]).toEqual(['2027-01-01']);
    });
    it('a gap at the end looks past `to`', () => {
      expect([...gapNights(b(['2027-01-09', '2027-01-11']), '2027-01-01', '2027-01-10', 1)]).toEqual(['2027-01-10']);
    });
  });

  describe('airbnbDealPct', () => {
    const deals = { lastMinutePct: 10, lastMinuteDays: 5, earlyBirdPct: 5, earlyBirdMonths: 1 };
    it.each([
      [0, 10],
      [5, 10],
      [6, 0],
      [29, 0],
      [30, 5],
    ])('%i days ahead → %i %', (days, pct) => expect(airbnbDealPct(deals, days)).toBe(pct));
    it('none known / empty', () => {
      expect(airbnbDealPct(null, 0)).toBe(0);
      expect(airbnbDealPct({ lastMinutePct: null, lastMinuteDays: null, earlyBirdPct: null, earlyBirdMonths: null }, 0)).toBe(0);
    });
  });

  describe('occupancyPlan', () => {
    it('pacing: behind the target lowers the free nights of that window only', () => {
      const s = withS((x) => {
        x.occupancy.mode = 'pacing';
        x.occupancy.pacing.windows = [
          { fromDay: 0, toDay: 9, targetPct: 70 },
          { fromDay: 10, toDay: 19, targetPct: 10 },
        ];
      });
      // window 1: 2 of 10 sold (20 %, −50 → −15); window 2: 5 of 10 sold (50 %, +40 → +10)
      const booked = ['2027-01-01', '2027-01-02', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15'];
      const { byNight, info } = occupancyPlan({ now: { day: '2027-01-01', hour: 10 }, settings: s, nights: nightsMap('2026-12-31', 90, booked) });
      expect(info.filter((i) => i.kind === 'pacing').map((i) => i.pct)).toEqual([-15, 10]);
      expect(byNight.get('2027-01-03')?.pct).toBe(-15);
      expect(byNight.has('2027-01-01')).toBe(false); // booked
      expect(byNight.get('2027-01-16')?.pct).toBe(10);
      expect(byNight.has('2027-01-25')).toBe(false); // outside every window
    });
    it('month: active only from `daysBefore` before the month; later months listed, not applied', () => {
      const s = withS((x) => (x.occupancy.month.daysBefore = 14));
      const { byNight, info } = occupancyPlan({ now: { day: '2027-01-20', hour: 10 }, settings: s, nights: nightsMap('2027-01-19', 120) });
      const months = info.filter((i) => i.kind === 'month');
      expect(months.map((m) => [m.month, m.active])).toEqual([
        ['2027-01', true],
        ['2027-02', true], // 12 days ahead
        ['2027-03', false],
      ]);
      expect(byNight.get('2027-01-25')?.pct).toBe(-10);
      expect(byNight.get('2027-02-10')?.pct).toBe(-10);
      expect(byNight.has('2027-03-05')).toBe(false);
    });
    it('month: the share counts the whole rest of the month, past the horizon too', () => {
      const s = withS((x) => (x.limits.horizonDays = 14));
      // Jan 20 – Jan 31: 12 nights, 3 booked → 75 % unsold → −5
      const { info } = occupancyPlan({
        now: { day: '2027-01-20', hour: 10 },
        settings: s,
        nights: nightsMap('2027-01-19', 60, ['2027-01-29', '2027-01-30', '2027-01-31']),
      });
      expect(info[0]).toMatchObject({ month: '2027-01', total: 12, booked: 3, unsoldPct: 75, pct: -5 });
    });
    it('off: nothing', () => {
      const { byNight, info } = occupancyPlan({ now: { day: '2027-01-01', hour: 10 }, settings: withS((x) => (x.occupancy.mode = 'off')), nights: nightsMap('2026-12-31', 90) });
      expect(byNight.size).toBe(0);
      expect(info).toEqual([]);
    });
  });

  describe('planLowering', () => {
    const now = { day: '2027-03-10', hour: 18 };
    const base = { markupBooking: 0, markupAirbnb: 0, minPrice: null, airbnbDeals: null };
    const night = (r: ReturnType<typeof planLowering>, d: string) => r.nights.find((n) => n.date === d)!;

    it('the ladder on the arrival day at 18:00: −30 %, 100 → 70 on both channels', () => {
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: nightsMap('2027-03-09', 80) });
      expect(night(r, '2027-03-10')).toMatchObject({ status: 'changed', pctBooking: -30, pctAirbnb: -30, bookingAfter: 70, airbnbAfter: 70 });
      expect(night(r, '2027-03-11')).toMatchObject({ pctBooking: -15 });
      expect(night(r, '2027-03-13')).toMatchObject({ pctBooking: -10 });
      expect(night(r, '2027-03-14')).toMatchObject({ status: 'none', pctBooking: 0, bookingAfter: 100 });
    });

    it('covers tonight … horizon, nothing past', () => {
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: nightsMap('2027-03-09', 80) });
      expect(r.nights[0]!.date).toBe('2027-03-10');
      expect(r.nights).toHaveLength(D.limits.horizonDays + 1);
    });

    it('booked and no-price nights stay', () => {
      const n = nightsMap('2027-03-09', 80, ['2027-03-10'], { '2027-03-11': { base: null } });
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: n });
      expect(night(r, '2027-03-10')).toMatchObject({ status: 'booked', pctBooking: 0 });
      expect(night(r, '2027-03-11')).toMatchObject({ status: 'no_base', pctBooking: 0, bookingBefore: null });
    });

    it('the largest discount caps the sum', () => {
      const r = planLowering({ ...base, now, settings: leadOnly((s) => (s.limits.maxDiscountPct = 20)), nights: nightsMap('2027-03-09', 80) });
      const n = night(r, '2027-03-10');
      expect(n.pctBooking).toBe(-20);
      expect(n.reasons.map((x) => x.kind)).toEqual(['ladder', 'cap']);
    });

    it('lead time and a gap never add up: the bigger one acts', () => {
      const s = withS((x) => {
        x.occupancy.mode = 'off';
        x.gap.pct = 15;
      });
      // 2027-03-20 is a one-night gap 10 days ahead (no lead step): the gap acts.
      const n = nightsMap('2027-03-09', 80, ['2027-03-19', '2027-03-21']);
      const r = planLowering({ ...base, now: { day: '2027-03-10', hour: 9 }, settings: s, nights: n });
      expect(night(r, '2027-03-20')).toMatchObject({ pctBooking: -15 });
      expect(night(r, '2027-03-20').reasons.map((x) => x.kind)).toEqual(['gap']);
      // Tonight a gap too (booked yesterday and tomorrow), the ladder at 09:00 is −20: the ladder acts, not −35.
      const n2 = nightsMap('2027-03-09', 80, ['2027-03-09', '2027-03-11']);
      const r2 = planLowering({ ...base, now: { day: '2027-03-10', hour: 9 }, settings: s, nights: n2 });
      expect(night(r2, '2027-03-10')).toMatchObject({ pctBooking: -20 });
      expect(night(r2, '2027-03-10').reasons.map((x) => x.kind)).toEqual(['ladder']);
    });

    it('occupancy adds to the lead time (month −10 + ladder −10 = −20)', () => {
      const r = planLowering({ ...base, now: { day: '2027-03-10', hour: 9 }, settings: withS((s) => (s.gap.enabled = false)), nights: nightsMap('2027-03-09', 80) });
      const n = night(r, '2027-03-13');
      expect(n.pctBooking).toBe(-20);
      expect(n.reasons.map((x) => x.kind)).toEqual(['ladder', 'month']);
    });

    it('pacing ahead of the target raises, within the largest raise', () => {
      const s = withS((x) => {
        x.lead.mode = 'off';
        x.gap.enabled = false;
        x.occupancy.mode = 'pacing';
        x.occupancy.pacing.windows = [{ fromDay: 0, toDay: 9, targetPct: 0 }];
        x.occupancy.pacing.maxUpPct = 20;
        x.limits.maxRaisePct = 8;
      });
      const booked = Array.from({ length: 9 }, (_, i) => addDays('2027-03-10', i));
      const r = planLowering({ ...base, now, settings: s, nights: nightsMap('2027-03-09', 80, booked) });
      const n = night(r, '2027-03-19');
      expect(n).toMatchObject({ status: 'changed', pctBooking: 8, bookingAfter: 108 });
      expect(n.reasons.map((x) => x.kind)).toEqual(['pacing', 'cap']);
    });

    it('never raised when the largest raise is 0', () => {
      const s = withS((x) => {
        x.lead.mode = 'off';
        x.occupancy.mode = 'pacing';
        x.occupancy.pacing.windows = [{ fromDay: 0, toDay: 9, targetPct: 0 }];
        x.limits.maxRaisePct = 0;
      });
      const booked = Array.from({ length: 9 }, (_, i) => addDays('2027-03-10', i));
      const r = planLowering({ ...base, now, settings: s, nights: nightsMap('2027-03-09', 80, booked) });
      expect(night(r, '2027-03-19')).toMatchObject({ status: 'none', pctBooking: 0 });
    });

    it('the minimum price holds (status minimum)', () => {
      const r = planLowering({ ...base, minPrice: 80, now, settings: leadOnly(), nights: nightsMap('2027-03-09', 80) });
      expect(night(r, '2027-03-10')).toMatchObject({ status: 'minimum', pctBooking: -30, bookingAfter: 80 });
    });

    it('a night already under the minimum is left alone (a «lowering» would lift it)', () => {
      const n = nightsMap('2027-03-09', 80, [], { '2027-03-10': { base: 70 } });
      const r = planLowering({ ...base, minPrice: 80, now, settings: leadOnly(), nights: n });
      expect(night(r, '2027-03-10')).toMatchObject({ status: 'none', pctBooking: 0, bookingAfter: 70 });
    });

    it('a channel markup is applied after the percent', () => {
      const r = planLowering({ ...base, markupBooking: 10, markupAirbnb: -5, now, settings: leadOnly(), nights: nightsMap('2027-03-09', 80) });
      expect(night(r, '2027-03-10')).toMatchObject({ bookingBefore: 110, bookingAfter: 77, airbnbBefore: 95, airbnbAfter: 67 });
    });

    it('a price typed by hand keeps its channel; both typed → typed', () => {
      const n = nightsMap('2027-03-09', 80, [], { '2027-03-10': { typedBooking: true }, '2027-03-11': { typedBooking: true, typedAirbnb: true } });
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: n });
      expect(night(r, '2027-03-10')).toMatchObject({ status: 'changed', pctBooking: 0, pctAirbnb: -30 });
      expect(night(r, '2027-03-11')).toMatchObject({ status: 'typed', pctBooking: 0, pctAirbnb: 0 });
    });

    it("Airbnb's own last-minute deal is counted in: −30 limit, deal −10 → RentAI sends −20 to Airbnb", () => {
      const deals = { lastMinutePct: 10, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null };
      const r = planLowering({ ...base, airbnbDeals: deals, now, settings: leadOnly(), nights: nightsMap('2027-03-09', 80) });
      const n = night(r, '2027-03-10');
      expect(n).toMatchObject({ pctBooking: -30, pctAirbnb: -20, airbnbAfter: 80 });
      expect(n.reasons.map((x) => x.kind)).toContain('airbnb_deal');
      // −15 + deal 10 = 25 ≤ 30: untouched
      expect(night(r, '2027-03-11')).toMatchObject({ pctBooking: -15, pctAirbnb: -15 });
    });

    it('a deal as large as the limit: Airbnb gets no lowering at all', () => {
      const deals = { lastMinutePct: 30, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null };
      const r = planLowering({ ...base, airbnbDeals: deals, now, settings: leadOnly(), nights: nightsMap('2027-03-09', 80) });
      expect(night(r, '2027-03-10')).toMatchObject({ pctBooking: -30, pctAirbnb: 0, status: 'changed' });
    });

    it('«Скидка» on Booking counts inside the limit: −30 limit, «Скидка» 10 → we lower Booking by 20 only', () => {
      const n = nightsMap('2027-03-09', 80, [], { '2027-03-10': { offBooking: 10 } });
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: n });
      const x = night(r, '2027-03-10');
      expect(x).toMatchObject({ pctBooking: -20, pctAirbnb: -30 });
      expect(x.reasons).toContainEqual({ kind: 'discount', pct: 10, channel: 'booking' });
    });

    it('on Airbnb «Скидка» and the Airbnb deal add up inside the limit', () => {
      const deals = { lastMinutePct: 10, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null };
      const n = nightsMap('2027-03-09', 80, [], { '2027-03-10': { offAirbnb: 5 } });
      const r = planLowering({ ...base, airbnbDeals: deals, now, settings: leadOnly(), nights: n });
      const x = night(r, '2027-03-10');
      expect(x.pctAirbnb).toBe(-15);
      expect(x.reasons.map((y) => y.kind)).toEqual(['ladder', 'discount', 'airbnb_deal']);
    });

    it('a «Скидка» within what is left changes nothing', () => {
      const n = nightsMap('2027-03-09', 80, [], { '2027-03-13': { offBooking: 10 } });
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: n });
      expect(night(r, '2027-03-13')).toMatchObject({ pctBooking: -10 });
      expect(night(r, '2027-03-13').reasons.map((y) => y.kind)).toEqual(['ladder']);
    });

    it('a «Скидка» as large as the limit: no lowering on that channel', () => {
      const n = nightsMap('2027-03-09', 80, [], { '2027-03-10': { offBooking: 40 } });
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: n });
      expect(night(r, '2027-03-10')).toMatchObject({ pctBooking: 0, pctAirbnb: -30, status: 'changed' });
    });

    it('deals not counted when switched off', () => {
      const deals = { lastMinutePct: 10, lastMinuteDays: 5, earlyBirdPct: null, earlyBirdMonths: null };
      const r = planLowering({ ...base, airbnbDeals: deals, now, settings: leadOnly((s) => (s.limits.countAirbnbDeals = false)), nights: nightsMap('2027-03-09', 80) });
      expect(night(r, '2027-03-10').pctAirbnb).toBe(-30);
    });

    it('a raise is not touched by Airbnb deals', () => {
      const deals = { lastMinutePct: 10, lastMinuteDays: 60, earlyBirdPct: null, earlyBirdMonths: null };
      const s = withS((x) => {
        x.lead.mode = 'off';
        x.gap.enabled = false;
        x.occupancy.mode = 'pacing';
        x.occupancy.pacing.windows = [{ fromDay: 0, toDay: 9, targetPct: 0 }];
      });
      const booked = Array.from({ length: 9 }, (_, i) => addDays('2027-03-10', i));
      const r = planLowering({ ...base, airbnbDeals: deals, now, settings: s, nights: nightsMap('2027-03-09', 80, booked) });
      expect(night(r, '2027-03-19')).toMatchObject({ pctBooking: 10, pctAirbnb: 10 });
    });

    it('everything off: no night moves', () => {
      const s = withS((x) => {
        x.lead.mode = 'off';
        x.occupancy.mode = 'off';
        x.gap.enabled = false;
      });
      const r = planLowering({ ...base, now, settings: s, nights: nightsMap('2027-03-09', 80, ['2027-03-12', '2027-03-14']) });
      expect(r.nights.every((n) => n.pctBooking === 0 && n.pctAirbnb === 0)).toBe(true);
      expect(wantedOf(r.nights).size).toBe(0);
    });

    it('a missing night in the input counts as free without a price', () => {
      const r = planLowering({ ...base, now, settings: leadOnly(), nights: new Map() });
      expect(r.nights.every((n) => n.status === 'no_base')).toBe(true);
    });
  });

  describe('diffLowering / wantedOf', () => {
    it('sets new and changed nights, clears the ones no longer wanted, never touches the past', () => {
      const current = new Map([
        ['2027-03-09', { b: -10, a: -10 }],
        ['2027-03-10', { b: -10, a: -10 }],
        ['2027-03-11', { b: -5, a: -5 }],
        ['2027-03-12', { b: -5, a: -5 }],
      ]);
      const wanted = new Map([
        ['2027-03-10', { b: -10, a: -10 }], // same
        ['2027-03-11', { b: -15, a: -10 }], // changed
        ['2027-03-13', { b: -5, a: -5 }], // new
        ['2027-03-08', { b: -5, a: -5 }], // past
      ]);
      const { set, clear } = diffLowering(current, wanted, '2027-03-10');
      expect([...set.keys()]).toEqual(['2027-03-11', '2027-03-13']);
      expect(clear).toEqual(['2027-03-12']);
    });
    it('only an Airbnb change is a change', () => {
      const { set } = diffLowering(new Map([['2027-03-10', { b: -10, a: -10 }]]), new Map([['2027-03-10', { b: -10, a: -5 }]]), '2027-03-10');
      expect(set.size).toBe(1);
    });
  });

  describe('normalizeLowering', () => {
    it('garbage → null (treated as off)', () => {
      expect(normalizeLowering(null)).toBeNull();
      expect(normalizeLowering('x')).toBeNull();
    });
    it('a partial row is completed with the defaults', () => {
      const r = normalizeLowering({ limits: { maxDiscountPct: 25 } });
      expect(r!.limits).toEqual({ ...D.limits, maxDiscountPct: 25 });
      expect(r!.lead).toEqual(D.lead);
    });
    it('a row that no longer passes the check → null, never someone else\'s numbers', () => {
      expect(normalizeLowering({ limits: { maxDiscountPct: 500 } })).toBeNull();
    });
    it('the ladder comes back in order', () => {
      const r = normalizeLowering({ lead: { mode: 'ladder', ladder: [{ kind: 'hour', hour: 8, pct: 5 }, { kind: 'days', days: 2, pct: 5 }] } });
      expect(r!.lead.ladder.map((s) => s.kind)).toEqual(['days', 'hour']);
    });
  });
});
