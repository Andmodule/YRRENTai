# Booking snapshot for the calendar (ZODOMUS_ARI_SNAPSHOT_ENABLED)

## Why

The calendar asked Zodomus (GET /availability) for every linked property while the person waited, one
property per ≥ 10 s (`ZODOMUS_CALENDAR_OVERLAY_GAP_MS`) and an in-memory cache of 10 min keyed by the exact
date window. 5 properties ≈ 40–60 s on a cold open; 50 properties ≈ 9 min. Every scroll to new dates and every
restart started over.

## How it works now (flag on)

- **Table** `ota_ari_days` — one row per property × night: closed, main price, cheapest / cheapest open price,
  rate, restrictions, currency, `fetchedAt`. `ota_ari_sync_state` — per property: last near / far read, «write
  pending», last error, failures in a row.
- **Background read** (`AriSnapshotService`, every 30 s checks what is due, one job at a time):
  - near range — yesterday … today + 90 days — every 60 min;
  - far range — … today + 365 days — every 24 h;
  - after RentAI writes to Booking for a property (POST /rates, /availability, /availability-multiple,
    promotions — event `zodomus.ari.written` from `ZodomusService`): its near range, 15 s after the last write;
  - one GET /availability window (≤ 28 nights) per read, `ZODOMUS_ARI_SNAPSHOT_GAP_MS` (10 s, as the live read) apart, through the
    same one-at-a-time gate as the live overlay and the client limiter (`ZODOMUS_MAX_REQUESTS_PER_MINUTE`);
  - a failed read keeps what is stored and retries after 5, 10, 20 … min (max 2 h);
  - a Booking listing Zodomus sync has put on hold (`zodomusSyncBlockedUntil`) is skipped until released.
- **Calendar** (`CalendarService.getCalendarData`) reads the table for covered properties — one query, no Zodomus
  call — and the rest live, as before. Nights before yesterday are not shown (as live). Extra fields:
  `otaAriFetchedAt` (oldest read shown), `otaAriPending` (not read yet), `otaAriRefreshing` (just sent to Booking,
  re-read coming; at most 5 min), `otaAriStale` (late by 2× its normal refresh, or the last read failed). After a read that changed something the
  calendar gets `calendar.changed` over the WebSocket and reloads itself.
- **Only reads.** Nothing is sent to Booking from here. Airbnb is not read (as before).

## Zodomus load

Per property: near = 4 reads/h (+ room-rates, cached 6 h), far = ~10 reads/day.

| Properties | Near, per hour | Average |
|---|---|---|
| 5 | 20 | 1 read / 3 min |
| 50 | 200 | 1 read / 18 s (a pass takes ~33 min at 10 s) |

Today, without the snapshot, each cold calendar open costs 1–3 reads per property at once.

## Turn on

1. Neon SQL console (production):

```sql
CREATE TABLE IF NOT EXISTS "ota_ari_days" (
  "propertyId" uuid NOT NULL,
  "date" date NOT NULL,
  "blocked" boolean NOT NULL DEFAULT false,
  "price" numeric(12,2),
  "priceFrom" numeric(12,2),
  "priceFromOpen" numeric(12,2),
  "rateId" varchar(64),
  "rateName" varchar(200),
  "restrictions" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "currency" varchar(3),
  "fetchedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
  CONSTRAINT "PK_ota_ari_days" PRIMARY KEY ("propertyId", "date"),
  CONSTRAINT "FK_ota_ari_days_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS "ota_ari_sync_state" (
  "propertyId" uuid NOT NULL,
  "nearFetchedAt" TIMESTAMP WITH TIME ZONE,
  "farFetchedAt" TIMESTAMP WITH TIME ZONE,
  "dirtyAt" TIMESTAMP WITH TIME ZONE,
  "lastAttemptAt" TIMESTAMP WITH TIME ZONE,
  "lastError" text,
  "failCount" integer NOT NULL DEFAULT 0,
  CONSTRAINT "PK_ota_ari_sync_state" PRIMARY KEY ("propertyId"),
  CONSTRAINT "FK_ota_ari_sync_state_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
);
INSERT INTO migrations ("timestamp", "name") VALUES (1779200000000, 'OtaAriSnapshot1779200000000');
```

2. Render → Environment: `ZODOMUS_ARI_SNAPSHOT_ENABLED=true` (optionally `ZODOMUS_ARI_SNAPSHOT_PROPERTY_IDS=<uuid>`
   to start with one property). Redeploy.
3. Logs: `Booking snapshot on: near 90 d, far 365 d, gap 10000 ms`, then no `Booking snapshot … property=` warnings.
   First full read of 5 properties: ~4 min near, ~9 min far.
4. Check:

```sql
SELECT "propertyId", "nearFetchedAt", "farFetchedAt", "failCount", "lastError" FROM ota_ari_sync_state;
SELECT "propertyId", count(*), min(date), max(date), max("fetchedAt") FROM ota_ari_days GROUP BY 1;
```

## Re-read one property now

```sql
UPDATE ota_ari_sync_state SET "dirtyAt" = now() - interval '1 minute' WHERE "propertyId" = '<uuid>';
```

It is read at the next run (≤ 30 s), before anything else.

## Turn off

`ZODOMUS_ARI_SNAPSHOT_ENABLED=false` → the calendar reads Zodomus live again, exactly as before. The tables can
stay; to remove them: `DROP TABLE ota_ari_sync_state; DROP TABLE ota_ari_days;
DELETE FROM migrations WHERE "timestamp" = 1779200000000;`

## Limits

- A change made by hand in the Booking extranet shows up at the next read: ≤ 1 h for the near range, ≤ 24 h
  further out. Changes RentAI sends are re-read within about half a minute.
- Single backend instance assumed (Render): two instances would each run the background read.
