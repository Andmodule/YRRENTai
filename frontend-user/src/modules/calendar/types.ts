export type BookingStatus = 'confirmed' | 'pending' | 'cleaning' | 'blocked' | 'cancelled';
export type BookingChannel = 'booking' | 'airbnb' | 'direct' | 'other';

export type OtaCalendarRestrictionHint = {
  date: string;
  kind: 'closed' | 'minStay' | 'closedOnArrival' | 'closedOnDeparture';
  minStay?: number;
};

export interface Property {
  uuid: string;
  title: string;
  avatarUrl?: string;
  /** CRM property currency (ISO 4217). */
  currency?: string;
  /** Объект привязан к Zodomus (можно синхронизировать OTA). */
  zodomusLinked?: boolean;
  /** Внешний id Zodomus (если задан). */
  zodomusPropertyId?: string | null;
  /** Persisted Zodomus channel status. */
  zodomusStatus?: string | null;
  zodomusStatusDetail?: string | null;
  /** Nights closed on channel inventory (not covered by a local booking). */
  otaBlockedDays?: string[];
  /** Rate restriction hints from Zodomus GET /availability. */
  otaRestrictions?: OtaCalendarRestrictionHint[];
  /** Nightly rack prices from channel (major units). Standard preferred — not Genius B2C. */
  otaNightlyPrices?: Record<string, number>;
  /** Cheapest open eligible rate (excludes weekly/monthly/LOS); still without Genius. */
  otaNightlyPricesFrom?: Record<string, number>;
  /** Cheapest rate that is open for sale that night — what a guest can book (no closed rates). */
  otaNightlyPricesFromOpen?: Record<string, number>;
  /** Rate that won for otaNightlyPrices per night. */
  otaNightlyPriceMeta?: Record<string, { rateId: string | null; rateName: string | null }>;
  /** Currency from Zodomus ARI when present. */
  otaCurrency?: string | null;
  /** Live ARI fetch failed for all linked channels. */
  ariUnavailable?: boolean;
  /** Stored Booking snapshot: when the oldest night shown was read from Booking (ISO). */
  otaAriFetchedAt?: string | null;
  /** Stored Booking snapshot: some nights are not read from Booking yet. */
  otaAriPending?: boolean;
  /** Stored Booking snapshot: just sent to Booking, re-read in ~half a minute. */
  otaAriRefreshing?: boolean;
  /** Stored Booking snapshot: late for its normal refresh (Booking / Zodomus keeps failing). */
  otaAriStale?: boolean;
}

export interface Reservation {
  uuid: string;
  externalId: string;
  /** Бронь пришла из Zodomus OTA sync. */
  fromOta?: boolean;
  /** Synthetic bar from channel availability=0 (not a CRM booking). */
  otaInventoryBlock?: boolean;
  propertyId: string;
  guestName: string;
  guestEmail?: string | null;
  guestPhone?: string | null;
  guestsCount?: number | null;
  guestsAdults?: number | null;
  guestsChildren?: number | null;
  notes?: string | null;
  /** Team-only; not overwritten by OTA sync. */
  internalNotes?: string | null;
  paymentStatus?: 'unpaid' | 'partial' | 'paid';
  /** From OTA (Zodomus) when channel sends payment / payout type. */
  otaPaymentHint?: string | null;
  /** Manual direct booking source; only when channel is direct. */
  directSource?: string | null;
  channel: BookingChannel;
  status: BookingStatus;
  totalPrice: number;
  currency: string;
  checkIn: string;
  checkOut: string;
  chatThreadId: string | null;
  /** Inbound OTA booking overlaps another blocking booking. */
  overbookingConflict?: boolean;
  overbookingConflictWithBookingId?: string | null;
  /** «Гость не приехал» was marked (server status NO_SHOW; `status` is then `cancelled`). */
  noShow?: boolean;
  /** Booking card action (server decides; BOOKING_NO_SHOW_RESELL_ENABLED): mark no-show, take it back, none. */
  noShowAction?: 'mark' | 'undo' | null;
}

export interface CalendarDateRange {
  start: Date;
  end: Date;
}

export interface CalendarFilters {
  propertyQuery: string;
  channelFilter: BookingChannel | 'all';
  statusFilter: BookingStatus | 'all';
}
