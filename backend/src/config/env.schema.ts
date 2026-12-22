import { z } from 'zod';

/** `.env` often has `KEY=` (empty); that is not `undefined`, so `z.string().url().optional()` would fail. */
const optionalUrlEnv = () =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.string().url().optional(),
  );

const zodomusEnvFields = z.object({
  /** Explicit string enum — avoid z.coerce.boolean() on env strings (Boolean("false") === true). */
  ZODOMUS_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  ZODOMUS_API_USER: z.string().optional(),
  ZODOMUS_API_PASSWORD: z.string().optional(),
  ZODOMUS_BASE_URL: z.string().url().default('https://api.zodomus.com'),
  ZODOMUS_API_PASSWORD_CC: z.string().optional(),
  /** Zodomus property id for doc/zodomus/fetch-samples.mjs step 3 only (not used by Nest at runtime). */
  ZODOMUS_SAMPLE_PROPERTY_ID: z.string().optional(),
  /**
   * Webhook key from Zodomus backoffice (Development → Webhook Key).
   * Sent in the POST body by Zodomus on every reservation event.
   * If not set, webhook key validation is skipped (not recommended in production).
   */
  ZODOMUS_WEBHOOK_KEY: z.string().optional(),
  /** How often (minutes) to poll reservations-queue as a fallback to webhooks. Default: 360 (6 hours). */
  ZODOMUS_POLL_INTERVAL_MINUTES: z.coerce.number().min(1).max(1440).default(360),
  /**
   * Run one queue poll after boot (in addition to the recurring interval).
   * Without webhooks, otherwise the first recurring poll waits a full interval (e.g. 6h).
   */
  ZODOMUS_POLL_ON_STARTUP: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** Delay before the startup poll (ms). 0 = as soon as the event loop runs after init. Default: 20000. */
  ZODOMUS_INITIAL_POLL_DELAY_MS: z.coerce.number().int().min(0).max(600_000).default(20_000),
  /** Default price model for POST /property-activation (1 = Maximum/Single for Booking). */
  ZODOMUS_PRICE_MODEL_ID: z.coerce.number().int().positive().default(1),
  /** Default OTA channel id for queue sync and availability push (e.g. 1 = Booking.com). */
  ZODOMUS_DEFAULT_CHANNEL_ID: z.coerce.number().int().positive().default(1),
  /** Push computed availability to Zodomus after local booking changes. Default: true. */
  ZODOMUS_AUTO_PUSH_AVAILABILITY: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** How many future nights to send to POST /availability (max 730). Default: 366. */
  ZODOMUS_AVAILABILITY_HORIZON_DAYS: z.coerce.number().int().min(1).max(730).default(366),
  /** Coalesce rapid booking updates into one push per property (ms). 0 = no debounce. Default: 2000. */
  ZODOMUS_AVAILABILITY_PUSH_DEBOUNCE_MS: z.coerce.number().int().min(0).max(60_000).default(2000),
  /**
   * Minimum pause after each successful POST /availability (ms).
   * In inline mode (no Redis) this is the primary per-call throttle alongside the sliding-window rate limiter.
   * Default: 1500 ms — gives ~40 calls/min ceiling even without BullMQ.
   * In BullMQ mode the queue limiter is the primary control; this gap is an additional cushion.
   */
  ZODOMUS_AVAILABILITY_POST_GAP_MS: z.coerce.number().int().min(0).max(10_000).default(1500),
  /**
   * Max POST /availability calls per minute.
   * BullMQ mode: applied as the queue worker rate limiter (concurrency=1).
   * Inline mode (no Redis): applied as an in-memory sliding-window rate limiter.
   * Default: 40 (conservative; Zodomus sandbox is more sensitive than production).
   */
  ZODOMUS_AVAILABILITY_MAX_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(40),
  /** Retry properties with zodomusAvailabilityDirty on this interval (minutes). Default: 15. */
  ZODOMUS_AVAILABILITY_DIRTY_RETRY_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  /** Nightly full availability push for all Zodomus-linked properties (drift guard). Default: true. */
  ZODOMUS_AVAILABILITY_NIGHTLY_FULL_PUSH: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** UTC hour (0–23) to run nightly push. Default: 3. */
  ZODOMUS_AVAILABILITY_NIGHTLY_HOUR_UTC: z.coerce.number().int().min(0).max(23).default(3),
  /** Pause between properties during dirty retry / nightly (ms). Default: 1000. */
  ZODOMUS_AVAILABILITY_BATCH_GAP_MS: z.coerce.number().int().min(0).max(60_000).default(1000),
  /** Pause between GET /reservations calls when draining the queue (rate-limit / channel throttling). Default: 400. */
  ZODOMUS_QUEUE_ITEM_DELAY_MS: z.coerce.number().int().min(0).max(30_000).default(400),
  /** Persistent backoff for queue polling after repeated transient sync errors on one listing. Default: 30. */
  ZODOMUS_SYNC_SOFT_BACKOFF_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
  /** Persistent quarantine for permanent listing/property errors (invalid id, inactive). Default: 1440 (1 day). */
  ZODOMUS_SYNC_PERMANENT_BLOCK_MINUTES: z.coerce.number().int().min(5).max(10_080).default(1440),
  /** Per-attempt HTTP timeout for Zodomus upstream fetch (ms). Retries use a fresh timer each attempt. Default: 30000. */
  ZODOMUS_FETCH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  /**
   * Timeout for heavy GET /reservations-summary (all future bookings).
   * Zodomus often exceeds the general fetch timeout on this path. Default: 60000.
   */
  ZODOMUS_SUMMARY_TIMEOUT_MS: z.coerce.number().int().min(5000).max(180_000).default(60_000),
  /**
   * Global ceiling for ALL Zodomus HTTP calls (GET+POST) per process per minute.
   * Serializes concurrency to 1 in ZodomusClient. Default: 20 (partner: no bursts >10/sec).
   */
  ZODOMUS_MAX_REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).max(120).default(20),
  /**
   * Min pause between calendar GET /availability overlay fetches for different properties (ms).
   * One property at a time; cache hits skip the gap. Default: 10000.
   */
  ZODOMUS_CALENDAR_OVERLAY_GAP_MS: z.coerce.number().int().min(0).max(120_000).default(10_000),
  /**
   * Stored Booking snapshot: a background job reads Booking (GET /availability) into ota_ari_days and the calendar
   * reads the table instead of asking Zodomus while the person waits. Off by default (calendar reads Zodomus live,
   * as before). Needs the migration 1779200000000-ota-ari-snapshot.
   */
  ZODOMUS_ARI_SNAPSHOT_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** Comma-separated RentAI property ids read through the snapshot; empty = every linked property. */
  ZODOMUS_ARI_SNAPSHOT_PROPERTY_IDS: z.string().default(''),
  /**
   * Pause between two snapshot reads (one GET /availability window each), ms. Default 10000 — the same as the
   * live calendar read; leaves most of ZODOMUS_MAX_REQUESTS_PER_MINUTE to writes, queue polls and webhooks.
   */
  ZODOMUS_ARI_SNAPSHOT_GAP_MS: z.coerce.number().int().min(0).max(120_000).default(10_000),
  /** Near range (refreshed often), days from today. Default 90. */
  ZODOMUS_ARI_SNAPSHOT_NEAR_DAYS: z.coerce.number().int().min(14).max(180).default(90),
  /** Whole range kept, days from today. Default 365. */
  ZODOMUS_ARI_SNAPSHOT_FAR_DAYS: z.coerce.number().int().min(14).max(500).default(365),
  /** How often the near range is read again, minutes. Default 60. */
  ZODOMUS_ARI_SNAPSHOT_NEAR_REFRESH_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  /** How often the far range is read again, hours. Default 24. */
  ZODOMUS_ARI_SNAPSHOT_FAR_REFRESH_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  /**
   * Booking.com promotions («Цены → Скидки»). Off by default: no cron, API answers 503, UI hidden.
   * Deploying the code changes nothing on Booking until this is set to true.
   */
  ZODOMUS_PROMOTIONS_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * Dry run (default true): read-only calls to Zodomus (access check, sync, room-rates, prices) are made,
   * but nothing is created, changed or deactivated on Booking — the would-be payloads go to the history.
   * Writes require BOTH ZODOMUS_PROMOTIONS_ENABLED=true and ZODOMUS_PROMOTIONS_DRY_RUN=false.
   */
  ZODOMUS_PROMOTIONS_DRY_RUN: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * Pilot: comma-separated properties allowed to receive promotion writes — RentAI property UUIDs
   * and/or Booking hotel ids (the number shown in the extranet). Empty = all properties.
   * Deactivation is never blocked by the allowlist.
   */
  ZODOMUS_PROMOTIONS_PROPERTY_ALLOWLIST: z.string().optional(),
  /** Zodomus channel id treated as Booking.com for promotions. Default: 1. */
  ZODOMUS_PROMOTIONS_CHANNEL_ID: z.coerce.number().int().positive().default(1),
  /** How often (minutes) to reconcile promotions with Booking (statuses, stats, extranet deals, access). Default: 30. */
  ZODOMUS_PROMOTIONS_SYNC_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
  /** Queue tick (seconds) for pending promotion writes; changes also kick the queue immediately. Default: 60. */
  ZODOMUS_PROMOTIONS_QUEUE_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  /** Pause between properties in the promotions queue / sync (ms), on top of the global Zodomus limiter. Default: 2000. */
  ZODOMUS_PROMOTIONS_GAP_MS: z.coerce.number().int().min(0).max(60_000).default(2000),
  /**
   * «Цены → Автоправила»: automatic last-minute discounts (Booking «Last-minute» deals with a booking
   * time window). Off by default; needs ZODOMUS_PROMOTIONS_ENABLED=true too. While off the API answers 503,
   * the UI tab is hidden and rule steps are never sent to Booking.
   */
  ZODOMUS_PROMOTIONS_AUTORULES_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Цены → Заполненность»: discount suggestions by how many nights are booked. Off by default; needs
   * ZODOMUS_PROMOTIONS_ENABLED=true and the migration 1778400000000-pricing-occupancy-settings. While off
   * the API answers 503, the UI tab is hidden and the new table is never read.
   */
  ZODOMUS_PROMOTIONS_OCCUPANCY_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Цена для гостя» in the calendar of one property: what a guest really pays on Booking and Airbnb
   * (discounts, cleaning, VAT) and calibration against the channel. Read-only towards the channels.
   * Off by default; needs ZODOMUS_PROMOTIONS_ENABLED=true and the migration 1778600000000-pricing-guest-price.
   * While off the API answers 503, the panel is hidden and the new tables are never read.
   */
  ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Цены → базовая цена» in the calendar of one property: the property's own nightly price, channel
   * markups, prices typed per night, and «Отправить в Booking» (through the «Открыть / закрыть даты» runs —
   * needs ZODOMUS_CALENDAR_DATES_ENABLED too; writes also need ZODOMUS_PROMOTIONS_DRY_RUN=false and the
   * pilot list). Off by default; needs ZODOMUS_PROMOTIONS_ENABLED=true, ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED=true
   * and the migration
   * 1778700000000-pricing-base-price. While off the API answers 503 and the new tables are never read.
   */
  ZODOMUS_PROMOTIONS_BASE_PRICE_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Цены → Автоцены»: once a day the base price of free nights follows how full the property is (the
   * tenant's rule), then goes to Booking like «Отправить в Booking». Off by default; needs
   * ZODOMUS_PROMOTIONS_BASE_PRICE_ENABLED=true, ZODOMUS_CALENDAR_DATES_ENABLED=true and the migration
   * 1778800000000-pricing-auto-price. Only properties of the pilot list (ZODOMUS_PROMOTIONS_PROPERTY_ALLOWLIST,
   * empty = none). While off the API answers 503, the tab is hidden and the new tables are never read.
   */
  ZODOMUS_PROMOTIONS_AUTOPRICE_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Скидка» on top of the base price: lowers the Booking / Airbnb price of the chosen nights by N % without
   * a Booking promotion (Basic stays separate). Needs ZODOMUS_PROMOTIONS_BASE_PRICE_ENABLED=true and the
   * migration 1779000000000-pricing-discounts. While off the API answers 503 and the table is never read.
   */
  ZODOMUS_PROMOTIONS_DISCOUNTS_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * Airbnb's own «последняя минута» / «раннее бронирование», typed in by hand in «Настройки площадок», shown in the A line
   * and «Цена для гостя» (display only — nothing sent). Needs ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED=true and the
   * migration 1779100000000-pricing-airbnb-deals. Off: the table is never read.
   */
  ZODOMUS_PROMOTIONS_AIRBNB_DEALS_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Цены → Снижение цены»: every hour the standard price of free nights goes down as the arrival comes closer
   * (steps by days and by hours of the arrival day, or a smooth slide), with how full the property is (down or up)
   * and on short gaps between bookings — within the largest discount and the minimum price. Sent to Booking like
   * «Отправить в Booking» and to Airbnb's own price (ZODOMUS_AIRBNB_PRICE_FROM_BASE). While it really sends, it takes
   * the place of «Автоцены». Off by default; needs ZODOMUS_PROMOTIONS_BASE_PRICE_ENABLED=true and the migration
   * 1779500000000-pricing-lowering. Only properties of the pilot list. While off the API answers 503 and the tab is hidden.
   */
  ZODOMUS_PROMOTIONS_LOWERING_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Только показывать» for «Снижение цены» (default true): the page shows the plan, the journal says what would be
   * done; nothing is stored or sent. Sending also needs ZODOMUS_PROMOTIONS_DRY_RUN=false.
   */
  ZODOMUS_PROMOTIONS_LOWERING_DRY_RUN: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Только показывать» for «Автоцены» (default true): runs write the journal of what they would do, nothing
   * reaches Booking and no adjustment is stored. Sending also needs ZODOMUS_PROMOTIONS_DRY_RUN=false.
   */
  ZODOMUS_PROMOTIONS_AUTOPRICE_DRY_RUN: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * Hour of the daily «Автоцены» run in ZODOMUS_PROMOTIONS_AUTOPRICE_TZ (local time, summer and winter time
   * followed). Default 6 — 06:00 in Warsaw, where the pilot properties are.
   */
  ZODOMUS_PROMOTIONS_AUTOPRICE_HOUR: z.coerce.number().int().min(0).max(23).default(6),
  /** IANA time zone of that hour. Default Europe/Warsaw; empty or unknown also falls back to it (never stops the boot). */
  ZODOMUS_PROMOTIONS_AUTOPRICE_TZ: z.string().optional(),
  /**
   * Airbnb through Zodomus (channel 3): connect the owner's Airbnb host (POST /airbnb-host-activation → the
   * host allows on airbnb.com → host-status), read its listings. Writes to Airbnb only for the pilot listing
   * hard-coded in airbnb-pilot.util.ts. Off by default: API answers 503 and the table is never read. Needs
   * ZODOMUS_ENABLED=true and the migration 1778900000000-zodomus-airbnb-hosts.
   */
  ZODOMUS_AIRBNB_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * Airbnb price from RentAI (owner's rule 2026-11-05): a night's price on the pilot listing = the price typed
   * for Airbnb, else the base price with the Airbnb markup; saving either sends those nights to Airbnb at once.
   * Off by default: Airbnb keeps the Booking rule (Booking price − biggest Basic), sent only with Booking.
   */
  ZODOMUS_AIRBNB_PRICE_FROM_BASE: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * A booking cancelled in RentAI reopens its nights on Airbnb too: nights held closed on Airbnb because Booking
   * was closed under the booking are read from Booking again and sent open with their price (Zgoda 13 Lite,
   * 2026-12-09: Booking reopened, Airbnb stayed closed until a full send). Off by default: such nights wait for
   * «Отправить в Airbnb», as before.
   */
  ZODOMUS_AIRBNB_REOPEN_FREED_NIGHTS: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * Discounts set up in Airbnb (weekly, monthly, last minute, early booking) are read once a day for the pilot
   * listings (GET only) and shown in «Настройки площадок». Off by default. Needs ZODOMUS_AIRBNB_ENABLED,
   * ZODOMUS_PROMOTIONS_GUEST_PRICE_ENABLED and the migration 1779300000000-airbnb-discount-reads.
   */
  ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** «Только показывать» (default true): what was read is shown but does not replace the hand-typed discounts. */
  ZODOMUS_AIRBNB_READ_DISCOUNTS_DRY_RUN: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** RentAI property ids to read, comma-separated; empty = every pilot listing. */
  ZODOMUS_AIRBNB_READ_DISCOUNTS_PROPERTY_IDS: z.string().optional(),
  /**
   * «Гость не приехал» in the booking card: a confirmed booking whose stay has started is marked NO_SHOW and its
   * nights from today go back on sale on Booking (1 room over the still-active booking, as the manager does in the
   * extranet), «Гость всё-таки приехал» takes it back while the nights are not resold. Off by default: no buttons,
   * and a NO_SHOW booking keeps blocking Booking as before.
   */
  BOOKING_NO_SHOW_RESELL_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Открыть / закрыть даты на Booking» in the calendar: opens (or closes) nights on the main Booking rate
   * with POST /rates `closed`, at the price the person gives. Off by default: API answers 503, UI hidden.
   */
  ZODOMUS_CALENDAR_DATES_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /**
   * «Автопродление календаря»: once a day opens the nights that newly enter «today + N days», per property.
   * Off by default; needs ZODOMUS_CALENDAR_DATES_ENABLED=true and the migration
   * 1778500000000-calendar-auto-open-settings.
   */
  ZODOMUS_CALENDAR_AUTO_OPEN_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** Auto-extension only reports what it would open (default true). */
  ZODOMUS_CALENDAR_AUTO_OPEN_DRY_RUN: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** UTC hour of the daily auto-extension run (after the 03:00 availability reconcile). Default: 4. */
  ZODOMUS_CALENDAR_AUTO_OPEN_HOUR_UTC: z.coerce.number().int().min(0).max(23).default(4),
  /**
   * «Открыть» (manual and auto-extension) also sends rooms for sale (POST /availability-multiple, from RentAI
   * bookings) for the nights it opened. Opening the rate alone leaves a night closed on Booking while its room
   * count is 0 / not set. Off by default: the count then waits for the nightly availability reconcile.
   */
  ZODOMUS_CALENDAR_OPEN_PUSHES_AVAILABILITY: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
  /** After create: read the promotion back and check rooms/rate were applied. Default: true. */
  ZODOMUS_PROMOTIONS_VERIFY: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
});

const icalEnvFields = z.object({
  /** How often (minutes) to re-import all iCal URLs. Default: 60. */
  ICAL_POLL_INTERVAL_MINUTES: z.coerce.number().min(1).max(1440).default(60),
});

const whatsappEnvFields = z.object({
  /** Meta webhook verify token (GET hub.verify_token). */
  WHATSAPP_VERIFY_TOKEN: z.string().optional(),
  /** App Secret from Meta — HMAC SHA256 of raw body (`X-Hub-Signature-256`). Recommended in production. */
  WHATSAPP_APP_SECRET: z.string().optional(),
  /** Fallback token when property has no `whatsappAccessToken`. */
  WHATSAPP_DEFAULT_ACCESS_TOKEN: z.string().optional(),
  WHATSAPP_GRAPH_API_VERSION: z.string().default('v21.0'),
  /**
   * When false: inbound WhatsApp still creates guest messages and inbox rows, but no LLM reply and no Cloud API send;
   * thread goes to needs_human and Telegram escalation if configured. Default true.
   */
  INBOUND_WHATSAPP_AI_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
});

const r2EnvFields = z.object({
  /** Cloudflare account id (dashboard); optional at runtime — R2 S3 API uses R2_ENDPOINT + keys. */
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),
  /** S3 API endpoint, e.g. https://<ACCOUNT_ID>.r2.cloudflarestorage.com */
  R2_ENDPOINT: optionalUrlEnv(),
  /**
   * Path-style requests: `https://<account>.r2.cloudflarestorage.com/<bucket>/<key>`.
   * Default true — many R2 S3 API tokens return AccessDenied with virtual-hosted style only.
   * Set false only if you explicitly need `bucket.<account>.r2.cloudflarestorage.com`.
   */
  R2_FORCE_PATH_STYLE: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
});

const resendEnvFields = z.object({
  RESEND_API_KEY: z.string().optional(),
  /** Svix signing secret from Resend inbound webhook. Omit in dev to skip verification (not for production). */
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),
  RESEND_INBOUND_DOMAIN: z.string().optional(),
  /** Default owner (user UUID) for inbound email when not resolved from routing. Required for POST /webhooks/resend to work. */
  RESEND_DEFAULT_OWNER_ID: z.string().uuid().optional(),
  /**
   * Property UUID for mirroring **direct** (non-OTA) inbound email into the chat inbox when routing gives no listing.
   * Booking/Airbnb never use this as a fallback after failed hotel/reservation/name match — inbox sync is skipped instead.
   */
  RESEND_INBOUND_PROPERTY_ID: z.string().uuid().optional(),
  /**
   * When false: inbound Resend email still creates/updates the thread and guest message + chat inbox sync,
   * but no LLM draft, no auto email reply to the guest, no AI assistant row in chat.
   * Staff replies (UI/Telegram) unchanged. Default true.
   */
  INBOUND_EMAIL_AI_AUTO_REPLY_ENABLED: z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default('true')
    .transform((v) => v === 'true' || v === '1' || v === 'yes'),
});

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().default(3000),
    /**
     * HTTP bind address. Default `::` (dual-stack: IPv4 + IPv6) so `localhost` → [::1] works with cloudflared on Windows.
     * Use `0.0.0.0` only if you need IPv4-only and point cloudflared at `http://127.0.0.1:PORT` instead of `localhost`.
     */
    HOST: z.string().default('::'),

    DATABASE_URL: z.string().url(),

    JWT_SECRET: z.string().min(16),
    JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
    JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),

    /** When true (production): httpOnly cookies use SameSite=None; Secure — required for SPA on another origin (e.g. Vercel) talking to API on Render. */
    AUTH_COOKIE_CROSS_SITE: z.coerce.boolean().default(false),

    /**
     * When false, `POST /auth/register` returns 403. Use in production to close public sign-up
     * (invite-only / admin-provisioned tenants).
     */
    AUTH_PUBLIC_REGISTRATION_ENABLED: z
      .enum(['true', 'false', '1', '0', 'yes', 'no'])
      .default('true')
      .transform((v) => v === 'true' || v === '1' || v === 'yes'),

    AI_PROVIDER: z.enum(['deepseek', 'openai']).default('deepseek'),
    DEEPSEEK_API_KEY: z.string().optional(),
    DEEPSEEK_BASE_URL: z.string().url().default('https://api.deepseek.com'),
    OPENAI_API_KEY: z.string().optional(),

    /** Whisper STT: default language hint (ISO 639-1). Client may override via multipart `language`. */
    VOICE_PARSE_LANGUAGE: z.string().optional().default('ru'),
    VOICE_PARSE_WHISPER_MODEL: z.string().optional().default('whisper-1'),
    /** LLM for voice JSON extraction (defaults: gpt-4o-mini / deepseek-chat). */
    VOICE_PARSE_LLM_MODEL: z.string().optional(),
    /**
     * OpenAI-compatible speech-to-text (Whisper) base URL, e.g. https://api.openai.com/v1 or https://api.groq.com/openai/v1.
     * Use with `VOICE_PARSE_STT_API_KEY`. DeepSeek chat API does not include STT — point this at a Whisper host.
     */
    VOICE_PARSE_STT_BASE_URL: optionalUrlEnv(),
    /** API key for `VOICE_PARSE_STT_BASE_URL` only. */
    VOICE_PARSE_STT_API_KEY: z.string().optional(),
    /** Groq Cloud — `whisper-large-v3` STT for `POST /tasks/voice-parse` (OpenAI-compatible client). */
    GROQ_API_KEY: z.string().optional(),
    /** Groq transcription model (default: whisper-large-v3). */
    VOICE_PARSE_GROQ_WHISPER_MODEL: z.string().optional().default('whisper-large-v3'),

    VOICE_PROVIDER: z.enum(['google', 'yandex', 'openai']).default('google'),
    GOOGLE_TTS_KEY: z.string().optional(),

    STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_PATH: z.string().default('./uploads'),

    CORS_ORIGINS: z
      .string()
      .default('http://localhost:3001,http://localhost:3012,http://localhost:3013'),

    /** Client/manager bot: guest chat escalations, owner alerts. Webhook: POST /api/v1/telegram/webhook */
    TELEGRAM_BOT_TOKEN: z.string().optional(),
    TELEGRAM_WEBHOOK_SECRET: z.string().optional(),
    /** Legacy: staff invite username if TELEGRAM_STAFF_BOT_USERNAME unset. Prefer staff-specific vars. */
    TELEGRAM_BOT_USERNAME: z.string().optional(),
    /** Staff bot: tasks, invites, TMA, cleaner notifications. Webhook: POST /api/v1/telegram/staff-webhook */
    TELEGRAM_STAFF_BOT_TOKEN: z.string().optional(),
    TELEGRAM_STAFF_BOT_USERNAME: z.string().optional(),
    TELEGRAM_STAFF_WEBHOOK_SECRET: z.string().optional(),
    /** Public HTTPS URL of the Telegram Mini App (e.g. https://app.example.com/ru/tma/tasks). */
    TELEGRAM_MINI_APP_URL: optionalUrlEnv(),
    /** Staff Mini App (frontend-staff) HTTPS base URL. Не подставляется из TELEGRAM_MINI_APP_URL — иначе откроется гостевой /tma. */
    TELEGRAM_STAFF_MINI_APP_URL: optionalUrlEnv(),
    /**
     * Manager web dashboard base URL for Telegram incident buttons (e.g. https://app.example.com/en/dashboard).
     * Must be HTTPS in production. Path `/incidents?incident=<uuid>` is appended.
     */
    MANAGER_WEB_APP_URL: optionalUrlEnv(),

    /** Redis URL for BullMQ (Telegram escalation queue). If unset, escalations use inline retries only. */
    REDIS_URL: z.string().optional(),
    /** Expose GET /api/v1/metrics (Prometheus). Default false. */
    METRICS_ENABLED: z
      .enum(['true', 'false', '1', '0', 'yes', 'no'])
      .default('false')
      .transform((v) => v === 'true' || v === '1' || v === 'yes'),

    FF_VOICE_ENABLED: z.coerce.boolean().default(false),
    FF_REALTIME_CALLS_ENABLED: z.coerce.boolean().default(false),

    /**
     * When true: AI generates a reply but does not deliver it to the guest until a manager
     * approves (or edits and approves) in the inbox. Default false — production auto-send unchanged.
     * Use explicit true/false strings — z.coerce.boolean() treats "false" as true.
     */
    AI_REPLY_REQUIRES_APPROVAL: z
      .enum(['true', 'false', '1', '0', 'yes', 'no'])
      .default('false')
      .transform((v) => v === 'true' || v === '1' || v === 'yes'),

    // ─── Inbound Voice (AI call handling) ────────────────────────────────────
    /** Which voice telephony provider to use for inbound calls. */
    INBOUND_VOICE_PROVIDER: z.enum(['retell', 'vapi']).default('retell'),

    /** Retell AI API key (https://retellai.com) */
    RETELL_API_KEY: z.string().optional(),
    /** Retell webhook signing secret (defaults to RETELL_API_KEY if unset) */
    RETELL_WEBHOOK_SECRET: z.string().optional(),
    /** Retell agent ID used for inbound calls (get from Retell dashboard) */
    RETELL_AGENT_ID: z.string().optional(),
    /** Retell inbound phone number in E.164 format (for display / readiness checks) */
    RETELL_INBOUND_NUMBER: z.string().optional(),
    /**
     * Public HTTPS base URL of this backend (e.g. https://api.example.com).
     * Used to display webhook URL in manager Go-live / Settings UI.
     */
    PUBLIC_BACKEND_URL: optionalUrlEnv(),

    /** Vapi API key (https://vapi.ai) */
    VAPI_API_KEY: z.string().optional(),
    /** Vapi webhook signing secret */
    VAPI_WEBHOOK_SECRET: z.string().optional(),

    /**
     * Comma-separated DID→propertyId mapping: +79991234567:uuid1,+79997654321:uuid2
     * Used by VoiceSessionService to resolve which property received the call.
     */
    INBOUND_DID_PROPERTY_MAP: z.string().optional(),

    /**
     * Phone number to transfer call to on hard handoff (E.164 format).
     * Typically the on-call manager's mobile number.
     */
    HANDOFF_TRANSFER_NUMBER: z.string().optional(),

    /**
     * Set to "true" to allow POST /knowledge-base/:propertyId/dev/clear-all when NODE_ENV is not development.
     * Trusted staging only; never enable on public production.
     */
    KB_DEV_ALLOW_CLEAR: z.string().optional(),

    /**
     * Set to "true" to allow POST/GET `/api/v1/ai-chat/test-intent*` when NODE_ENV is not development.
     * Trusted staging only; keep disabled on public production.
     */
    AI_INTENT_TESTING_ALLOW: z.string().optional(),
  })
  .merge(zodomusEnvFields)
  .merge(icalEnvFields)
  .merge(whatsappEnvFields)
  .merge(resendEnvFields)
  .merge(r2EnvFields)
  .refine(
    (d) => !d.ZODOMUS_ENABLED || (!!d.ZODOMUS_API_USER && !!d.ZODOMUS_API_PASSWORD),
    {
      message: 'ZODOMUS_API_USER and ZODOMUS_API_PASSWORD required when ZODOMUS_ENABLED=true',
    },
  )
  .refine(
    (d) => {
      const r2Required = [
        d.R2_ENDPOINT,
        d.R2_ACCESS_KEY_ID,
        d.R2_SECRET_ACCESS_KEY,
        d.R2_BUCKET_NAME,
      ];
      const anySet = r2Required.some((v) => v != null && String(v).trim() !== '');
      const allSet = r2Required.every((v) => v != null && String(v).trim() !== '');
      return !anySet || allSet;
    },
    {
      message:
        'R2: set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_NAME together, or omit all for local dev without inbound attachment uploads',
    },
  );

export type EnvConfig = z.infer<typeof envSchema>;
