import { apiClient } from '@/lib/api/client';
import type { GuestPriceInput } from './lib/guest-price';
import type { CalendarDatesJob, CalendarDatesPreview } from '@/modules/calendar/calendar-dates-api';

/** Mirrors backend `backend/src/pricing` DTOs (`/api/v1/pricing`). */

export type BookingWeekday = 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun';
export type PromotionTargetState = 'pending' | 'on' | 'off' | 'error' | 'skipped' | 'dry_run';
export type PromotionSource = 'rentai' | 'booking';
export type PromotionsAccess = 'ok' | 'denied' | 'unknown';

export interface PricingStatus {
  enabled: boolean;
  dryRun: boolean;
  pilot: boolean;
  channelId: number;
  /** «Автоправила» switched on (ZODOMUS_PROMOTIONS_AUTORULES_ENABLED). */
  autoRules?: boolean;
  /** «Заполненность» switched on (ZODOMUS_PROMOTIONS_OCCUPANCY_ENABLED). */
  occupancy?: boolean;
  /** «Цена для гостя» switched on (ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED). */
  guestPrice?: boolean;
  /** «Базовая цена» switched on (ZODOMUS_PROMOTIONS_BASE_PRICE_ENABLED). */
  basePrice?: boolean;
  /** «Автоцены» switched on (ZODOMUS_PROMOTIONS_AUTOPRICE_ENABLED). */
  autoPrice?: boolean;
  /** «Снизить цену» switched on (ZODOMUS_PROMOTIONS_DISCOUNTS_ENABLED). */
  discounts?: boolean;
  /** «Снижение цены» tab (ZODOMUS_PROMOTIONS_LOWERING_ENABLED). */
  lowering?: boolean;
}

/** How a channel's price is made from the base price. */
export interface ChannelPricing {
  channel: GuestPriceChannel;
  /** Channel price = base × (100 + markupPct) / 100, whole units. */
  markupPct: number;
  /** One guest pays this % less (shown in «Цена для гостя» only). */
  singleGuestPct: number | null;
  /** Each guest above two adds this % (shown in «Цена для гостя» only). */
  extraGuestPct: number | null;
  isDefault: boolean;
}

/** Why «Отправить в Booking» is not available; null = it is. */
export type BookingSendBlock = 'DATES_OFF' | 'DRY_RUN' | 'NOT_ON_BOOKING' | 'NOT_IN_PILOT' | null;

/** Base price for [from, to]; `weekdays` (0 = Sunday … 6 = Saturday) limits it to those days. */
export type BasePriceRangeInput = { from: string; to: string; price: number | null; weekdays?: number[] };

export interface BasePriceOverview {
  /** yyyy-MM-dd → base price. */
  base: Record<string, number>;
  channels: Record<GuestPriceChannel, ChannelPricing>;
  bookingSend: BookingSendBlock;
  /** «Автоцены»: yyyy-MM-dd → percent the rule put on the base price of the night (stored only when it really sends). */
  auto?: Record<string, number>;
  /** «Скидка» on (ZODOMUS_PROMOTIONS_DISCOUNTS_ENABLED); absent on an older server = off. */
  discountsEnabled?: boolean;
  /** Discounts touching [from, to]. */
  discounts?: PriceDiscount[];
  /** Night → the biggest discount on that channel (the price sent is lowered by it). */
  discountPct?: Record<GuestPriceChannel, Record<string, number>>;
}

/** «Скидка» on top of the base price: the base price stays, the channel prices of the nights go down by `pct`. */
export interface PriceDiscount {
  id: string;
  /** yyyy-MM-dd, first and last night (inclusive). */
  from: string;
  to: string;
  pct: number;
  channels: GuestPriceChannel[];
  name: string | null;
}

export type PriceDiscountInput = { from: string; to: string; pct: number; channels: GuestPriceChannel[]; name?: string | null };

export interface PriceDiscountCreated {
  discount: PriceDiscount;
  /** Nights without a base price that took Booking's open price as their base. */
  filledFromBooking: number;
  /** Nights with no price anywhere: the discount waits there until a base price is set. */
  noPrice: string[];
  /** Nights where the discount stops at the minimum price. */
  atMin: string[];
}

export type GuestPriceChannel = 'booking' | 'airbnb';

/** What a channel adds to or takes from the guest's price, per property (null = not set). */
export interface ChannelProfile {
  channel: GuestPriceChannel;
  cleaningFee: number | null;
  vatIncludedPct: number | null;
  cityTaxPerGuestNight: number | null;
  /** Booking: discounts RentAI cannot read, typed in by hand. */
  extraDiscounts: { label: string; pct: number }[];
  weeklyPct: number | null;
  monthlyPct: number | null;
  /** Airbnb «Продолжительность поездки» other than 7 / 28 nights; filled in only by the daily Airbnb read. */
  stayDiscounts?: { nights: number; pct: number }[];
  /** Airbnb nightly prices until the API: weekday / Fri–Sat. */
  nightly: number | null;
  weekendNightly: number | null;
  isDefault: boolean;
}

export type ChannelProfileInput = Partial<Omit<ChannelProfile, 'channel' | 'isDefault'>>;

export interface PriceObservation {
  id: string;
  channel: GuestPriceChannel;
  scenario: 'min' | 'regular';
  checkIn: string;
  nights: number;
  guests: number;
  observedTotal: number;
  calculatedTotal: number;
  deltaPct: number;
  withinTolerance: boolean;
  createdAt: string;
}

export interface GuestPriceOverview {
  profiles: Record<GuestPriceChannel, ChannelProfile>;
  /** Hand-typed nightly prices: yyyy-MM-dd → price. */
  nightPrices: Record<GuestPriceChannel, Record<string, number>>;
  /** Newest first. */
  observations: PriceObservation[];
  /** ZODOMUS_PROMOTIONS_AIRBNB_DEALS_ENABLED; absent on an older server = off. */
  airbnbDealsEnabled?: boolean;
  /** Airbnb's own discounts typed in by hand; null = none. */
  airbnbDeals?: AirbnbDeals | null;
}

/** «Последняя минута» / «раннее бронирование» as set up in Airbnb (display only — nothing is sent). */
export interface AirbnbDeals {
  lastMinutePct: number | null;
  /** Bookings made 0…N days before arrival. */
  lastMinuteDays: number | null;
  earlyBirdPct: number | null;
  /** Bookings made N months or more before arrival. */
  earlyBirdMonths: number | null;
}

/** Discounts read from Airbnb (GET only). `enabled` false = the switch is off: the block is hidden. */
export interface AirbnbDiscountsRead extends AirbnbDeals {
  enabled: boolean;
  /** The property's listing is connected and may be read. */
  available: boolean;
  /** Shown only; false = they also fill in the fields below. */
  dryRun: boolean;
  triedAt: string | null;
  readAt: string | null;
  /** Last fill of the fields; the values shown were filled in when it equals `readAt`. */
  appliedAt: string | null;
  weeklyPct: number | null;
  monthlyPct: number | null;
  /** «Продолжительность поездки» other than 7 / 28 nights (absent on an older server). */
  stayDiscounts?: { nights: number; pct: number }[];
  /** Airbnb rules RentAI does not know, as sent. */
  other: string[];
  error: string | null;
}

export interface ObservationInput {
  channel: GuestPriceChannel;
  scenario: 'min' | 'regular';
  guests: number;
  observedTotal: number;
  clientTotal: number;
  input: GuestPriceInput;
}

/** «Сдано меньше belowPct% ночей → скидка discountPct%». */
export interface OccupancyTier {
  belowPct: number;
  discountPct: number;
}

export interface OccupancySettingsInput {
  /** Nights ahead that are counted, from today. */
  horizonDays: number;
  tiers: OccupancyTier[];
}

export interface OccupancyRow {
  propertyId: string;
  name: string;
  /** Inclusive yyyy-MM-dd window that was counted. */
  from: string;
  to: string;
  totalNights: number;
  bookedNights: number;
  occupancyPct: number;
  /** null = full enough, nothing suggested. */
  suggestedPct: number | null;
  /** Largest seasonal discount already on Booking inside the window. */
  current: { promotionId: string; name: string; discountPct: number; source: PromotionSource } | null;
  /** A discount of ours for these dates that was created but is not on Booking (skipped, failed, test). */
  notSent?: { promotionId: string; name: string; discountPct: number } | null;
  /** Why a suggested discount cannot be applied. */
  blocked: 'NOT_IN_PILOT' | 'NO_ACCESS' | null;
}

export interface OccupancyOverview {
  settings: OccupancySettingsInput & { isDefault: boolean };
  properties: OccupancyRow[];
  notOnBooking: number;
}

// ─── «Автоцены» (backend pricing-autoprice.service.ts) ───

export type AutoPriceWindow = { kind: 'next'; days: number } | { kind: 'month_end'; daysBefore: number };
/** «Не сдано от unsoldPct % → −pct %». */
export type AutoPriceDownTier = { unsoldPct: number; pct: number };
/** «Сдано от soldPct % → +pct %». */
export type AutoPriceUpTier = { soldPct: number; pct: number };

export interface AutoPriceSettingsInput {
  enabled: boolean;
  window: AutoPriceWindow;
  down: AutoPriceDownTier[];
  up: AutoPriceUpTier[];
}

export type AutoNightStatus = 'adjusted' | 'minimum' | 'booked' | 'typed' | 'no_base' | 'none';

export interface AutoNight {
  date: string;
  status: AutoNightStatus;
  pct: number;
  /** Booking price without the rule / with it; null when there is no base price. */
  before: number | null;
  after: number | null;
  /** Journal only: the night's adjustment was taken off. */
  cleared?: boolean;
}

export interface AutoPriceRow {
  propertyId: string;
  name: string;
  block: 'DATES_OFF' | 'NOT_ON_BOOKING' | 'NOT_IN_PILOT' | null;
  /** null while «остаток месяца» has not started (or the rule is off). */
  window: { from: string; to: string } | null;
  totalNights: number;
  bookedNights: number;
  soldPct: number;
  /** Signed percent of the rule today. */
  pct: number;
  nights: AutoNight[];
  cleared: string[];
}

export interface AutoPriceRunResult {
  changed: number;
  cleared: number;
  /** Booking requests; null in «Только показывать». */
  sent: number | null;
  failed: number;
  mismatched: number;
  error?: string;
}

export interface AutoPriceRun {
  id: string;
  propertyId: string;
  propertyName: string;
  runAt: string;
  dryRun: boolean;
  window: { from: string; to: string } | null;
  totalNights: number;
  bookedNights: number;
  pct: number;
  nights: AutoNight[];
  result: AutoPriceRunResult;
}

export interface AutoPriceOverview {
  /** «Только показывать»: the daily run only writes the journal. */
  dryRun: boolean;
  /** Local hour of the daily run in `timeZone` (Europe/Warsaw by default). */
  runHour: number;
  timeZone: string;
  settings: AutoPriceSettingsInput & { isDefault: boolean };
  properties: AutoPriceRow[];
  runs: AutoPriceRun[];
}

export interface PromotionStatsSummary {
  bookings: number;
  nights: number;
  cancellations: number;
  revenueByCurrency: Record<string, number>;
}

export interface PromotionTargetBrief {
  propertyId: string;
  desiredState: 'on' | 'off';
  state: PromotionTargetState;
  /** Booking lists the promotion. `state: 'on'` without it = sent, but not confirmed. */
  confirmed: boolean;
  lastErrorCode: string | null;
  stats: PromotionTargetStats | null;
}

export interface PromotionTargetStats {
  bookings: number | null;
  nights: number | null;
  revenue: number | null;
  currency: string | null;
  cancellations: number | null;
  at: string;
}

export interface PromotionSummary {
  id: string;
  name: string;
  source: PromotionSource;
  promotionType: string;
  discountPct: number;
  stayFrom: string | null;
  stayTo: string | null;
  activeWeekdays: BookingWeekday[] | null;
  protectMinPrice: boolean;
  status: 'active' | 'off';
  derivedStatus: 'active' | 'finished' | 'off';
  externalMeta: Record<string, unknown> | null;
  createdAt: string;
  /** `unconfirmed` is missing while an older backend is still being replaced during a deploy. */
  counts: Record<PromotionTargetState, number> & { total: number; unconfirmed?: number };
  stats: PromotionStatsSummary | null;
  /** Present when listed for one property (`?propertyId=`). */
  target?: PromotionTargetBrief;
}

export interface PromotionTarget {
  propertyId: string;
  propertyName: string;
  desiredState: 'on' | 'off';
  state: PromotionTargetState;
  confirmed: boolean;
  externalPromotionId: string | null;
  lastErrorCode: string | null;
  lastError: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  verifiedAt: string | null;
  verifyNote: string | null;
  stats: PromotionTargetStats | null;
  lastSyncedAt: string | null;
}

export interface PromotionEvent {
  id: string;
  createdAt: string;
  actorLabel: string;
  action: string;
  message: string;
  propertyId: string | null;
  details: Record<string, unknown> | null;
}

export interface PromotionDetail extends PromotionSummary {
  targets: PromotionTarget[];
  events: PromotionEvent[];
}

export interface PricingPropertyRow {
  id: string;
  name: string;
  timezone: string;
  bookingConnected: boolean;
  externalPropertyId: string | null;
  minPrice: number | null;
  geniusPct: number | null;
  /** Largest Mobile / Country rate seen on Booking — stacks on top of Genius and our discount. */
  targetingPct: number | null;
  /** false = pilot mode and the property is not in the list: nothing is sent to Booking for it. */
  inPilot: boolean;
  promotionsAccess: PromotionsAccess | null;
  promotionsAccessCode: string | null;
  /** What Zodomus answered on the last failed check. */
  promotionsAccessDetail: string | null;
  promotionsAccessCheckedAt: string | null;
}

export interface PriceToday {
  propertyId: string;
  date: string;
  price: number | null;
  geniusPct: number | null;
  geniusPrice: number | null;
  currency: string;
}

export interface PromotionInput {
  name?: string;
  discountPct: number;
  /** Inclusive yyyy-MM-dd. */
  stayFrom: string;
  /** Inclusive yyyy-MM-dd. */
  stayTo: string;
  weekdays?: BookingWeekday[] | null;
  propertyIds?: string[];
  protectMinPrice?: boolean;
}

export interface OverlapInfo {
  promotionId: string;
  name: string;
  discountPct: number;
  source: PromotionSource;
  from: string;
  to: string;
  propertyIds: string[];
  visible: 'new' | 'existing' | 'equal';
}

export interface PromotionPreview {
  eligible: { propertyId: string; name: string }[];
  excluded: { propertyId: string; name: string; reason: 'NO_BOOKING' | 'NO_ACCESS' | 'NOT_IN_PILOT' }[];
  overlaps: OverlapInfo[];
}

export interface CalendarPromotion {
  id: string;
  name: string;
  source: PromotionSource;
  promotionType: string;
  discountPct: number;
  from: string;
  to: string;
  activeWeekdays: BookingWeekday[] | null;
  /** Every guest gets it (not limited to members / app / a country). Older servers omit it. */
  publicDeal?: boolean;
  properties: { propertyId: string; state: PromotionTargetState; confirmed: boolean; errorCode: string | null }[];
}

export type SettingsItem = { propertyId: string; minPrice?: number | null; geniusPct?: number | null };

// ─── «Автоправила» ───────────────────────────────────────────────────────────

export type RuleUnit = 'day' | 'hour';
/** Hours of the day in the property time zone: start inclusive, end exclusive (0–24). */
export type BookTime = { start: number; end: number };

export interface RuleStepInput {
  discountPct: number;
  unit: RuleUnit;
  /** Guest books at most this many days / hours before check-in. */
  value: number;
  /** null = any time of the day. */
  bookTime: BookTime | null;
}

export interface RuleInput {
  name: string;
  steps: RuleStepInput[];
  weekdays?: BookingWeekday[] | null;
  horizonMonths: number;
  propertyIds?: string[];
  protectMinPrice?: boolean;
  /** Editing: create this rule, then switch the old one off. */
  replaceGroupId?: string;
}

export interface RuleStepView extends RuleStepInput {
  id: string;
  name: string;
  /** Objects where Booking stored the step differently from what was sent. */
  mismatch: number;
  status: 'active' | 'off';
  derivedStatus: 'active' | 'finished' | 'off';
  counts: Record<PromotionTargetState, number> & { total: number; unconfirmed?: number };
}

export interface RuleView {
  groupId: string;
  name: string;
  createdAt: string;
  weekdays: BookingWeekday[] | null;
  protectMinPrice: boolean;
  horizonMonths: number;
  stayFrom: string | null;
  stayTo: string | null;
  status: 'active' | 'off' | 'finished';
  counts: Record<PromotionTargetState, number> & { total: number };
  steps: RuleStepView[];
  /** `confirmed: false` — a step is switched on but Booking does not list it (yet). */
  properties: { propertyId: string; propertyName: string; state: PromotionTargetState; confirmed?: boolean }[];
  /** Only on the answer to «create»: things the user should know (e.g. the old rule could not be switched off). */
  warnings?: string[];
}

type Envelope<T> = { data: { data: T } };
const unwrap = <T>(p: Promise<Envelope<T>>): Promise<T> => p.then((r) => r.data.data);


// ─── «Снижение цены» (mirrors backend/src/pricing/lowering.util.ts) ─────────

export type LadderStep = { kind: 'days'; days: number; pct: number } | { kind: 'hour'; hour: number; pct: number };
export type LoweringSettings = {
  lead: { mode: 'off' | 'ladder' | 'smooth'; ladder: LadderStep[]; smooth: { startDays: number; maxPct: number } };
  occupancy: {
    mode: 'off' | 'pacing' | 'month';
    pacing: {
      windows: Array<{ fromDay: number; toDay: number; targetPct: number }>;
      stepPoints: number;
      stepPct: number;
      maxDownPct: number;
      maxUpPct: number;
    };
    month: { daysBefore: number; tiers: Array<{ unsoldPct: number; pct: number }> };
  };
  gap: { enabled: boolean; maxNights: number; pct: number };
  limits: { maxDiscountPct: number; maxRaisePct: number; checkInHour: number; countAirbnbDeals: boolean; horizonDays: number };
};
export type LoweringReason =
  | { kind: 'ladder'; pct: number; steps: LadderStep[] }
  | { kind: 'smooth'; pct: number }
  | { kind: 'gap'; pct: number }
  | { kind: 'pacing'; pct: number; fromDay: number; toDay: number; soldPct: number; targetPct: number }
  | { kind: 'month'; pct: number; month: string; unsoldPct: number }
  | { kind: 'cap'; pct: number }
  | { kind: 'airbnb_deal'; pct: number }
  | { kind: 'discount'; pct: number; channel: 'booking' | 'airbnb' };
export type LoweringNightStatus = 'changed' | 'minimum' | 'booked' | 'typed' | 'no_base' | 'none' | 'past';
export interface LoweringNight {
  date: string;
  daysTo: number;
  status: LoweringNightStatus;
  pctBooking: number;
  pctAirbnb: number;
  reasons: LoweringReason[];
  base: number | null;
  bookingBefore: number | null;
  bookingAfter: number | null;
  airbnbBefore: number | null;
  airbnbAfter: number | null;
}
export type LoweringOccupancy =
  | { kind: 'pacing'; fromDay: number; toDay: number; from: string; to: string; total: number; booked: number; soldPct: number; targetPct: number; pct: number }
  | { kind: 'month'; month: string; from: string; to: string; total: number; booked: number; unsoldPct: number; pct: number; active: boolean };
export type LoweringBlock = 'DATES_OFF' | 'NOT_ON_BOOKING' | 'NOT_IN_PILOT' | null;
export interface LoweringRow {
  propertyId: string;
  name: string;
  block: LoweringBlock;
  at: { day: string; hour: number };
  timeZone: string;
  minPrice: number | null;
  markup: { booking: number; airbnb: number };
  airbnbDeals: { lastMinutePct: number | null; lastMinuteDays: number | null; earlyBirdPct: number | null; earlyBirdMonths: number | null } | null;
  nights: LoweringNight[];
  occupancy: LoweringOccupancy[];
  toSet: number;
  toClear: string[];
}
export interface LoweringRunResult {
  changed: number;
  cleared: number;
  sent: number | null;
  failed: number;
  mismatched: number;
  held?: number;
  error?: string;
}
export interface LoweringRun {
  id: string;
  propertyId: string;
  propertyName: string;
  runAt: string;
  dryRun: boolean;
  nights: Array<LoweringNight | { date: string; cleared: true }>;
  result: LoweringRunResult;
}
export interface LoweringOverview {
  dryRun: boolean;
  replacesAutoPrice: boolean;
  airbnbOwnPrice: boolean;
  /** Not really sending, yet nights still carry a percent it stored while it did. */
  leftovers?: number;
  defaults: LoweringSettings;
  saved: { enabled: boolean; settings: LoweringSettings; isDefault: boolean; broken?: boolean };
  properties: LoweringRow[];
  runs: LoweringRun[];
}
export type LoweringAt = { day: string; hour: number };

export const pricingApi = {
  status: () => unwrap<PricingStatus>(apiClient.get('/pricing/status')),
  properties: () => unwrap<PricingPropertyRow[]>(apiClient.get('/pricing/properties')),
  updateSettings: (items: SettingsItem[]) =>
    unwrap<PricingPropertyRow[]>(apiClient.patch('/pricing/properties/settings', { items })),
  accessCheck: (propertyIds?: string[]) =>
    unwrap<{ started: number }>(
      apiClient.post('/pricing/properties/access-check', propertyIds ? { propertyIds } : {}),
    ),
  priceToday: (propertyId: string) =>
    unwrap<PriceToday>(apiClient.get(`/pricing/properties/${propertyId}/price-today`)),
  list: (propertyId?: string) =>
    unwrap<PromotionSummary[]>(
      apiClient.get('/pricing/promotions', { params: propertyId ? { propertyId } : undefined }),
    ),
  get: (id: string) => unwrap<PromotionDetail>(apiClient.get(`/pricing/promotions/${id}`)),
  preview: (input: PromotionInput, excludeId?: string) =>
    unwrap<PromotionPreview>(
      apiClient.post('/pricing/promotions/preview', input, { params: excludeId ? { excludeId } : undefined }),
    ),
  create: (input: PromotionInput) => unwrap<PromotionDetail>(apiClient.post('/pricing/promotions', input)),
  update: (id: string, input: Partial<PromotionInput>) =>
    unwrap<PromotionDetail>(apiClient.patch(`/pricing/promotions/${id}`, input)),
  setActive: (id: string, on: boolean) =>
    unwrap<PromotionDetail>(apiClient.post(`/pricing/promotions/${id}/${on ? 'activate' : 'deactivate'}`)),
  targetAction: (id: string, propertyId: string, action: 'activate' | 'deactivate' | 'retry') =>
    unwrap<PromotionDetail>(apiClient.post(`/pricing/promotions/${id}/properties/${propertyId}/${action}`)),
  calendar: (from: string, to: string) =>
    unwrap<CalendarPromotion[]>(apiClient.get('/pricing/calendar', { params: { from, to } })),
  rules: {
    list: () => unwrap<RuleView[]>(apiClient.get('/pricing/rules')),
    create: (input: RuleInput) => unwrap<RuleView>(apiClient.post('/pricing/rules', input)),
    setActive: (groupId: string, on: boolean) =>
      unwrap<RuleView>(apiClient.post(`/pricing/rules/${groupId}/${on ? 'activate' : 'deactivate'}`)),
    setPropertyActive: (groupId: string, propertyId: string, on: boolean) =>
      unwrap<RuleView>(
        apiClient.post(`/pricing/rules/${groupId}/properties/${propertyId}/${on ? 'activate' : 'deactivate'}`),
      ),
    resend: (groupId: string) => unwrap<RuleView>(apiClient.post(`/pricing/rules/${groupId}/resend`)),
  },
  occupancy: {
    get: () => unwrap<OccupancyOverview>(apiClient.get('/pricing/occupancy')),
    saveSettings: (input: OccupancySettingsInput) =>
      unwrap<OccupancyOverview>(apiClient.patch('/pricing/occupancy/settings', input)),
  },
  autoPrice: {
    get: () => unwrap<AutoPriceOverview>(apiClient.get('/pricing/auto-price')),
    saveSettings: (input: AutoPriceSettingsInput) =>
      unwrap<AutoPriceOverview>(apiClient.put('/pricing/auto-price/settings', input)),
  },
  lowering: {
    get: (at?: LoweringAt) => unwrap<LoweringOverview>(apiClient.get('/pricing/lowering', { params: at ?? {} })),
    preview: (settings: LoweringSettings, at?: LoweringAt) =>
      unwrap<LoweringOverview>(apiClient.post('/pricing/lowering/preview', at ? { settings, at } : { settings })),
    save: (input: { enabled: boolean; settings: LoweringSettings }) =>
      unwrap<LoweringOverview>(apiClient.put('/pricing/lowering/settings', input)),
  },
  basePrice: {
    get: (propertyId: string, from: string, to: string) =>
      unwrap<BasePriceOverview>(apiClient.get(`/pricing/base-prices/${propertyId}`, { params: { from, to } })),
    setRange: (propertyId: string, input: BasePriceRangeInput) =>
      unwrap<Record<string, number>>(apiClient.put(`/pricing/base-prices/${propertyId}`, input)),
    fillFromBooking: (propertyId: string, input: { from: string; to: string }) =>
      unwrap<{ filled: number; kept: number; notOpen: number }>(
        apiClient.post(`/pricing/base-prices/${propertyId}/fill-from-booking`, input),
      ),
    saveChannel: (
      propertyId: string,
      channel: GuestPriceChannel,
      input: Partial<Pick<ChannelPricing, 'markupPct' | 'singleGuestPct' | 'extraGuestPct'>>,
    ) => unwrap<ChannelPricing>(apiClient.put(`/pricing/base-prices/${propertyId}/channels/${channel}`, input)),
    previewBooking: (propertyId: string, input: { from: string; to: string }) =>
      unwrap<CalendarDatesPreview & { fingerprint: string }>(
        apiClient.post(`/pricing/base-prices/${propertyId}/booking/preview`, input),
      ),
    createDiscount: (propertyId: string, input: PriceDiscountInput) =>
      unwrap<PriceDiscountCreated>(apiClient.post(`/pricing/base-prices/${propertyId}/discounts`, input)),
    deleteDiscount: (propertyId: string, id: string) =>
      unwrap<{ from: string; to: string }>(apiClient.delete(`/pricing/base-prices/${propertyId}/discounts/${id}`)),
    /** `fingerprint` from the preview: the server refuses (409) when the prices changed since. */
    sendBooking: (propertyId: string, input: { from: string; to: string; fingerprint: string }) =>
      unwrap<CalendarDatesJob>(apiClient.post(`/pricing/base-prices/${propertyId}/booking/send`, input)),
  },
  guestPrice: {
    get: (propertyId: string, from: string, to: string) =>
      unwrap<GuestPriceOverview>(apiClient.get(`/pricing/guest-price/${propertyId}`, { params: { from, to } })),
    saveProfile: (propertyId: string, channel: GuestPriceChannel, input: ChannelProfileInput) =>
      unwrap<ChannelProfile>(apiClient.put(`/pricing/guest-price/${propertyId}/profiles/${channel}`, input)),
    setNightPrices: (propertyId: string, input: { channel: GuestPriceChannel; from: string; to: string; price: number | null }) =>
      unwrap<Record<string, number>>(apiClient.put(`/pricing/guest-price/${propertyId}/night-prices`, input)),
    saveAirbnbDeals: (propertyId: string, input: AirbnbDeals) =>
      unwrap<AirbnbDeals | null>(apiClient.put(`/pricing/guest-price/${propertyId}/airbnb-deals`, input)),
    addObservation: (propertyId: string, input: ObservationInput) =>
      unwrap<PriceObservation>(apiClient.post(`/pricing/guest-price/${propertyId}/observations`, input)),
  },
  airbnbDiscounts: {
    get: (propertyId: string) => unwrap<AirbnbDiscountsRead>(apiClient.get(`/pricing/airbnb-discounts/${propertyId}`)),
    read: (propertyId: string) => unwrap<AirbnbDiscountsRead>(apiClient.post(`/pricing/airbnb-discounts/${propertyId}/read`)),
  },
};
