import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { ZODOMUS_CLIENT } from '../integrations/zodomus/zodomus.tokens';
import type { ZodomusClient } from '../integrations/zodomus/zodomus.client';
import { AIRBNB_PILOT_PAIRS, airbnbPilotListingForProperty } from '../integrations/zodomus/airbnb/airbnb-pilot.util';
import { PropertyAirbnbDealsEntity } from '../pricing/entities/property-airbnb-deals.entity';
import { PropertyChannelProfileEntity } from '../pricing/entities/property-channel-profile.entity';
import { PropertyService } from '../property/property.service';
import { ZodomusAirbnbListingEntity } from './airbnb-listing.entity';
import { PropertyAirbnbDiscountReadEntity } from './airbnb-discount-read.entity';
import { NO_AIRBNB_DISCOUNTS, parseAirbnbDiscounts, type AirbnbDiscounts, type AirbnbStayDiscount } from './airbnb-discounts.util';

/** The free Render plan sleeps, so «once a day» is «older than a day», looked at often — not a fixed hour. */
const TICK_MS = 15 * 60_000;
const FIRST_TICK_MS = 90_000;
const READ_EVERY_MS = 24 * 3_600_000;
const RETRY_FAILED_MS = 3 * 3_600_000;
/** «Прочитать сейчас» pressed again within this time answers with what was just read. */
const MANUAL_GAP_MS = 60_000;

export type AirbnbDiscountsView = AirbnbDiscounts & {
  /** ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED; false = the block is hidden. */
  enabled: boolean;
  /** This property's listing is in the pilot, on the list of the flag and connected. */
  available: boolean;
  /** «Только показывать»: read and shown, «Настройки площадок» are not filled in. */
  dryRun: boolean;
  triedAt: string | null;
  readAt: string | null;
  appliedAt: string | null;
  stayDiscounts: AirbnbStayDiscount[];
  other: string[];
  error: string | null;
};

function toBool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', '1', 'yes'].includes(s)) return true;
    if (['false', '0', 'no'].includes(s)) return false;
  }
  return fallback;
}

function isMissingTable(e: unknown): boolean {
  return e instanceof QueryFailedError && (e as { driverError?: { code?: string } }).driverError?.code === '42P01';
}

/**
 * Reads the discounts set up in Airbnb (weekly, monthly, last minute, early booking) once a day and fills
 * «Настройки площадок» with them. Only GET towards Airbnb, only the pilot listings; the filled fields are display
 * only — they never change a price RentAI sends.
 */
@Injectable()
export class AirbnbDiscountsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AirbnbDiscountsService.name);
  private readonly running = new Map<string, Promise<PropertyAirbnbDiscountReadEntity>>();
  private timers: NodeJS.Timeout[] = [];
  private ticking = false;

  constructor(
    private readonly config: ConfigService,
    private readonly propertyService: PropertyService,
    private readonly dataSource: DataSource,
    @InjectRepository(PropertyAirbnbDiscountReadEntity)
    private readonly reads: Repository<PropertyAirbnbDiscountReadEntity>,
    @InjectRepository(ZodomusAirbnbListingEntity)
    private readonly listings: Repository<ZodomusAirbnbListingEntity>,
    @Optional() @Inject(ZODOMUS_CLIENT) private readonly client: ZodomusClient | null,
  ) {}

  /** Needs Airbnb itself and «Цена для гостя» (its tables hold the fields to fill in). */
  get enabled(): boolean {
    const on = (key: string) => toBool(this.config.get(key), false);
    return (
      this.client != null &&
      on('ZODOMUS_AIRBNB_ENABLED') &&
      on('ZODOMUS_PROMOTIONS_ENABLED') &&
      on('ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED') &&
      on('ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED')
    );
  }

  get dryRun(): boolean {
    return toBool(this.config.get('ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN'), true);
  }

  /** The pilot listing to read for a property, or null (not in the pilot / not on the flag's list). */
  private listingFor(propertyId: string): string | null {
    const raw = this.config.get<unknown>('ZODOMUS_AIRBNB_READ_DISCOUNTS_PROPERTY_IDS');
    const list = typeof raw === 'string' ? raw.toLowerCase().split(/[,\s]+/).filter(Boolean) : [];
    if (list.length > 0 && !list.includes(propertyId.toLowerCase())) return null;
    return airbnbPilotListingForProperty(propertyId);
  }

  /** The listing id only when the property is connected to exactly its pilot listing. */
  private async connectedListing(propertyId: string): Promise<string | null> {
    const listingId = this.listingFor(propertyId);
    if (!listingId) return null;
    const row = await this.listings.findOne({ where: { propertyId } });
    return row?.activatedAt != null && row.listingId === listingId ? listingId : null;
  }

  onModuleInit(): void {
    if (!this.enabled) {
      if (toBool(this.config.get('ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED'), false)) {
        this.logger.warn(
          `Airbnb discounts are not read: needs ZODOMUS_ENABLED (client ${this.client ? 'ok' : 'missing'}), ZODOMUS_AIRBNB_ENABLED, ZODOMUS_PROMOTIONS_ENABLED, ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED`,
        );
      }
      return;
    }
    this.logger.log(`Airbnb discounts are read daily (dryRun=${this.dryRun})`);
    this.timers = [setTimeout(() => void this.tick(), FIRST_TICK_MS), setInterval(() => void this.tick(), TICK_MS)];
    for (const t of this.timers) t.unref();
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** Reads every property that is due, one after another. Never throws. */
  async tick(now: Date = new Date()): Promise<void> {
    if (!this.enabled || this.ticking) return;
    this.ticking = true;
    try {
      for (const { propertyId } of AIRBNB_PILOT_PAIRS) {
        try {
          const listingId = await this.connectedListing(propertyId);
          if (!listingId) continue;
          const row = await this.reads.findOne({ where: { propertyId } });
          const wait = row?.error ? RETRY_FAILED_MS : READ_EVERY_MS;
          if (row && now.getTime() - row.triedAt.getTime() < wait) continue;
          await this.read(propertyId, listingId);
        } catch (e) {
          this.logger.warn(`Airbnb discounts of ${propertyId}: ${e instanceof Error ? e.message : String(e)}`);
          if (isMissingTable(e)) return;
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  async view(user: JwtPayload, propertyId: string): Promise<AirbnbDiscountsView> {
    if (!this.enabled) return this.toView(null, false);
    const { id } = await this.propertyService.findOneForUser(propertyId, user.sub, user.role);
    return this.table(async () => {
      const available = (await this.connectedListing(id)) != null;
      return this.toView(available ? await this.reads.findOne({ where: { propertyId: id } }) : null, available);
    });
  }

  /** «Прочитать сейчас». A failed read is not an HTTP error: the view carries `error` and the last good values. */
  async readNow(user: JwtPayload, propertyId: string): Promise<AirbnbDiscountsView> {
    if (!this.enabled) {
      throw new ServiceUnavailableException('Чтение скидок Airbnb выключено (ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED=false)');
    }
    const { id } = await this.propertyService.findOneForUser(propertyId, user.sub, user.role);
    return this.table(async () => {
      const listingId = await this.connectedListing(id);
      if (!listingId) throw new ForbiddenException('У этого объекта нет подключённого объявления Airbnb');
      const row = await this.reads.findOne({ where: { propertyId: id } });
      const fresh = row && Date.now() - row.triedAt.getTime() < MANUAL_GAP_MS;
      return this.toView(fresh ? row : await this.read(id, listingId), true);
    });
  }

  /** The timer and the button share one read of a property. */
  private read(propertyId: string, listingId: string): Promise<PropertyAirbnbDiscountReadEntity> {
    const inFlight = this.running.get(propertyId);
    if (inFlight) return inFlight;
    const run = this.doRead(propertyId, listingId).finally(() => this.running.delete(propertyId));
    this.running.set(propertyId, run);
    return run;
  }

  private async doRead(propertyId: string, listingId: string): Promise<PropertyAirbnbDiscountReadEntity> {
    const prev = await this.reads.findOne({ where: { propertyId } });
    const row = this.reads.create({
      propertyId,
      readAt: null,
      appliedAt: null,
      ...NO_AIRBNB_DISCOUNTS,
      other: [],
      ...(prev ?? {}),
      triedAt: new Date(),
      error: null,
    });
    let body: unknown;
    try {
      body = await this.client!.get<unknown>('/airbnb-pricing-settings', { propertyId: listingId, pnaModel: 'STANDARD' });
    } catch (e) {
      this.logger.warn(`Airbnb discounts of ${propertyId}: ${e instanceof Error ? e.message : String(e)}`);
      return this.reads.save({ ...row, error: 'Airbnb не ответил, попробуем позже' });
    }
    const parsed = parseAirbnbDiscounts(body);
    const empty =
      parsed != null &&
      parsed.stayDiscounts.length === 0 &&
      (Object.keys(NO_AIRBNB_DISCOUNTS) as (keyof AirbnbDiscounts)[]).every((k) => parsed[k] == null);
    if (!parsed || (empty && parsed.other.length === 0)) {
      // Field names only (no values): enough to see where the discounts are if the format differs.
      const keys = (v: unknown) => (v && typeof v === 'object' ? Object.keys(v).slice(0, 30).join(',') : typeof v);
      const response = (body as { response?: unknown } | null | undefined)?.response;
      this.logger.warn(`Airbnb discounts of ${propertyId}: no discounts (${parsed ? 'empty list' : 'no list'}) in {${keys(body)}} response {${keys(response)}}`);
    }
    if (!parsed) {
      return this.reads.save({ ...row, error: 'В ответе Airbnb нет списка скидок' });
    }
    Object.assign(row, parsed, { readAt: row.triedAt });
    // A rule RentAI does not know may be one of these discounts in another form: filling in could wipe a right value.
    // An empty list clears the fields only if RentAI filled them before: the first one may just mean that Airbnb
    // keeps the discounts elsewhere in the answer, and would wipe what was typed in by hand.
    // `appliedAt` stays the last successful fill, so a failed or skipped clearing is done at a later read.
    const filledBefore = prev?.appliedAt != null;
    if (this.dryRun || parsed.other.length > 0 || (empty && !filledBefore)) {
      return this.reads.save(row);
    }
    const withDeals = toBool(this.config.get('ZODOMUS_PROMOTIONS_AIRBNB_DEALS_ENABLED'), false);
    const applied = { ...row, appliedAt: row.triedAt };
    try {
      await this.dataSource.transaction(async (m) => {
        const { weeklyPct, monthlyPct, lastMinutePct, lastMinuteDays, earlyBirdPct, earlyBirdMonths, stayDiscounts } = parsed;
        await m
          .getRepository(PropertyChannelProfileEntity)
          .upsert(
            { propertyId, channel: 'airbnb', weeklyPct, monthlyPct, stayDiscounts: stayDiscounts.length ? stayDiscounts : null },
            ['propertyId', 'channel'],
          );
        if (withDeals) {
          await m
            .getRepository(PropertyAirbnbDealsEntity)
            .upsert({ propertyId, lastMinutePct, lastMinuteDays, earlyBirdPct, earlyBirdMonths }, ['propertyId']);
        }
        await m.getRepository(PropertyAirbnbDiscountReadEntity).save(applied);
      });
    } catch (e) {
      // Recorded, so that Zodomus is asked again in 3 hours and not at every tick.
      this.logger.warn(`Airbnb discounts of ${propertyId} not filled in: ${e instanceof Error ? e.message : String(e)}`);
      return this.reads.save({ ...row, error: 'Прочитано, но заполнить поля не удалось' });
    }
    return applied;
  }

  private toView(row: PropertyAirbnbDiscountReadEntity | null, available: boolean): AirbnbDiscountsView {
    return {
      enabled: this.enabled,
      available,
      dryRun: this.dryRun,
      triedAt: row?.triedAt.toISOString() ?? null,
      readAt: row?.readAt?.toISOString() ?? null,
      appliedAt: row?.appliedAt?.toISOString() ?? null,
      weeklyPct: row?.weeklyPct ?? null,
      monthlyPct: row?.monthlyPct ?? null,
      lastMinutePct: row?.lastMinutePct ?? null,
      lastMinuteDays: row?.lastMinuteDays ?? null,
      earlyBirdPct: row?.earlyBirdPct ?? null,
      earlyBirdMonths: row?.earlyBirdMonths ?? null,
      stayDiscounts: row?.stayDiscounts ?? [],
      other: row?.other ?? [],
      error: row?.error ?? null,
    };
  }

  private async table<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (e instanceof QueryFailedError && (e as { driverError?: { code?: string } }).driverError?.code === '42703') {
        throw new ServiceUnavailableException('Нет новых столбцов скидок: запустите SQL миграции 1779400000000-airbnb-stay-discounts (doc/zodomus/DISCOUNTS.md)');
      }
      if (isMissingTable(e)) {
        throw new ServiceUnavailableException(
          'Таблица прочитанных скидок не создана: запустите миграцию 1779300000000-airbnb-discount-reads',
        );
      }
      throw e;
    }
  }
}
