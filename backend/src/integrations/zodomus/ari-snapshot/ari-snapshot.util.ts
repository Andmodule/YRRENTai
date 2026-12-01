import { addDaysYmd } from '../../../calendar-dates/calendar-dates.util';
import type { CalendarOverlayValue } from '../zodomus-sync.service';
import type { OtaCalendarRestrictionHint, OtaNightlyPriceMeta } from '../zodomus-inventory.util';

/** One stored night (ota_ari_days) without the ORM. */
export type AriDayRow = {
  propertyId: string;
  date: string;
  blocked: boolean;
  price: number | null;
  priceFrom: number | null;
  priceFromOpen: number | null;
  rateId: string | null;
  rateName: string | null;
  restrictions: OtaCalendarRestrictionHint[];
  currency: string | null;
  fetchedAt: Date;
};

export type AriSyncState = {
  propertyId: string;
  nearFetchedAt: Date | null;
  farFetchedAt: Date | null;
  dirtyAt: Date | null;
  lastAttemptAt: Date | null;
  failCount: number;
};

export type AriSnapshotTimings = {
  nearRefreshMs: number;
  farRefreshMs: number;
  /** A write to Booking is read back this long after the last write (writes come in bursts). */
  dirtyDelayMs: number;
};

export type AriRefreshJob = { propertyId: string; scope: 'near' | 'far' };

/** Stored as numeric(12,2): round the same way before storing and comparing, or every read looks «changed». */
export function price2(v: number | null | undefined): number | null {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;
}

/** Nights [from, toExclusive). */
export function nightsOf(from: string, toExclusive: string): string[] {
  const out: string[] = [];
  for (let d = from; d < toExclusive && out.length < 800; d = addDaysYmd(d, 1)) out.push(d);
  return out;
}

/**
 * Rows for every night of a window that was read, from the overlay Zodomus returned for that window.
 * A night Booking said nothing about is stored too (open, no price): it was read, so it is not «missing».
 */
export function overlayToDayRows(
  propertyId: string,
  from: string,
  toExclusive: string,
  overlay: CalendarOverlayValue,
  fetchedAt: Date,
): AriDayRow[] {
  const blocked = new Set(overlay.blockedDays);
  const hintsByDate = new Map<string, OtaCalendarRestrictionHint[]>();
  for (const h of overlay.restrictions) {
    const list = hintsByDate.get(h.date) ?? [];
    list.push(h);
    hintsByDate.set(h.date, list);
  }
  return nightsOf(from, toExclusive).map((date) => {
    const meta: OtaNightlyPriceMeta | undefined = overlay.nightlyPriceMeta[date];
    return {
      propertyId,
      date,
      blocked: blocked.has(date),
      price: price2(overlay.nightlyPrices[date]),
      priceFrom: price2(overlay.nightlyPricesFrom[date]),
      priceFromOpen: price2(overlay.nightlyPricesFromOpen[date]),
      rateId: meta?.rateId ?? null,
      rateName: meta?.rateName ?? null,
      restrictions: hintsByDate.get(date) ?? [],
      currency: overlay.otaCurrency,
      fetchedAt,
    };
  });
}

/** Back to the overlay shape the calendar uses. `ariUnavailable` is decided by the caller. */
export function dayRowsToOverlay(rows: readonly AriDayRow[]): Omit<CalendarOverlayValue, 'ariUnavailable'> {
  const blockedDays: string[] = [];
  const restrictions: OtaCalendarRestrictionHint[] = [];
  const nightlyPrices: Record<string, number> = {};
  const nightlyPricesFrom: Record<string, number> = {};
  const nightlyPricesFromOpen: Record<string, number> = {};
  const nightlyPriceMeta: Record<string, OtaNightlyPriceMeta> = {};
  let otaCurrency: string | null = null;
  for (const r of [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
    if (r.blocked) blockedDays.push(r.date);
    restrictions.push(...(r.restrictions ?? []));
    if (r.price != null) nightlyPrices[r.date] = r.price;
    if (r.priceFrom != null) nightlyPricesFrom[r.date] = r.priceFrom;
    if (r.priceFromOpen != null) nightlyPricesFromOpen[r.date] = r.priceFromOpen;
    // As the live read: a rate for every night with a price above 0, even when its id / name is unknown.
    if (r.price != null && r.price > 0) nightlyPriceMeta[r.date] = { rateId: r.rateId, rateName: r.rateName };
    if (otaCurrency == null && r.currency) otaCurrency = r.currency;
  }
  return {
    blockedDays,
    restrictions,
    nightlyPrices,
    nightlyPricesFrom,
    nightlyPricesFromOpen,
    nightlyPriceMeta,
    otaCurrency,
  };
}

function sameRestrictions(a: readonly OtaCalendarRestrictionHint[], b: readonly OtaCalendarRestrictionHint[]): boolean {
  const key = (h: OtaCalendarRestrictionHint) => `${h.kind}:${h.minStay ?? ''}`;
  const ka = a.map(key).sort().join('|');
  const kb = b.map(key).sort().join('|');
  return ka === kb;
}

/** True when the freshly read nights differ from what was stored (a missing old row counts as a change). */
export function dayRowsChanged(oldRows: readonly AriDayRow[], newRows: readonly AriDayRow[]): boolean {
  const old = new Map(oldRows.map((r) => [r.date, r]));
  for (const n of newRows) {
    const o = old.get(n.date);
    if (!o) return true;
    if (
      o.blocked !== n.blocked ||
      o.price !== n.price ||
      o.priceFrom !== n.priceFrom ||
      o.priceFromOpen !== n.priceFromOpen ||
      o.rateId !== n.rateId ||
      o.rateName !== n.rateName ||
      o.currency !== n.currency ||
      !sameRestrictions(o.restrictions ?? [], n.restrictions ?? [])
    ) {
      return true;
    }
  }
  return false;
}

/** Pause after `failCount` failures in a row: 5, 10, 20 … min, at most 2 h. */
export function failureBackoffMs(failCount: number): number {
  if (failCount <= 0) return 0;
  return Math.min(5 * 60_000 * 2 ** (failCount - 1), 2 * 60 * 60_000);
}

/**
 * What to read now, most urgent first: properties RentAI just wrote for (after the pause), then never-read
 * near ranges, then stale near ranges (oldest first), then stale far ranges. A property that keeps failing
 * waits its backoff.
 */
export function pickDueJobs(
  propertyIds: readonly string[],
  states: ReadonlyMap<string, AriSyncState>,
  now: number,
  t: AriSnapshotTimings,
): AriRefreshJob[] {
  const dirty: { id: string; at: number }[] = [];
  const near: { id: string; at: number }[] = [];
  const far: { id: string; at: number }[] = [];
  for (const id of propertyIds) {
    const s = states.get(id);
    if (s && s.failCount > 0 && s.lastAttemptAt && now - s.lastAttemptAt.getTime() < failureBackoffMs(s.failCount)) {
      continue;
    }
    const nearAt = s?.nearFetchedAt?.getTime() ?? 0;
    const farAt = s?.farFetchedAt?.getTime() ?? 0;
    if (s?.dirtyAt && now - s.dirtyAt.getTime() >= t.dirtyDelayMs) {
      dirty.push({ id, at: s.dirtyAt.getTime() });
    } else if (now - nearAt >= t.nearRefreshMs) {
      near.push({ id, at: nearAt });
    }
    if (now - farAt >= t.farRefreshMs) far.push({ id, at: farAt });
  }
  const byAt = (a: { at: number }, b: { at: number }) => a.at - b.at;
  return [
    ...dirty.sort(byAt).map((x) => ({ propertyId: x.id, scope: 'near' as const })),
    ...near.sort(byAt).map((x) => ({ propertyId: x.id, scope: 'near' as const })),
    ...far.sort(byAt).map((x) => ({ propertyId: x.id, scope: 'far' as const })),
  ];
}

/** «a,b , c» → set; empty = no allowlist (every linked property). */
export function parseIdList(raw: unknown): Set<string> {
  if (typeof raw !== 'string') return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}
