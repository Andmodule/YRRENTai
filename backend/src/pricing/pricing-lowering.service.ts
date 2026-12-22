import { createHash } from 'crypto';
import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, LessThan, MoreThanOrEqual, QueryFailedError, Repository } from 'typeorm';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { BookingEntity } from '../booking/entities/booking.entity';
import type { PropertyEntity } from '../property/entities/property.entity';
import { PropertyService } from '../property/property.service';
import { CalendarDatesService } from '../calendar-dates/calendar-dates.service';
import { AIRBNB_OWN_PRICES_CHANGED, type AirbnbOwnPricesChanged } from '../airbnb/airbnb-own-price.service';
import { PricingConfig } from './pricing-config';
import { PricingService } from './pricing.service';
import { PricingBasePriceService } from './pricing-base-price.service';
import { zonedDayHour } from './autoprice.util';
import {
  DEFAULT_LOWERING_SETTINGS,
  addDays,
  daysBetween,
  diffLowering,
  loweringProblem,
  normalizeLowering,
  planLowering,
  sortLadder,
  wantedOf,
  type AirbnbDealsInput,
  type LocalNow,
  type LoweringNight,
  type LoweringNightInput,
  type LoweringSettings,
  type OccupancyInfo,
} from './lowering.util';
import { FREE_BOOKING_STATUSES, ymdInTz } from './pricing-occupancy.util';
import { PropertyAirbnbDealsEntity } from './entities/property-airbnb-deals.entity';
import { PropertyAutoPriceEntity } from './entities/pricing-auto-price.entity';
import { discountPctByNight } from './discount.util';
import {
  PricingLoweringRunEntity,
  PricingLoweringSettingsEntity,
  PropertyLoweringPriceEntity,
  type LoweringRunResult,
} from './entities/pricing-lowering.entity';

/** Bookings are stored as an instant near noon of the property day; widen the query like the calendar does. */
const TZ_SLACK_MS = 14 * 60 * 60 * 1000;
const JOURNAL_DAYS = 90;
const JOURNAL_SHOWN = 40;
/** Refusals in a row after which a night is tried once a day only. */
const FAIL_LIMIT = 3;
/** Local hour of the daily full check against Booking, and how many hours it may still run after it. */
const RECONCILE_HOUR = 3;
const RECONCILE_WINDOW_H = 3;
/** Longest pause of a property after runs that failed as a whole. */
const PAUSE_MAX_MS = 4 * 3_600_000;
/** Pauses in a row after which «every range refused» counts against the nights. */
const PAUSES_BEFORE_COUNTING = 2;

export type LoweringBlock = 'DATES_OFF' | 'NOT_ON_BOOKING' | 'NOT_IN_PILOT' | null;
type Pcts = { b: number; a: number };

export type LoweringRow = {
  propertyId: string;
  name: string;
  /** Why the lowering leaves the property alone; null = it works on it. */
  block: LoweringBlock;
  /** The local day and hour the plan is for. */
  at: LocalNow;
  timeZone: string;
  minPrice: number | null;
  markup: { booking: number; airbnb: number };
  /** Airbnb's own deals counted in (null = none known). */
  airbnbDeals: AirbnbDealsInput;
  nights: LoweringNight[];
  occupancy: OccupancyInfo[];
  /** Nights the next run changes (new or other percents) and takes off. */
  toSet: number;
  toClear: string[];
};

export type LoweringRunView = {
  id: string;
  propertyId: string;
  propertyName: string;
  runAt: string;
  dryRun: boolean;
  nights: PricingLoweringRunEntity['nights'];
  result: LoweringRunResult;
};

export type LoweringSettingsView = {
  enabled: boolean;
  settings: LoweringSettings;
  isDefault: boolean;
  /** The saved row no longer passes the check: off until saved again. */
  broken?: boolean;
};

export type LoweringOverview = {
  /** «Только показывать»: nothing is stored or sent, the journal says what would be. */
  dryRun: boolean;
  /** «Автоцены» is on too: while the lowering really sends, it takes its place. */
  replacesAutoPrice: boolean;
  /** Airbnb gets RentAI's own price (else Airbnb follows the Booking price). */
  airbnbOwnPrice: boolean;
  /**
   * Not really sending, yet nights still carry a percent it stored while it did: those prices may still be on the
   * channels. Back to the standard: send live with the switch off, or «Отправить в Booking» for those nights.
   */
  leftovers: number;
  defaults: LoweringSettings;
  saved: LoweringSettingsView;
  properties: LoweringRow[];
  runs: LoweringRunView[];
};

export type LoweringSettingsInput = { enabled: boolean; settings: LoweringSettings };

function planKeyOf(wanted: ReadonlyMap<string, Pcts>): string {
  const flat = [...wanted].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, p]) => `${d}:${p.b}:${p.a}`).join(',');
  return createHash('sha1').update(flat).digest('hex');
}

function settingsKey(v: { enabled: boolean; settings: LoweringSettings }): string {
  return JSON.stringify([v.enabled, { ...v.settings, lead: { ...v.settings.lead, ladder: sortLadder(v.settings.lead.ladder) } }]);
}

/**
 * «Цены → Снижение цены» (ZODOMUS_PROMOTIONS_LOWERING_ENABLED, off by default; needs «Базовая цена», «Открыть /
 * закрыть даты» and the migration 1779500000000-pricing-lowering).
 *
 * Every half hour, for every property of the pilot list, the plan of lowering.util.ts is made for the property's local day
 * and hour: lead-time steps (days, then hours of the arrival day) or a smooth slide, occupancy against targets (down or
 * up) or the month check, gaps between bookings — within the largest discount and the minimum price. Only nights whose
 * percent changed go out: Booking through the same runs as «Отправить в Booking», Airbnb through its own price.
 * Nights Booking did not take keep their Booking percent and go again the next run (see runOne). In «Только показывать» (the default) nothing
 * is stored or sent; the journal gets a row when what it would do changes.
 */
@Injectable()
export class PricingLoweringService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PricingLoweringService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastRunHourKey: string | null = null;
  private lastCleanupDay: string | null = null;
  private running = false;
  private readonly pending = new Set<string>();
  /** Property → local day of its last full check against Booking (see runOne). */
  private readonly reconciledDay = new Map<string, string>();
  /** `${propertyId}|${night}` → refusals in a row of the same Booking percent, and when it may go again (ms). */
  private readonly failures = new Map<string, { count: number; next: number; target: number }>();
  /** Property → runs failed as a whole in a row and until when it pauses (ms). */
  private readonly paused = new Map<string, { count: number; until: number }>();
  /** Property → nights whose Booking outcome is unknown: sent again until Booking is seen to take them. */
  private readonly doubtful = new Map<string, Set<string>>();
  /** Owners whose broken settings were already logged. */
  private readonly brokenLogged = new Set<string>();

  constructor(
    private readonly cfg: PricingConfig,
    private readonly pricing: PricingService,
    private readonly basePrice: PricingBasePriceService,
    private readonly dates: CalendarDatesService,
    private readonly propertyService: PropertyService,
    private readonly dataSource: DataSource,
    @InjectRepository(PricingLoweringSettingsEntity)
    private readonly settingsRepo: Repository<PricingLoweringSettingsEntity>,
    @InjectRepository(PropertyLoweringPriceEntity)
    private readonly pricesRepo: Repository<PropertyLoweringPriceEntity>,
    @InjectRepository(PricingLoweringRunEntity)
    private readonly runRepo: Repository<PricingLoweringRunEntity>,
    @InjectRepository(BookingEntity)
    private readonly bookingRepo: Repository<BookingEntity>,
    @InjectRepository(PropertyAirbnbDealsEntity)
    private readonly dealsRepo: Repository<PropertyAirbnbDealsEntity>,
    @InjectRepository(PropertyAutoPriceEntity)
    private readonly autoRepo: Repository<PropertyAutoPriceEntity>,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  onModuleInit(): void {
    if (!this.cfg.flags.lowering) return;
    this.logger.log(`Price lowering ENABLED — every 30 min, dryRun=${this.dryRun}`);
    this.timer = setInterval(() => void this.tick(), 60_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get dryRun(): boolean {
    return !this.cfg.loweringLive;
  }

  private assertOn(): void {
    this.pricing.assertEnabled();
    if (!this.cfg.flags.lowering) {
      throw new ServiceUnavailableException('Снижение цены выключено (ZODOMUS_PROMOTIONS_LOWERING_ENABLED=false)');
    }
  }

  private async tables<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (e instanceof QueryFailedError && (e as { driverError?: { code?: string } }).driverError?.code === '42P01') {
        throw new ServiceUnavailableException('Таблицы снижения цены не созданы: запустите SQL миграции 1779500000000-pricing-lowering');
      }
      throw e;
    }
  }

  /** The property's own zone; an empty or unknown one falls back to the zone of «Автоцены» (Warsaw). */
  private zoneOf(property: PropertyEntity): string {
    const tz = property.timezone?.trim();
    if (tz) {
      try {
        new Intl.DateTimeFormat('en-CA', { timeZone: tz });
        return tz;
      } catch {
        /* falls back */
      }
    }
    return this.cfg.flags.autoPriceTimeZone;
  }

  // ─── settings ──────────────────────────────────────────────────────────────

  async settingsOf(ownerId: string): Promise<LoweringSettingsView> {
    const row = await this.tables(() => this.settingsRepo.findOne({ where: { ownerId } }));
    if (!row) return { enabled: false, settings: DEFAULT_LOWERING_SETTINGS, isDefault: true };
    const settings = normalizeLowering(row.settings);
    if (!settings) {
      // Saved under other limits: switched off (prices back to the standard) until saved again.
      if (!this.brokenLogged.has(ownerId)) this.logger.warn(`price lowering settings of owner ${ownerId} no longer valid — treated as off`);
      this.brokenLogged.add(ownerId);
      return { enabled: false, settings: DEFAULT_LOWERING_SETTINGS, isDefault: false, broken: true };
    }
    return { enabled: row.enabled, settings, isDefault: false };
  }

  async saveSettings(user: JwtPayload, input: LoweringSettingsInput): Promise<LoweringOverview> {
    this.assertOn();
    const problem = loweringProblem(input.settings);
    if (problem) throw new BadRequestException(problem);
    const { ownerId } = await this.pricing.actor(user);
    const before = await this.settingsOf(ownerId);
    const settings = { ...input.settings, lead: { ...input.settings.lead, ladder: sortLadder(input.settings.lead.ladder) } };
    await this.tables(() => this.settingsRepo.upsert({ ownerId, enabled: input.enabled, settings }, ['ownerId']));
    this.brokenLogged.delete(ownerId);
    // A new decision is tried at once: no night of this owner waits from earlier refusals or pauses.
    for (const p of await this.propertyService.findAllByOwner(ownerId).catch(() => [] as PropertyEntity[])) {
      this.paused.delete(p.id);
      for (const k of [...this.failures.keys()]) if (k.startsWith(`${p.id}|`)) this.failures.delete(k);
      // Doubtful nights stay doubtful: they go with the run that follows.
    }
    // Live: a change (switching off above all — prices back to the standard) acts at once, in the background.
    if (!this.dryRun && settingsKey(before) !== settingsKey({ enabled: input.enabled, settings })) this.runNow(ownerId);
    return this.overview(user);
  }

  // ─── what the lowering does ───────────────────────────────────────────────

  private blockOf(property: PropertyEntity): LoweringBlock {
    const block = this.basePrice.bookingSendBlock(property);
    return block === 'DRY_RUN' ? null : block;
  }

  private async bookedSet(property: PropertyEntity, tz: string, from: string, to: string): Promise<Set<string>> {
    const rows = await this.bookingRepo
      .createQueryBuilder('b')
      .select(['b.id', 'b.checkIn', 'b.checkOut'])
      .where('b.propertyId = :id', { id: property.id })
      .andWhere('b.checkIn < :end', { end: new Date(Date.parse(`${addDays(to, 1)}T00:00:00.000Z`) + TZ_SLACK_MS) })
      .andWhere('b.checkOut > :start', { start: new Date(Date.parse(`${from}T00:00:00.000Z`) - TZ_SLACK_MS) })
      .andWhere('b.status NOT IN (:...free)', { free: [...FREE_BOOKING_STATUSES] })
      .getMany();
    const taken = new Set<string>();
    for (const b of rows) {
      const ci = ymdInTz(b.checkIn, tz);
      const co = ymdInTz(b.checkOut, tz);
      for (let d = ci < from ? from : ci, i = 0; d < co && d <= to && i < 400; d = addDays(d, 1), i++) taken.add(d);
    }
    return taken;
  }

  /** Airbnb's own deals as typed or read; none when unknown or the table is missing. */
  private async dealsOf(propertyId: string): Promise<AirbnbDealsInput> {
    try {
      const r = await this.dealsRepo.findOne({ where: { propertyId } });
      return r ? { lastMinutePct: r.lastMinutePct, lastMinuteDays: r.lastMinuteDays, earlyBirdPct: r.earlyBirdPct, earlyBirdMonths: r.earlyBirdMonths } : null;
    } catch (e) {
      this.logger.warn(`Airbnb deals of ${propertyId} unreadable: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /**
   * The plan for the property at `at` (its local day and hour; default now) and what the next run would change
   * against the stored percents. Reads RentAI only.
   */
  async compute(
    property: PropertyEntity,
    saved: LoweringSettingsView,
    at?: LocalNow,
    now: Date = new Date(),
  ): Promise<{ row: LoweringRow; set: Map<string, Pcts>; clear: string[]; current: Map<string, Pcts>; wanted: Map<string, Pcts> }> {
    const block = this.blockOf(property);
    const tz = this.zoneOf(property);
    const local = at ?? zonedDayHour(now, tz);
    const today = zonedDayHour(now, tz).day;
    const s = saved.settings;
    const stored = await this.pricesRepo.find({ where: { propertyId: property.id } });
    const current = new Map(stored.filter((r) => r.date >= today).map((r) => [r.date, { b: r.pctBooking, a: r.pctAirbnb }]));
    const horizonEnd = addDays(local.day, s.limits.horizonDays);
    // Nights read: the day before (gaps), the horizon, a gap's tail, the rest of the last month (month check).
    const monthEnd = addDays(`${addDays(`${horizonEnd.slice(0, 7)}-01`, 32).slice(0, 7)}-01`, -1);
    const gapTail = addDays(horizonEnd, s.gap.maxNights + 1);
    const from = addDays(local.day, -1);
    const to = monthEnd > gapTail ? monthEnd : gapTail;
    const [booked, source, markupB, markupA, min, deals, spans] = await Promise.all([
      this.bookedSet(property, tz, from, to),
      this.basePrice.nightsSource(property.id, from, to),
      this.basePrice.bookingMarkup(property.id),
      this.basePrice.airbnbMarkup(property.id),
      this.dates.minPriceOf(property.id),
      s.limits.countAirbnbDeals ? this.dealsOf(property.id) : Promise.resolve(null),
      this.basePrice.discountSpans(property.id, from, to),
    ]);
    const offB = discountPctByNight(spans, 'booking', from, to, addDays);
    const offA = discountPctByNight(spans, 'airbnb', from, to, addDays);
    const nights = new Map<string, LoweringNightInput>();
    for (let d = from; d <= to; d = addDays(d, 1)) {
      nights.set(d, {
        date: d,
        booked: booked.has(d),
        base: source.base.get(d) ?? null,
        typedBooking: source.typed.has(d),
        typedAirbnb: source.typedAirbnb.has(d),
        offBooking: offB.get(d) ?? 0,
        offAirbnb: offA.get(d) ?? 0,
      });
    }
    const plan = planLowering({ now: local, settings: s, nights, markupBooking: markupB, markupAirbnb: markupA, minPrice: min, airbnbDeals: deals });
    // Off, or out of the pilot: whatever it put on goes back to the standard price.
    const wanted = saved.enabled && !block ? wantedOf(plan.nights) : new Map<string, Pcts>();
    const { set, clear } = diffLowering(current, wanted, today);
    return {
      row: {
        propertyId: property.id,
        name: property.name,
        block,
        at: local,
        timeZone: tz,
        minPrice: min,
        markup: { booking: markupB, airbnb: markupA },
        airbnbDeals: deals,
        nights: plan.nights,
        occupancy: plan.occupancy,
        toSet: set.size,
        toClear: clear,
      },
      set,
      clear,
      current,
      wanted,
    };
  }

  // ─── page ──────────────────────────────────────────────────────────────────

  /**
   * `at` («как будет в этот день и час») only changes the plan shown; `draft` — settings not saved yet, shown as if
   * switched on («предпросмотр»). Nothing is run or stored.
   */
  async overview(user: JwtPayload, at?: LocalNow, draft?: LoweringSettings): Promise<LoweringOverview> {
    this.assertOn();
    if (draft) {
      const problem = loweringProblem(draft);
      if (problem) throw new BadRequestException(problem);
    }
    const { ownerId } = await this.pricing.actor(user);
    const saved = await this.settingsOf(ownerId);
    const used: LoweringSettingsView = draft ? { enabled: true, settings: draft, isDefault: false } : saved;
    const properties = await this.propertyService.findAllByOwner(ownerId);
    const rows = await this.tables(() =>
      Promise.all(
        properties.map(async (p): Promise<LoweringRow> => {
          if (this.blockOf(p)) {
            return {
              propertyId: p.id,
              name: p.name,
              block: this.blockOf(p),
              at: at ?? zonedDayHour(new Date(), this.zoneOf(p)),
              timeZone: this.zoneOf(p),
              minPrice: null,
              markup: { booking: 0, airbnb: 0 },
              airbnbDeals: null,
              nights: [],
              occupancy: [],
              toSet: 0,
              toClear: [],
            };
          }
          if (at) {
            const today = zonedDayHour(new Date(), this.zoneOf(p)).day;
            const ahead = daysBetween(today, at.day);
            if (ahead < 0 || ahead > 60) throw new BadRequestException('День предпросмотра: сегодня или до 60 дней вперёд');
          }
          return (await this.compute(p, used, at)).row;
        }),
      ),
    );
    const names = new Map(properties.map((p) => [p.id, p.name]));
    let leftovers = 0;
    if (this.dryRun && properties.length) {
      const todayOf = new Map(properties.map((p) => [p.id, zonedDayHour(new Date(), this.zoneOf(p)).day]));
      const rows = await this.pricesRepo
        .find({ where: { propertyId: In(properties.map((p) => p.id)) }, select: { propertyId: true, date: true } })
        .catch(() => [] as PropertyLoweringPriceEntity[]);
      leftovers = rows.filter((r) => r.date >= (todayOf.get(r.propertyId) ?? r.date)).length;
    }
    const runs = properties.length
      ? await this.tables(() =>
          this.runRepo.find({ where: { propertyId: In(properties.map((p) => p.id)) }, order: { runAt: 'DESC' }, take: JOURNAL_SHOWN }),
        )
      : [];
    return {
      dryRun: this.dryRun,
      replacesAutoPrice: this.cfg.flags.autoPrice,
      leftovers,
      airbnbOwnPrice: ['true', '1', 'yes'].includes(String(process.env.ZODOMUS_AIRBNB_PRICE_FROM_BASE ?? '').trim().toLowerCase()),
      defaults: DEFAULT_LOWERING_SETTINGS,
      saved,
      properties: rows.sort((a, b) => Number(a.block != null) - Number(b.block != null)),
      runs: runs.map((r) => ({
        id: r.id,
        propertyId: r.propertyId,
        propertyName: names.get(r.propertyId) ?? '',
        runAt: r.runAt.toISOString(),
        dryRun: r.dryRun,
        nights: r.nights,
        result: r.result,
      })),
    };
  }

  // ─── hourly run ────────────────────────────────────────────────────────────

  /**
   * Every half hour (a restart runs it at once): an hour step is reached within 30 minutes also in zones with a
   * half-hour offset. A run that changes nothing only reads RentAI.
   */
  async tick(now: Date = new Date()): Promise<void> {
    if (!this.cfg.flags.lowering || this.running) return;
    const key = `${now.toISOString().slice(0, 13)}:${now.getUTCMinutes() < 30 ? 0 : 30}`;
    if (this.lastRunHourKey === key) return;
    this.lastRunHourKey = key;
    try {
      await this.runAll(now);
    } catch (e) {
      this.logger.error(`price lowering run failed: ${e instanceof Error ? e.stack : String(e)}`);
    }
  }

  runNow(ownerId: string): void {
    this.pending.add(ownerId);
    if (this.running) return;
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.size) {
        const ownerId = this.pending.values().next().value as string;
        this.pending.delete(ownerId);
        await this.runOwner(ownerId, new Date());
      }
    } finally {
      this.running = false;
    }
  }

  async runAll(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let owners: PricingLoweringSettingsEntity[];
      try {
        owners = await this.settingsRepo.find();
      } catch (e) {
        this.logger.error(`price lowering: settings unreadable (migration 1779500000000 not run?): ${String(e)}`);
        return;
      }
      const ownerIds = new Set(owners.map((r) => r.ownerId));
      // Really sending: «Автоцены» stand aside for everyone, so owners without lowering settings are run too
      // (switched off) — their «Автоцены» nights are taken over and sent back at the standard price.
      if (!this.dryRun) for (const id of await this.autoPriceOwners(now)) ownerIds.add(id);
      for (const id of ownerIds) await this.runOwner(id, now);
      const day = now.toISOString().slice(0, 10);
      if (this.lastCleanupDay !== day) {
        this.lastCleanupDay = day;
        for (const k of [...this.failures.keys()]) if (k.slice(-10) < addDays(day, -1)) this.failures.delete(k);
        for (const [id, nights] of this.doubtful) {
          for (const d of [...nights]) if (d < addDays(day, -1)) nights.delete(d);
          if (!nights.size) this.doubtful.delete(id);
        }
        await this.runRepo.delete({ runAt: LessThan(new Date(now.getTime() - JOURNAL_DAYS * 86_400_000)) });
        // Nights long past keep nothing to say.
        await this.pricesRepo.delete({ date: LessThan(addDays(day, -2)) });
      }
    } finally {
      this.running = false;
    }
    if (this.pending.size) await this.drain();
  }

  private async runOwner(ownerId: string, now: Date): Promise<void> {
    try {
      const saved = await this.settingsOf(ownerId);
      for (const p of await this.propertyService.findAllByOwner(ownerId)) {
        try {
          await this.runOne(p, saved, now);
        } catch (e) {
          this.logger.error(`price lowering property=${p.id} failed: ${e instanceof Error ? e.stack : String(e)}`);
        }
      }
    } catch (e) {
      this.logger.error(`price lowering owner=${ownerId} failed: ${e instanceof Error ? e.stack : String(e)}`);
    }
  }

  /**
   * One property: plan, send to Booking, store what Booking took, tell Airbnb, write the journal.
   *
   * Normally only nights whose percent changed go out. A full check - every night that carries a percent, plus the
   * nights «Автоцены» left an adjustment on - runs once a local day from RECONCILE_HOUR, and at once whenever
   * «Автоцены» nights are waiting to be taken over: the run compares with Booking and writes only the difference, so
   * prices undone by a manual send or a failed run are made good.
   *
   * A night Booking refused or read back differently keeps its Booking percent and goes again; after FAIL_LIMIT
   * refusals of the same percent - once a day (a new percent goes at once). Every night whose outcome is unknown
   * goes again in the next runs even when its percent did not change, until Booking is seen to take it. Zodomus not reached at all (a throw, a job
   * with every range refused) counts against the property, not its nights: it pauses 1 h, 2 h, then
   * PAUSE_MAX_MS. The Airbnb part of a night never waits for Booking, a pause included.
   */
  async runOne(property: PropertyEntity, saved: LoweringSettingsView, now: Date = new Date()): Promise<void> {
    const block = this.blockOf(property);
    // Out of the pilot with nothing stored: no reads at all.
    if (block) {
      const left = await this.pricesRepo.count({ where: { propertyId: property.id } });
      if (left === 0) return;
    }
    const nowMs = now.getTime();
    const paused = this.paused.get(property.id);
    /** Paused after Zodomus was not reached: Booking is not asked, the Airbnb parts still go. */
    const pausedNow = !this.dryRun && !block && !!paused && paused.until > nowMs;
    const { row, set, clear, current, wanted } = await this.compute(property, saved, undefined, now);
    const dryRun = this.dryRun;
    const planKey = planKeyOf(wanted);
    const result: LoweringRunResult = { changed: set.size, cleared: clear.length, sent: null, failed: 0, mismatched: 0 };

    if (dryRun) {
      // Nothing is stored: a row only when what it would do differs from the last row.
      const last = await this.runRepo.findOne({ where: { propertyId: property.id }, order: { runAt: 'DESC' } });
      if (last ? last.planKey === planKey && last.dryRun : wanted.size === 0) return;
      await this.journal(property.id, true, planKey, row.nights.filter((n) => wanted.has(n.date)), [], result);
      return;
    }

    if (block) {
      if (set.size === 0 && clear.length === 0) return;
      // Left the pilot: its percents are only taken off in RentAI — the channels are not written for it any more.
      try {
        await this.pricesRepo.delete({ propertyId: property.id, date: In(clear) });
        result.error = block;
      } catch (e) {
        result.error = e instanceof Error ? e.message : String(e);
      }
      await this.journal(property.id, false, planKey, [], clear, result);
      return;
    }

    const today = row.at.day;
    const extra = await this.autoPriceLeftovers(property.id, today);
    const next = new Map(current);
    for (const d of clear) next.delete(d);
    for (const [d, p] of set) next.set(d, p);
    const touched = [...new Set([...set.keys(), ...clear])].sort();
    const bOf = (m: ReadonlyMap<string, { b: number; a: number }>, d: string) => m.get(d)?.b ?? 0;
    const aOf = (m: ReadonlyMap<string, { b: number; a: number }>, d: string) => m.get(d)?.a ?? 0;
    const changedB = new Set(touched.filter((d) => bOf(current, d) !== bOf(next, d)));
    // A night Booking refused FAIL_LIMIT times for the same price waits; a new price for it (a new decision,
    // the standard included) goes at once.
    const isWaiting = (d: string) => {
      const f = this.failures.get(`${property.id}|${d}`);
      return !!f && f.next > nowMs && f.target === bOf(next, d);
    };
    // The daily check: in the RECONCILE_HOUR window, once a local day (a busy or paused run tries again within it).
    const daily =
      row.at.hour >= RECONCILE_HOUR && row.at.hour < RECONCILE_HOUR + RECONCILE_WINDOW_H && this.reconciledDay.get(property.id) !== today;
    // Nights whose Booking outcome is unknown (refused, read back differently, not reached): sent again even when
    // their percent did not change (back at the standard included), until Booking is seen to show it.
    const doubtful = [...(this.doubtful.get(property.id) ?? [])].filter((d) => d >= today && !isWaiting(d));
    // «Автоцены» nights to take over: at once, unless all of them wait.
    const full = !pausedNow && (daily || extra.some((d) => !isWaiting(d)));
    const candidates = pausedNow
      ? []
      : full
        ? [...new Set([...changedB, ...[...next].filter(([, p]) => p.b !== 0).map(([d]) => d), ...extra, ...doubtful])].filter(
            (d) => d >= today,
          )
        : [...new Set([...changedB, ...doubtful])];
    const waiting = new Set(candidates.filter(isWaiting));
    const bookingDates = candidates.filter((d) => !waiting.has(d)).sort();
    if (!full && set.size === 0 && clear.length === 0 && bookingDates.length === 0) return;

    /** Refused by Booking (its range failed, or read back differently): counted against the night. */
    const failed = new Set<string>();
    /** Not sent, through no fault of the night (the job stopped before it): goes again, not counted. */
    const notSent = new Set<string>();
    let reached = true;
    /** Zodomus not reachable at all (a throw, or a job that failed with nothing to say per range): the property pauses. */
    let whole = false;
    const onBooking = new Set<string>();
    try {
      if (bookingDates.length) {
        const auto = new Map([...next].filter(([, p]) => p.b !== 0).map(([d, p]) => [d, p.b]));
        const all = await this.basePrice.bookingTargets(property.id, bookingDates[0]!, bookingDates[bookingDates.length - 1]!, auto);
        const want = new Set(bookingDates);
        const res = await this.dates.runPricesAuto(property.id, new Map([...all].filter(([d]) => want.has(d))));
        if (!res) {
          // Another run of the property is going: nothing counted, the Booking part goes again.
          result.error = 'BUSY';
          reached = false;
        } else {
          result.sent = res.ranges.length;
          const job = res.job;
          if (job) {
            result.mismatched = job.verify?.mismatched.length ?? 0;
            if (job.state === 'failed' || job.state === 'stopped') result.error = `JOB_${job.state.toUpperCase()}`;
            const inRange = (d: string, r: { dateFrom: string; dateToExclusive: string }) => d >= r.dateFrom && d < r.dateToExclusive;
            if (job.sent === 0 && job.failed.length >= 2 && (paused?.count ?? 0) < PAUSES_BEFORE_COUNTING) {
              // Every range refused: Zodomus is failing, not the nights - the property pauses, nothing is counted.
              // After PAUSES_BEFORE_COUNTING such pauses in a row it is the nights (Booking refuses them): counted.
              whole = true;
              for (const d of bookingDates) notSent.add(d);
            } else {
              // Ranges go in order and a stop ends the loop: the first sent + failed ones were tried, the rest not.
              const tried = res.ranges.slice(0, job.sent + job.failed.length);
              const untried = res.ranges.slice(job.sent + job.failed.length);
              for (const f of job.failed) for (const d of bookingDates) if (inRange(d, f)) failed.add(d);
              // Read back differently: not taken either.
              for (const d of job.verify?.mismatched ?? []) if (want.has(d)) failed.add(d);
              for (const d of bookingDates) if (!failed.has(d) && untried.some((r) => inRange(d, r)) && !tried.some((r) => inRange(d, r))) notSent.add(d);
            }
          }
          for (const c of res.plan?.changes ?? []) if (!failed.has(c.date) && !notSent.has(c.date)) onBooking.add(c.date);
        }
      } else {
        result.sent = 0;
      }
    } catch (e) {
      result.error = e instanceof Error ? e.message : String(e);
      reached = false;
      whole = true;
      this.logger.warn(`price lowering property=${property.id} failed: ${result.error}`);
    }
    result.failed = failed.size;
    const taken = (d: string) => reached && !whole && bookingDates.includes(d) && !failed.has(d) && !notSent.has(d);
    // What Booking shows is unknown for nights that went out and were not seen taken: remembered until they are.
    if (bookingDates.length) {
      const set0 = this.doubtful.get(property.id) ?? new Set<string>();
      for (const d of bookingDates) {
        if (taken(d)) set0.delete(d);
        else if (reached || whole) set0.add(d);
      }
      if (set0.size) this.doubtful.set(property.id, set0);
      else this.doubtful.delete(property.id);
    }

    if (whole) {
      const count = (paused?.count ?? 0) + 1;
      this.paused.set(property.id, { count, until: nowMs + Math.min(PAUSE_MAX_MS, 3_600_000 * 2 ** (count - 1)) });
    } else if (reached && bookingDates.length) {
      // Only a run that asked Booking says anything about the pause or the nights.
      this.paused.delete(property.id);
      // Only a night's own answer counts against it, for the price it was refused.
      for (const d of bookingDates) {
        const key = `${property.id}|${d}`;
        if (failed.has(d)) {
          const before = this.failures.get(key);
          const target = bOf(next, d);
          const count = before && before.target === target ? before.count + 1 : 1;
          this.failures.set(key, { count, next: count >= FAIL_LIMIT ? nowMs + 86_400_000 : 0, target });
        } else if (!notSent.has(d)) {
          this.failures.delete(key);
        }
      }
    }

    // What RentAI stores: a night whose Booking part was not taken (refused, not sent, waiting, Zodomus not reached)
    // keeps its Booking percent as it was - that is what Booking shows - and a later run sends it again. Its Airbnb
    // part goes on: Airbnb is independent of Booking.
    const setOk = new Map<string, { b: number; a: number }>();
    const clearOk: string[] = [];
    for (const d of touched) {
      const p = changedB.has(d) && !taken(d) ? { b: bOf(current, d), a: aOf(next, d) } : next.get(d);
      if (!p || (p.b === 0 && p.a === 0)) {
        if (current.has(d)) clearOk.push(d);
      } else if (bOf(current, d) !== p.b || aOf(current, d) !== p.a) {
        setOk.set(d, p);
      }
    }
    let takenOver: string[] = [];
    try {
      await this.store(property.id, setOk, clearOk);
      // The day counts as checked only when every night was tried.
      if (full && reached && !whole && notSent.size === 0) {
        this.reconciledDay.set(property.id, today);
        takenOver = extra.filter(taken);
        if (takenOver.length) await this.autoRepo.delete({ propertyId: property.id, date: In(takenOver) });
      }
      // Airbnb: nights whose Airbnb percent changed, and nights Booking was corrected on (Airbnb was likely off the
      // same way). A full check that found nothing to correct asks Airbnb nothing.
      const airbnbDates = [
        ...new Set([...[...setOk.keys(), ...clearOk].filter((d) => aOf(current, d) !== (setOk.get(d)?.a ?? 0)), ...onBooking]),
      ]
        .filter((d) => d >= today)
        .sort();
      if (airbnbDates.length) this.airbnbChanged(property.id, airbnbDates[0]!, airbnbDates[airbnbDates.length - 1]!);
    } catch (e) {
      result.error = e instanceof Error ? e.message : String(e);
      this.logger.warn(`price lowering property=${property.id}: not stored — ${result.error}`);
    }
    // Quiet only when nothing changed anywhere and nothing went wrong (a check with nothing to correct, nights waiting).
    const stored = setOk.size + clearOk.length;
    // Counted by what was done: a night whose Booking part was not taken is «held».
    result.changed = setOk.size;
    result.cleared = clearOk.length;
    const held = touched.filter((d) => changedB.has(d) && !taken(d)).length;
    if (held) result.held = held;
    if (stored === 0 && onBooking.size === 0 && takenOver.length === 0 && failed.size === 0 && !result.error) return;
    // The journal says what was done: the nights stored, not the plan.
    await this.journal(
      property.id,
      false,
      planKey,
      row.nights.filter((n) => setOk.has(n.date)),
      clearOk,
      result,
    );
  }

  /** Owners of properties that still carry «Автоцены» adjustments. */
  private async autoPriceOwners(now: Date): Promise<string[]> {
    try {
      const rows = await this.autoRepo
        .createQueryBuilder('a')
        .select('DISTINCT a.propertyId', 'propertyId')
        .where('a.date >= :d', { d: addDays(now.toISOString().slice(0, 10), -1) })
        .getRawMany<{ propertyId: string }>();
      const out = new Set<string>();
      for (const r of rows) {
        const owner = await this.propertyService.getOwnerIdByPropertyId(r.propertyId);
        if (owner) out.add(owner);
      }
      return [...out];
    } catch (e) {
      this.logger.warn(`price lowering: «Автоцены» owners unreadable — ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }

  /** Nights «Автоцены» left an adjustment on (it stands aside while this sends): taken over and sent at our price. */
  private async autoPriceLeftovers(propertyId: string, today: string): Promise<string[]> {
    try {
      return (await this.autoRepo.find({ where: { propertyId, date: MoreThanOrEqual(today) } })).map((r) => r.date);
    } catch {
      return [];
    }
  }

  private airbnbChanged(propertyId: string, from: string, to: string): void {
    const e: AirbnbOwnPricesChanged = { propertyId, from, to };
    try {
      this.events?.emit(AIRBNB_OWN_PRICES_CHANGED, e);
    } catch (err) {
      this.logger.warn(`Airbnb price event for ${propertyId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async journal(
    propertyId: string,
    dryRun: boolean,
    planKey: string,
    nights: LoweringNight[],
    cleared: readonly string[],
    result: LoweringRunResult,
  ): Promise<void> {
    try {
      await this.runRepo.insert({
        propertyId,
        dryRun,
        planKey,
        nights: [...nights, ...cleared.map((date) => ({ date, cleared: true as const }))],
        result,
      });
    } catch (e) {
      this.logger.warn(`price lowering journal of ${propertyId} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async store(propertyId: string, set: ReadonlyMap<string, Pcts>, cleared: readonly string[]): Promise<void> {
    if (!set.size && !cleared.length) return;
    await this.dataSource.transaction(async (m) => {
      const repo = m.getRepository(PropertyLoweringPriceEntity);
      if (cleared.length) await repo.delete({ propertyId, date: In([...cleared]) });
      if (set.size) {
        await repo.upsert(
          [...set].map(([date, p]) => ({ propertyId, date, pctBooking: p.b, pctAirbnb: p.a })),
          ['propertyId', 'date'],
        );
      }
    });
  }
}
