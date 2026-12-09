import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { PropertyService } from '../property/property.service';
import { PropertyChannelListingEntity } from '../property/entities/property-channel-listing.entity';
import type { PropertyEntity } from '../property/entities/property.entity';
import { OtaPlatformEntity } from '../property/entities/ota-platform.entity';
import { PricePromotionEntity } from '../pricing/entities/price-promotion.entity';
import { CalendarDatesService } from '../calendar-dates/calendar-dates.service';
import { ZodomusService } from '../integrations/zodomus/zodomus.service';
import { ZodomusRatesPushService } from '../integrations/zodomus/zodomus-rates-push.service';
import { ZodomusAvailabilityPushService } from '../integrations/zodomus/zodomus-availability-push.service';
import { AirbnbConnectService } from '../integrations/zodomus/airbnb/airbnb-connect.service';
import {
  AIRBNB_CHANNEL_ID,
  AIRBNB_PILOT_PAIRS,
  airbnbPilotListingForProperty,
  assertAirbnbPilotPair,
} from '../integrations/zodomus/airbnb/airbnb-pilot.util';
import { todayInTz } from '../pricing/pricing-math.util';
import { ZodomusAirbnbListingEntity } from './airbnb-listing.entity';
import { AIRBNB_OWN_PRICES_CHANGED, AirbnbOwnPriceService, type AirbnbOwnPricesChanged } from './airbnb-own-price.service';
import {
  addDaysYmd,
  airbnbNights,
  availabilityOperations,
  calendarOperations,
  chunk,
  closedTail,
  dateChangeOperations,
  operationsFingerprint,
  type AirbnbCalendarOperation,
  type AirbnbNight,
  type BasicDeal,
  type BookingDateChange,
  type BookingNightForAirbnb,
} from './airbnb-calendar.util';

/** Nights sent to Airbnb from today on — the same as the Booking availability push (ZODOMUS_AVAILABILITY_HORIZON_DAYS). */
const HORIZON_DAYS = 366;
/** After the horizon, this many days are sent unavailable: RentAI does not guard them yet. */
const TAIL_DAYS = 365;
/** Operations per POST /airbnb-calendar. */
const OPS_PER_CALL = 50;
/** A check older than this must be done again before connecting or sending. */
const PLAN_TTL_MS = 15 * 60_000;
/** Zodomus asks for at most 1 Airbnb call per second (the limit is shared by all its clients). */
const MIN_GAP_MS = 1_500;
/** Waits before the 2nd and 3rd attempt of one POST /airbnb-calendar (Airbnb shuts the API for a minute on bursts). */
const RETRY_DELAYS_MS = [5_000, 65_000];
/**
 * Freed nights are read from Booking again only when the push itself is this short (a cancelled booking: a few
 * Booking reads); a bigger push (the nightly reconcile of the whole year) leaves held nights to «Отправить в Airbnb».
 */
const REOPEN_MAX_SPAN_NIGHTS = 62;

export interface AirbnbPlanSummary {
  listingId: string;
  from: string;
  toExclusive: string;
  nights: number;
  forSale: number;
  occupied: number;
  /** Free in RentAI but closed / without price on Booking: sent unavailable. */
  noPrice: number;
  operations: number;
  requests: number;
  /** First operations as they will be sent — for the person to look at. */
  sample: AirbnbCalendarOperation[];
  /** Lowest and highest Airbnb price among the nights for sale. */
  minPrice: number | null;
  maxPrice: number | null;
  fingerprint: string;
}

export interface AirbnbJob {
  propertyId: string;
  kind: 'check' | 'connect' | 'send';
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  plan: AirbnbPlanSummary | null;
  /** connect / send: what went to Airbnb. */
  result: {
    activated: boolean;
    sentCalls: number;
    failedCalls: number;
    /** The calendar did not go through: the whole horizon was sent unavailable instead. */
    closedAll: boolean;
    errors: string[];
  } | null;
}

interface StoredPlan {
  at: number;
  ops: AirbnbCalendarOperation[];
  noPriceNights: string[];
  planEnd: string;
  summary: AirbnbPlanSummary;
}

type Sleep = (ms: number) => Promise<void>;

/**
 * The pilot Airbnb listing: check what its calendar would be, connect it (POST /property-activation) and
 * send dates and prices (POST /airbnb-calendar) — only on the person's command, only the pilot listing, only
 * what the person checked (the plan is built again right before sending and must not have changed). After
 * it is connected every RentAI availability push also closes / reopens its nights on Airbnb. Sends and
 * availability updates of one property never interleave (one chain per property).
 */
@Injectable()
export class AirbnbCalendarService implements OnModuleInit {
  private readonly logger = new Logger(AirbnbCalendarService.name);
  private readonly jobs = new Map<string, AirbnbJob>();
  private readonly plans = new Map<string, StoredPlan>();
  /** Per property: the tail of its chain of Airbnb work. */
  private readonly chains = new Map<string, Promise<void>>();
  /** Latest occupancy waiting to go to Airbnb, per property (older ones are dropped). */
  private readonly pendingDays = new Map<string, { date: string; free: boolean }[]>();
  /** Own-price range waiting to go to Airbnb, per property (later saves widen it). */
  private readonly pendingOwn = new Map<string, { from: string; to: string }>();
  private lastPostAt = 0;
  /** Replaced in tests. */
  sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  constructor(
    private readonly connect: AirbnbConnectService,
    private readonly dates: CalendarDatesService,
    private readonly zodomus: ZodomusService,
    private readonly ratesPush: ZodomusRatesPushService,
    private readonly availabilityPush: ZodomusAvailabilityPushService,
    private readonly propertyService: PropertyService,
    @InjectRepository(ZodomusAirbnbListingEntity) private readonly listings: Repository<ZodomusAirbnbListingEntity>,
    @InjectRepository(PropertyChannelListingEntity) private readonly channelRows: Repository<PropertyChannelListingEntity>,
    @InjectRepository(OtaPlatformEntity) private readonly platforms: Repository<OtaPlatformEntity>,
    @InjectRepository(PricePromotionEntity) private readonly promotions: Repository<PricePromotionEntity>,
    /** RentAI's own Airbnb prices (ZODOMUS_AIRBNB_PRICE_FROM_BASE); absent or off → the Booking rule. */
    @Optional() private readonly own?: AirbnbOwnPriceService,
  ) {}

  onModuleInit(): void {
    this.availabilityPush.setAfterPushListener((propertyId, days) => this.afterAvailabilityPush(propertyId, days));
    // «Открыть / закрыть продажи», price runs (the month, «Автоцены») and «Цена на канале» write Booking's rate,
    // not RentAI's occupancy: they need their own way to Airbnb. A price run only re-prices nights open for sale,
    // so it goes the same way as an opening. Not awaited: Booking does not wait for Airbnb's pace (>= 1 s per call).
    this.dates.addAppliedListener((propertyId, _action, applied, alreadyClosed) => {
      void this.afterDatesApplied(propertyId, applied, alreadyClosed);
      return Promise.resolve();
    });
    this.ratesPush.addPushedListener((propertyId, channelId, nights) => {
      // Only a price Booking took: another channel's rate is not what a Booking guest pays.
      if (channelId !== this.dates.bookingChannelId) return;
      void this.afterDatesApplied(propertyId, nights.map((n) => ({ ...n, closed: false })), []);
    });
  }

  private assertOn(): void {
    if (!this.connect.isEnabled) {
      throw new ServiceUnavailableException('Airbnb выключен (ZODOMUS_AIRBNB_ENABLED=false)');
    }
  }

  private async table<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (e instanceof QueryFailedError && (e as { driverError?: { code?: string } }).driverError?.code === '42P01') {
        throw new ServiceUnavailableException(
          'Таблицы Airbnb не созданы: запустите миграцию 1778900000000-zodomus-airbnb-hosts',
        );
      }
      throw e;
    }
  }

  private async owned(user: JwtPayload, propertyId: string): Promise<PropertyEntity> {
    return this.propertyService.findOneForUser(propertyId, user.sub, user.role);
  }

  /** The pilot listing of this property; any other property is refused before anything is read or sent. */
  private listingIdFor(propertyId: string): string {
    const id = airbnbPilotListingForProperty(propertyId);
    if (!id) throw new ForbiddenException('Airbnb: у этого объекта нет объявления в пилоте — подключать нельзя');
    return assertAirbnbPilotPair(propertyId, id);
  }

  /** Runs `work` after everything already queued for the property (sends and availability updates). */
  private locked<T>(propertyId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(propertyId) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(propertyId, tail);
    void tail.then(() => {
      if (this.chains.get(propertyId) === tail) this.chains.delete(propertyId);
    });
    return run;
  }

  // ─── read ─────────────────────────────────────────────────────────────────

  async view(user: JwtPayload, propertyId: string) {
    this.assertOn();
    const property = await this.owned(user, propertyId);
    const listingId = this.listingIdFor(property.id);
    const row = await this.table(() => this.listings.findOne({ where: { propertyId: property.id } }));
    const taken = row ? null : await this.table(() => this.listings.findOne({ where: { listingId } }));
    return {
      listingId,
      connected: row?.activatedAt != null,
      activatedAt: row?.activatedAt?.toISOString() ?? null,
      planEnd: row?.planEnd ?? null,
      lastSyncAt: row?.lastSyncAt?.toISOString() ?? null,
      lastSync: row?.lastSync ?? null,
      /** The pilot listing is connected to another property. */
      takenByOther: taken != null && taken.propertyId !== property.id,
      /** ZODOMUS_AIRBNB_PRICE_FROM_BASE: the Airbnb price comes from RentAI (base − Airbnb %, own price per night). */
      priceFromBase: this.own?.enabled === true,
      job: this.jobs.get(property.id) ?? null,
      /** The check that «Подключить» / «Отправить» accept now (server clock), or null. */
      freshPlan: this.freshPlan(property.id),
    };
  }

  /**
   * The user's properties that have a pilot listing (`pilotPropertyIds`, the page offers only these) and the
   * first of them already connected (or being connected), for the page to open on.
   */
  async connectedProperty(user: JwtPayload): Promise<{ propertyId: string | null; pilotPropertyIds: string[] }> {
    this.assertOn();
    const mine: string[] = [];
    for (const p of AIRBNB_PILOT_PAIRS) {
      try {
        await this.owned(user, p.propertyId);
        mine.push(p.propertyId);
      } catch (e) {
        // Not this user's property; any other error (database…) is the page's error, not an empty list.
        if (!(e instanceof NotFoundException) && !(e instanceof ForbiddenException)) throw e;
      }
    }
    for (const propertyId of mine) {
      const row = await this.table(() => this.listings.findOne({ where: { propertyId } }));
      if (row && row.listingId === airbnbPilotListingForProperty(propertyId)) return { propertyId, pilotPropertyIds: mine };
    }
    return { propertyId: null, pilotPropertyIds: mine };
  }

  private freshPlan(propertyId: string): (AirbnbPlanSummary & { checkedAt: string; expiresAt: string }) | null {
    if (this.jobs.get(propertyId)?.state === 'running') return null;
    const plan = this.plans.get(propertyId);
    if (!plan || Date.now() - plan.at > PLAN_TTL_MS) return null;
    return { ...plan.summary, checkedAt: new Date(plan.at).toISOString(), expiresAt: new Date(plan.at + PLAN_TTL_MS).toISOString() };
  }

  job(propertyId: string): AirbnbJob | null {
    return this.jobs.get(propertyId) ?? null;
  }

  // ─── plan ─────────────────────────────────────────────────────────────────

  /** Starts «Проверить»: reads Booking for a year (≈ 14 calls) — answers at once, the job is polled. */
  async startCheck(user: JwtPayload, propertyId: string): Promise<AirbnbJob> {
    this.assertOn();
    const property = await this.owned(user, propertyId);
    this.listingIdFor(property.id);
    this.assertIdle(property.id);
    const job = this.newJob(property.id, 'check');
    void this.runJob(job, async () => {
      job.plan = (await this.buildPlan(property)).summary;
    });
    return job;
  }

  private async buildPlan(property: PropertyEntity): Promise<StoredPlan> {
    const propertyId = property.id;
    const tz = property.timezone?.trim() || 'UTC';
    const from = todayInTz(tz);
    const toExclusive = addDaysYmd(from, HORIZON_DAYS);
    const dates: string[] = [];
    for (let d = from; d < toExclusive; d = addDaysYmd(d, 1)) dates.push(d);

    const [rateNights, occupied, deals, minPrice] = await Promise.all([
      this.dates.bookingRateNights(propertyId, from, toExclusive),
      this.ratesPush.collectCrmBlockedNightKeys(property, from, toExclusive),
      this.basicDeals(propertyId),
      this.dates.minPriceOf(propertyId),
    ]);
    const booking = new Map<string, BookingNightForAirbnb>();
    for (const [date, n] of rateNights) {
      booking.set(date, { date, rack: n.price, closed: n.closed || n.availability === 0 });
    }
    // A night sold on Booking (booked > 0) is occupied even before RentAI has the booking.
    const occ = new Set(occupied);
    for (const [date, n] of rateNights) if (n.booked > 0) occ.add(date);

    const own = (await this.own?.prices(propertyId, from, toExclusive, minPrice)) ?? null;
    const nights = airbnbNights(booking, dates, deals, occ, minPrice, own);
    const ops = [...calendarOperations(nights), closedTail(toExclusive, TAIL_DAYS)];
    const forSale = nights.filter((n) => !n.occupied && n.price != null);
    const noPriceNights = nights.filter((n) => n.price == null).map((n) => n.date);
    const prices = forSale.map((n) => n.price!);
    const listingId = this.listingIdFor(propertyId);
    const summary: AirbnbPlanSummary = {
      listingId,
      from,
      toExclusive,
      nights: nights.length,
      forSale: forSale.length,
      occupied: nights.filter((n) => n.occupied).length,
      noPrice: nights.filter((n) => !n.occupied && n.price == null).length,
      operations: ops.length,
      requests: Math.ceil(ops.length / OPS_PER_CALL),
      sample: ops.slice(0, 12),
      minPrice: prices.length ? Math.min(...prices) : null,
      maxPrice: prices.length ? Math.max(...prices) : null,
      fingerprint: operationsFingerprint(listingId, ops),
    };
    const plan: StoredPlan = { at: Date.now(), ops, noPriceNights, planEnd: toExclusive, summary };
    this.plans.set(propertyId, plan);
    return plan;
  }

  /**
   * Basic deals on Booking for the property (RentAI's and the extranet's own) that a regular guest gets:
   * on the property's target, and not limited to mobile / members (`targetChannel` other than public).
   */
  private async basicDeals(propertyId: string): Promise<BasicDeal[]> {
    const rows = await this.promotions.find({ where: { status: 'active', promotionType: 'basic' }, relations: ['targets'] });
    const out: BasicDeal[] = [];
    for (const p of rows) {
      if (!p.stayFrom || !p.stayTo) continue;
      const target = (p.externalMeta as { targetChannel?: unknown } | null)?.targetChannel;
      if (target != null && String(target).toLowerCase() !== 'public') continue;
      const on = p.targets?.some((t) => t.propertyId === propertyId && t.desiredState === 'on' && t.state === 'on');
      if (!on) continue;
      out.push({ pct: Number(p.discountPct), from: p.stayFrom, to: p.stayTo, weekdays: p.activeWeekdays ?? null });
    }
    return out;
  }

  /** The checked plan must be fresh; then it is built again from Booking and RentAI and must be the same. */
  private async recheckedPlan(property: PropertyEntity, fingerprint: string, job: AirbnbJob): Promise<StoredPlan> {
    const plan = this.plans.get(property.id);
    if (!plan || Date.now() - plan.at > PLAN_TTL_MS) {
      throw new ConflictException('Проверка устарела — нажмите «Проверить» ещё раз');
    }
    if (plan.summary.fingerprint !== fingerprint) {
      throw new ConflictException('Календарь изменился после проверки — нажмите «Проверить» ещё раз');
    }
    const fresh = await this.buildPlan(property);
    // The job shows the new calendar: the person looks at it and connects / sends that one.
    job.plan = fresh.summary;
    if (fresh.summary.fingerprint !== fingerprint) {
      throw new ConflictException(
        'Пока вы смотрели проверку, на Booking или в RentAI что-то изменилось — проверьте новый календарь и нажмите ещё раз',
      );
    }
    return fresh;
  }

  // ─── connect / send ───────────────────────────────────────────────────────

  /**
   * «Подключить объявление»: checks first (no other listing on this property, no iCal from Airbnb, the
   * pilot not used elsewhere, the host active), then — under the property's chain — the plan again,
   * POST /property-activation, the checked calendar, and the Airbnb channel row (bookings from Airbnb find
   * their property by it).
   */
  async startConnect(user: JwtPayload, propertyId: string, fingerprint: string): Promise<AirbnbJob> {
    this.assertOn();
    const property = await this.owned(user, propertyId);
    this.assertIdle(property.id);
    const listingId = this.listingIdFor(property.id);
    const checked = this.plans.get(property.id);
    if (!checked || Date.now() - checked.at > PLAN_TTL_MS || checked.summary.fingerprint !== fingerprint) {
      throw new ConflictException('Нет свежей проверки с этим календарём — нажмите «Проверить» ещё раз');
    }
    const existing = await this.table(() => this.listings.findOne({ where: { listingId } }));
    if (existing && existing.propertyId !== property.id) {
      throw new ConflictException('Это объявление Airbnb уже подключено к другому объекту');
    }
    if (existing?.activatedAt) throw new ConflictException('Объявление уже подключено — используйте «Отправить в Airbnb»');
    if ((property.icalImportUrls ?? []).some((u) => /airbnb\./i.test(String(u)))) {
      throw new BadRequestException(
        'У объекта есть импорт iCal из Airbnb — уберите его до подключения: иначе брони задвоятся, а закрытые ночи станут бронями',
      );
    }
    const platform = await this.platforms.findOne({ where: { code: 'airbnb' } });
    if (!platform || platform.zodomusChannelId !== AIRBNB_CHANNEL_ID) {
      throw new ServiceUnavailableException('Площадка airbnb (channel 3) не заведена в ota_platforms');
    }
    const ownRow = await this.channelRows.findOne({ where: { propertyId: property.id, otaPlatformId: platform.id } });
    if (ownRow && ownRow.externalListingId?.trim() !== listingId) {
      throw new ConflictException(`У объекта уже привязано другое объявление Airbnb (${ownRow.externalListingId}) — уберите его`);
    }
    const elsewhere = await this.channelRows.findOne({ where: { externalListingId: listingId } });
    if (elsewhere && elsewhere.propertyId !== property.id) {
      throw new ConflictException('Это объявление Airbnb привязано к другому объекту в карточке объекта');
    }
    const token = await this.connect.activeHostToken(user);

    const job = this.newJob(property.id, 'connect');
    job.plan = checked.summary;
    void this.runJob(job, () =>
      this.locked(property.id, async () => {
        const plan = await this.recheckedPlan(property, fingerprint, job);
        assertAirbnbPilotPair(property.id, listingId);
        await this.zodomus.upstreamPost('/property-activation', {
          channelId: AIRBNB_CHANNEL_ID,
          propertyId: listingId,
          priceModelId: 4,
          token,
        });
        job.result = { activated: true, sentCalls: 0, failedCalls: 0, closedAll: false, errors: [] };
        // From here on availability pushes reach the listing (they wait for this chain).
        await this.table(() =>
          this.listings.save(
            this.listings.create({ propertyId: property.id, listingId, activatedAt: new Date(), noPriceNights: plan.noPriceNights, planEnd: null }),
          ),
        );
        // The channel row right away: an Airbnb booking arriving during the calendar send finds its property.
        let rowError: string | null = null;
        if (!ownRow) {
          try {
            await this.channelRows.save(
              this.channelRows.create({
                propertyId: property.id,
                otaPlatformId: platform.id,
                externalListingId: listingId,
                zodomusRoomId: `${listingId}01`,
                sortOrder: 1,
              }),
            );
          } catch (e) {
            rowError = `Строка Airbnb в карточке объекта не сохранилась — брони Airbnb не найдут объект: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
        const calendarError = await this.sendPlan(property.id, listingId, plan, job);
        const problems = [calendarError, rowError].filter(Boolean);
        if (problems.length > 0) throw new Error(problems.join(' · '));
      }),
    );
    return job;
  }

  /** «Отправить в Airbnb» for a connected listing: the checked dates and prices again. */
  async startSend(user: JwtPayload, propertyId: string, fingerprint: string): Promise<AirbnbJob> {
    this.assertOn();
    const property = await this.owned(user, propertyId);
    this.assertIdle(property.id);
    const checked = this.plans.get(property.id);
    if (!checked || Date.now() - checked.at > PLAN_TTL_MS || checked.summary.fingerprint !== fingerprint) {
      throw new ConflictException('Нет свежей проверки с этим календарём — нажмите «Проверить» ещё раз');
    }
    const row = await this.table(() => this.listings.findOne({ where: { propertyId: property.id } }));
    if (!row?.activatedAt) throw new BadRequestException('Объявление Airbnb ещё не подключено');
    const listingId = assertAirbnbPilotPair(property.id, row.listingId);
    const job = this.newJob(property.id, 'send');
    job.plan = checked.summary;
    job.result = { activated: false, sentCalls: 0, failedCalls: 0, closedAll: false, errors: [] };
    void this.runJob(job, () =>
      this.locked(property.id, async () => {
        const plan = await this.recheckedPlan(property, fingerprint, job);
        const err = await this.sendPlan(property.id, listingId, plan, job);
        if (err) throw new Error(err);
      }),
    );
    return job;
  }

  /**
   * The plan, chunk by chunk, each with retries. If a chunk still fails, the whole horizon (and the tail)
   * is sent unavailable instead — an open night RentAI does not guard could be sold twice. Returns the error
   * to report, or null.
   */
  private async sendPlan(propertyId: string, listingId: string, plan: StoredPlan, job: AirbnbJob): Promise<string | null> {
    const result = job.result!;
    let failed = false;
    for (const part of chunk(plan.ops, OPS_PER_CALL)) {
      try {
        await this.postCalendarWithRetry(propertyId, listingId, part);
        result.sentCalls++;
      } catch (e) {
        result.failedCalls++;
        result.errors.push(e instanceof Error ? e.message : String(e));
        failed = true;
        break;
      }
    }
    if (failed) {
      try {
        await this.postCalendarWithRetry(propertyId, listingId, [closedTail(plan.summary.from, HORIZON_DAYS + TAIL_DAYS)]);
        result.closedAll = true;
      } catch (e) {
        result.errors.push(`закрыть всё тоже не вышло: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    await this.table(() =>
      this.listings.update(
        { propertyId },
        {
          noPriceNights: failed ? [] : plan.noPriceNights,
          // Closed all: nothing reopens until a send goes through.
          planEnd: failed ? plan.summary.from : plan.planEnd,
          lastSyncAt: new Date(),
          lastSync: {
            kind: 'full',
            operations: plan.ops.length,
            sentCalls: result.sentCalls,
            failedCalls: result.failedCalls,
            closedAll: result.closedAll,
            errors: result.errors.slice(0, 5),
          },
        },
      ),
    );
    if (!failed) return null;
    return result.closedAll
      ? `Календарь Airbnb не ушёл (${result.errors[0]}) — объявление закрыто на Airbnb целиком; нажмите «Проверить» и «Отправить в Airbnb»`
      : `Календарь Airbnb не ушёл и закрыть объявление не удалось (${result.errors.join(' · ')}) — закройте даты на Airbnb вручную`;
  }

  private async postCalendarWithRetry(propertyId: string, listingId: string, operations: AirbnbCalendarOperation[]): Promise<void> {
    let last: unknown = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) await this.sleep(RETRY_DELAYS_MS[attempt - 1]!);
      try {
        await this.postCalendar(propertyId, listingId, operations);
        return;
      } catch (e) {
        if (e instanceof ForbiddenException) throw e;
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  /**
   * The one place that writes the Airbnb calendar (no other caller may post /airbnb-calendar): only the pilot
   * listing of this very property, at most one call per MIN_GAP_MS for all listings together — Zodomus' limit
   * is per account.
   */
  private async postCalendar(propertyId: string, listingId: string, operations: AirbnbCalendarOperation[]): Promise<void> {
    const id = assertAirbnbPilotPair(propertyId, listingId);
    // The slot is taken before waiting: chains of several properties entering at once queue up MIN_GAP_MS
    // apart instead of all waking at the same moment.
    const at = Math.max(Date.now(), this.lastPostAt + MIN_GAP_MS);
    this.lastPostAt = at;
    const wait = at - Date.now();
    if (wait > 0) await this.sleep(wait);
    const res = await this.zodomus.upstreamPost('/airbnb-calendar', { channelId: AIRBNB_CHANNEL_ID, propertyId: id, operations });
    // Zodomus answers `{ status, response: { success: true } }`; an explicit `false` is a refusal.
    const success = (res as { response?: { success?: unknown } } | null)?.response?.success;
    if (success === false) throw new Error('Airbnb не принял календарь (response.success=false)');
  }

  // ─── after every availability push ────────────────────────────────────────

  /**
   * RentAI occupancy changed: close / reopen the nights on the connected pilot listing (no prices, except freed
   * nights that were held for lack of one — see `sendAvailability`). Called by the Booking push without waiting:
   * pushes that arrive while one waits are merged (the latest state of each night), and go out after whatever
   * Airbnb work of that property is running.
   */
  afterAvailabilityPush(propertyId: string, days: { date: string; free: boolean }[]): Promise<void> {
    if (!this.connect.isEnabled || days.length === 0) return Promise.resolve();
    const waiting = this.pendingDays.get(propertyId);
    if (waiting) {
      // Two pushes before the first went out (two cancellations in a row): both ranges go, the later state of a
      // night wins — replacing the list dropped the first range (Zgoda 2026-12-09).
      const merged = new Map(waiting.map((d) => [d.date, d]));
      for (const d of days) merged.set(d.date, d);
      this.pendingDays.set(propertyId, [...merged.values()]);
      return Promise.resolve();
    }
    this.pendingDays.set(propertyId, days);
    return this.locked(propertyId, async () => {
      const latest = this.pendingDays.get(propertyId);
      this.pendingDays.delete(propertyId);
      if (latest) await this.sendAvailability(propertyId, latest);
    }).catch((e) => {
      this.logger.warn(`Airbnb availability for ${propertyId} failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  // ─── after «Открыть / закрыть продажи» ────────────────────────────────────

  /**
   * Nights opened / closed on Booking by RentAI: the same on the connected pilot listing, with the price on
   * opened nights. Queued on the property's Airbnb chain; never throws.
   */
  afterDatesApplied(propertyId: string, applied: readonly BookingDateChange[], alreadyClosed: readonly string[]): Promise<void> {
    if (!this.connect.isEnabled || (applied.length === 0 && alreadyClosed.length === 0)) return Promise.resolve();
    return this.locked(propertyId, () => this.sendDateChanges(propertyId, applied, alreadyClosed)).catch((e) => {
      this.logger.warn(`Airbnb dates for ${propertyId} failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  private async sendDateChanges(
    propertyId: string,
    applied: readonly BookingDateChange[],
    alreadyClosed: readonly string[],
  ): Promise<void> {
    let row: ZodomusAirbnbListingEntity | null;
    try {
      row = await this.listings.findOne({ where: { propertyId } });
    } catch {
      return; // tables not migrated: nothing is connected
    }
    if (!row?.activatedAt) return;
    let listingId: string;
    try {
      listingId = assertAirbnbPilotPair(propertyId, row.listingId);
    } catch (e) {
      if (e instanceof ForbiddenException) {
        // A stored row that is not this property's pilot listing: nothing is sent — loudly, its nights are not guarded.
        this.logger.error(`Airbnb: строка подключения объекта ${propertyId} (${row.listingId}) не его объявление пилота — на Airbnb ничего не отправлено`);
        return;
      }
      throw e;
    }
    const all = [...applied.map((c) => c.date), ...alreadyClosed].sort();
    // Prices and occupancy matter only for opened nights; a close sends no price and needs no lookups.
    const openedDates = applied.filter((c) => !c.closed).map((c) => c.date);
    let deals: BasicDeal[] = [];
    let minPrice: number | null = null;
    let occupied: ReadonlySet<string> = new Set<string>();
    let changes: readonly BookingDateChange[] = applied;
    let own: Map<string, number> | null = null;
    if (openedDates.length > 0) {
      try {
        [deals, minPrice, occupied] = await Promise.all([
          this.basicDeals(propertyId),
          this.dates.minPriceOf(propertyId),
          this.propertyService
            .findByIdForAdmin(propertyId)
            .then((p) => this.ratesPush.collectCrmBlockedNightKeys(p, all[0]!, addDaysYmd(all[all.length - 1]!, 1))),
        ]);
        own = (await this.own?.prices(propertyId, all[0]!, addDaysYmd(all[all.length - 1]!, 1), minPrice)) ?? null;
      } catch (e) {
        // Occupancy and deals unknown: the opened nights go as closed, without a price, and stay in the no-price
        // list — so a booking update does not open them at an undiscounted price; the next full send opens them.
        this.logger.warn(`Airbnb dates for ${propertyId}: lookups failed, opened nights kept closed — ${e instanceof Error ? e.message : String(e)}`);
        changes = applied.map((c) => (c.closed ? c : { ...c, closed: true }));
      }
    }
    const { ops, noPriceNights } = dateChangeOperations(
      changes,
      alreadyClosed,
      deals,
      occupied,
      minPrice,
      row.planEnd ?? null,
      row.noPriceNights ?? [],
      own,
    );
    if (ops.length === 0) return;
    let sent = 0;
    const errors: string[] = [];
    for (const part of chunk(ops, OPS_PER_CALL)) {
      try {
        await this.postCalendarWithRetry(propertyId, listingId, part);
        sent++;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        // Zodomus is not answering: no more calls now (it has blocked the account for bursts).
        break;
      }
    }
    // Closed nights are remembered even when a call failed — a later booking update must never reopen them;
    // opened nights leave the list only when everything went through (what Airbnb has is unknown otherwise).
    const closedNow = [...alreadyClosed, ...applied.filter((c) => c.closed).map((c) => c.date)];
    const remembered =
      errors.length === 0 ? noPriceNights : [...new Set([...(row.noPriceNights ?? []), ...closedNow])].sort();
    await this.listings.update(
      { propertyId },
      {
        noPriceNights: remembered,
        lastSyncAt: new Date(),
        lastSync: { kind: 'dates', operations: ops.length, sentCalls: sent, failedCalls: errors.length, errors: errors.slice(0, 5) },
      },
    );
    if (errors.length > 0) this.logger.warn(`Airbnb dates for ${propertyId}: ${errors.length} call(s) failed — ${errors[0]}`);
  }

  // ─── after RentAI's own Airbnb price changed ──────────────────────────────

  /**
   * Base price, Airbnb markup or a price typed for Airbnb saved in «Цены» (ZODOMUS_AIRBNB_PRICE_FROM_BASE):
   * those nights are sent to the connected pilot listing as a full send would send them — Booking is read for
   * just those nights (closed or sold there stays closed on Airbnb), RentAI occupancy closes too, the price is
   * the own one or, without it, the Booking rule. Saves that arrive while one is waiting are merged into one
   * range. Queued on the property's Airbnb chain; never throws.
   */
  @OnEvent(AIRBNB_OWN_PRICES_CHANGED)
  afterOwnPricesChanged(e: AirbnbOwnPricesChanged): Promise<void> {
    if (!this.connect.isEnabled || !this.own?.enabled || !e?.propertyId || !e.from || !e.to || e.from > e.to) {
      return Promise.resolve();
    }
    const waiting = this.pendingOwn.get(e.propertyId);
    if (waiting) {
      if (e.from < waiting.from) waiting.from = e.from;
      if (e.to > waiting.to) waiting.to = e.to;
      return Promise.resolve();
    }
    this.pendingOwn.set(e.propertyId, { from: e.from, to: e.to });
    return this.locked(e.propertyId, async () => {
      const range = this.pendingOwn.get(e.propertyId);
      this.pendingOwn.delete(e.propertyId);
      if (range) await this.sendOwnPrices(e.propertyId, range.from, addDaysYmd(range.to, 1));
    }).catch((err) => {
      this.logger.warn(`Airbnb own prices for ${e.propertyId} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async sendOwnPrices(propertyId: string, from: string, toExclusive: string): Promise<void> {
    let row: ZodomusAirbnbListingEntity | null;
    try {
      row = await this.listings.findOne({ where: { propertyId } });
    } catch {
      return; // tables not migrated: nothing is connected
    }
    if (!row?.activatedAt || !row.planEnd) return;
    let listingId: string;
    try {
      listingId = assertAirbnbPilotPair(propertyId, row.listingId);
    } catch (e) {
      if (e instanceof ForbiddenException) {
        // A stored row that is not this property's pilot listing: nothing is sent — loudly, its nights are not guarded.
        this.logger.error(`Airbnb: строка подключения объекта ${propertyId} (${row.listingId}) не его объявление пилота — на Airbnb ничего не отправлено`);
        return;
      }
      throw e;
    }
    const property = await this.propertyService.findByIdForAdmin(propertyId);
    // Past nights are not sent; nights from planEnd on are left to the closed tail.
    const today = todayInTz(property.timezone?.trim() || 'UTC');
    const start = from < today ? today : from;
    const end = toExclusive < row.planEnd ? toExclusive : row.planEnd;
    if (start >= end) return;
    const minPrice = await this.dates.minPriceOf(propertyId);
    const own = await this.own!.prices(propertyId, start, end, minPrice);
    // Own prices unreadable: send nothing rather than prices nobody asked for.
    if (!own) return;
    const [rateNights, occupied, deals] = await Promise.all([
      this.dates.bookingRateNights(propertyId, start, end),
      this.ratesPush.collectCrmBlockedNightKeys(property, start, end),
      this.basicDeals(propertyId),
    ]);
    const dates: string[] = [];
    for (let d = start; d < end; d = addDaysYmd(d, 1)) dates.push(d);
    const booking = new Map<string, BookingNightForAirbnb>();
    const occ = new Set(occupied);
    for (const [date, n] of rateNights) {
      booking.set(date, { date, rack: n.price, closed: n.closed || n.availability === 0 });
      // Sold on Booking before RentAI has the booking: closed on Airbnb too.
      if (n.booked > 0) occ.add(date);
    }
    const nights = airbnbNights(booking, dates, deals, occ, minPrice, own);
    const ops = calendarOperations(nights);
    if (ops.length === 0) return;
    let sent = 0;
    const errors: string[] = [];
    for (const part of chunk(ops, OPS_PER_CALL)) {
      try {
        await this.postCalendarWithRetry(propertyId, listingId, part);
        sent++;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        break; // Zodomus is not answering: no more calls now
      }
    }
    // Nights left without a price are held closed (a booking update must not open them); priced ones leave the
    // list only when everything went through — otherwise what Airbnb has is unknown.
    const held = new Set(row.noPriceNights ?? []);
    for (const n of nights) {
      if (n.price == null) held.add(n.date);
      else if (errors.length === 0) held.delete(n.date);
    }
    await this.listings.update(
      { propertyId },
      {
        noPriceNights: [...held].sort(),
        lastSyncAt: new Date(),
        lastSync: { kind: 'prices', operations: ops.length, sentCalls: sent, failedCalls: errors.length, errors: errors.slice(0, 5) },
      },
    );
    if (errors.length > 0) this.logger.warn(`Airbnb own prices for ${propertyId}: ${errors.length} call(s) failed — ${errors[0]}`);
  }
  private async sendAvailability(propertyId: string, days: { date: string; free: boolean }[]): Promise<void> {
    let row: ZodomusAirbnbListingEntity | null;
    try {
      row = await this.listings.findOne({ where: { propertyId } });
    } catch {
      return; // tables not migrated: nothing is connected
    }
    if (!row?.activatedAt) return;
    let listingId: string;
    try {
      listingId = assertAirbnbPilotPair(propertyId, row.listingId);
    } catch (e) {
      if (e instanceof ForbiddenException) {
        // A stored row that is not this property's pilot listing: nothing is sent — loudly, its nights are not guarded.
        this.logger.error(`Airbnb: строка подключения объекта ${propertyId} (${row.listingId}) не его объявление пилота — на Airbnb ничего не отправлено`);
        return;
      }
      throw e;
    }
    const held = new Set(row.noPriceNights ?? []);
    const planEnd = row.planEnd ?? null;
    // Nights held closed for lack of a price that are free in RentAI now (a cancelled booking): priced again from
    // Booking and sent open, instead of waiting for the next full send (ZODOMUS_AIRBNB_REOPEN_FREED_NIGHTS).
    const freed =
      this.connect.reopenFreedNights && planEnd != null
        ? days
            .filter((d) => d.free && held.has(d.date) && d.date < planEnd)
            .map((d) => d.date)
            .sort()
        : [];
    let priced: AirbnbNight[] = [];
    // Only short pushes (a cancellation, a new booking): the nightly 366-day reconcile reads nothing extra.
    if (freed.length > 0 && days.length <= REOPEN_MAX_SPAN_NIGHTS) {
      try {
        priced = await this.freedNights(propertyId, freed);
      } catch (e) {
        // Booking, prices or occupancy unreadable: those nights stay held (closed), as before.
        this.logger.warn(`Airbnb freed nights for ${propertyId}: lookups failed, kept closed — ${e instanceof Error ? e.message : String(e)}`);
        priced = [];
      }
    }
    const pricedDates = new Set(priced.map((n) => n.date));
    const ops = [
      ...availabilityOperations(
        days.filter((d) => !pricedDates.has(d.date)),
        held,
        planEnd,
      ),
      ...calendarOperations(priced),
    ];
    let sent = 0;
    const errors: string[] = [];
    for (const part of chunk(ops, OPS_PER_CALL)) {
      try {
        await this.postCalendarWithRetry(propertyId, listingId, part);
        sent++;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    // A night leaves the held list only when it went out for sale and everything went through (what Airbnb has is
    // unknown otherwise). A night sold on Booking stays held: if RentAI misses that sale, a later push must not open it.
    let heldChanged = false;
    if (errors.length === 0) {
      for (const n of priced) {
        if (n.price != null && !n.occupied && held.delete(n.date)) heldChanged = true;
      }
    }
    await this.listings.update(
      { propertyId },
      {
        ...(heldChanged ? { noPriceNights: [...held].sort() } : {}),
        lastSyncAt: new Date(),
        lastSync: { kind: 'availability', operations: ops.length, sentCalls: sent, failedCalls: errors.length, errors: errors.slice(0, 5) },
      },
    );
    if (errors.length > 0) this.logger.warn(`Airbnb availability for ${propertyId}: ${errors.length} call(s) failed — ${errors[0]}`);
  }

  /**
   * Freed nights (free in RentAI, held closed on Airbnb) priced as a full send would price them: Booking read for
   * just their span — closed or sold there stays closed on Airbnb — RentAI occupancy, Basic deals, the minimum,
   * RentAI's own Airbnb price where that rule is on. Past nights are left out. Throws when something is unreadable.
   */
  private async freedNights(propertyId: string, dates: readonly string[]): Promise<AirbnbNight[]> {
    const property = await this.propertyService.findByIdForAdmin(propertyId);
    const today = todayInTz(property.timezone?.trim() || 'UTC');
    const list = dates.filter((d) => d >= today);
    if (list.length === 0) return [];
    const start = list[0]!;
    const end = addDaysYmd(list[list.length - 1]!, 1);
    const minPrice = await this.dates.minPriceOf(propertyId);
    let own: Map<string, number> | null = null;
    if (this.own?.enabled) {
      own = await this.own.prices(propertyId, start, end, minPrice);
      // The rule is on but its prices are unreadable: no price nobody asked for.
      if (!own) throw new Error('own Airbnb prices unreadable');
    }
    const [rateNights, occupied, deals] = await Promise.all([
      this.dates.bookingRateNights(propertyId, start, end),
      this.ratesPush.collectCrmBlockedNightKeys(property, start, end),
      this.basicDeals(propertyId),
    ]);
    const booking = new Map<string, BookingNightForAirbnb>();
    const occ = new Set(occupied);
    for (const [date, n] of rateNights) {
      // Rooms on Booking are RentAI's own count, and this push has just made the night free: the Booking call goes
      // after this one, so Booking may still show the 0 of the cancelled stay. Only a closed rate keeps the night
      // closed; a night sold on Booking is occupied (below).
      booking.set(date, { date, rack: n.price, closed: n.closed });
      if (n.booked > 0) occ.add(date);
    }
    return airbnbNights(booking, list, deals, occ, minPrice, own);
  }

  // ─── jobs ─────────────────────────────────────────────────────────────────

  private assertIdle(propertyId: string): void {
    if (this.jobs.get(propertyId)?.state === 'running') {
      throw new ConflictException('Для этого объекта уже идёт проверка или отправка в Airbnb');
    }
  }

  private newJob(propertyId: string, kind: AirbnbJob['kind']): AirbnbJob {
    const job: AirbnbJob = {
      propertyId,
      kind,
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      plan: null,
      result: null,
    };
    this.jobs.set(propertyId, job);
    return job;
  }

  private async runJob(job: AirbnbJob, work: () => Promise<void>): Promise<void> {
    try {
      await work();
      job.state = 'done';
    } catch (e) {
      job.state = 'failed';
      job.error = e instanceof Error ? e.message : String(e);
      this.logger.warn(`Airbnb ${job.kind} for ${job.propertyId} failed: ${job.error}`);
    } finally {
      job.finishedAt = new Date().toISOString();
    }
  }
}
