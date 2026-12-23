'use client';

import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import { useBasePrices, useCalendarPromotions, useGuestPrice } from '@/modules/pricing/hooks';
import type { PricingPropertyRow } from '@/modules/pricing/api';
import { ymdToDate } from '@/modules/pricing/lib/pricing-ui';
import { airbnbGuestNight, airbnbLeadDeal, airbnbNightPrice, bookingCell, discountedPrice } from '@/modules/pricing/lib/guest-price';
import type { CalendarDateRange } from '../types';
import { useCalendarData } from '../hooks/useCalendarData';
import { airbnbFromBooking, wholeAboveMin } from '../lib/airbnb-from-booking';
import { buildMonthNights } from '../lib/property-month';
import type { CellRows } from './MonthGrid';

/**
 * Nights of one property from `from` to `to` (inclusive, at most MAX_PICK_NIGHTS) with everything the price panels
 * need. The page has two such windows: the month on screen, and the picked nights when they reach outside it.
 * `enabled: false` reads nothing.
 */
export function usePropertyNights({
  propertyId,
  from,
  to,
  today,
  enabled,
  pricingOn,
  basePriceOn,
  pricingRow,
  airbnbConnected,
  airbnbFromBase,
  airbnbPlanEnd,
}: {
  propertyId: string;
  from: string;
  to: string;
  today: string;
  enabled: boolean;
  pricingOn: boolean;
  basePriceOn: boolean;
  pricingRow: PricingPropertyRow | null;
  airbnbConnected: boolean;
  /** Own Airbnb prices (typed / base) are sent; off — every night goes by Booking. */
  airbnbFromBase: boolean;
  /** Nights from here on are kept closed on Airbnb. */
  airbnbPlanEnd: string | null;
}) {
  const range = useMemo<CalendarDateRange>(() => ({ start: ymdToDate(from), end: ymdToDate(to) }), [from, to]);
  const calendar = useCalendarData(range, propertyId, enabled);
  const { data } = calendar;
  // An older backend ignores `propertyId` and sends every property — pick ours either way.
  const property = data?.properties.find((p) => p.uuid === propertyId) ?? null;
  const reservations = useMemo(() => data?.reservations ?? [], [data]);
  const basePrices = useBasePrices(propertyId, from, to, enabled && basePriceOn);
  const guestPrices = useGuestPrice(propertyId, from, to, enabled && basePriceOn);
  const promotions = useCalendarPromotions(from, to, enabled && pricingOn);

  const nights = useMemo(
    () =>
      property
        ? buildMonthNights({
            from,
            to,
            today,
            property,
            reservations,
            promotions: promotions.data ?? [],
            geniusPct: pricingRow?.geniusPct ?? null,
            targetingPct: pricingRow?.targetingPct ?? null,
          })
        : [],
    [property, from, to, today, reservations, promotions.data, pricingRow],
  );

  const tDeals = useTranslations('calendar.propertyMonth.guestPrice.deals');
  /** «Базовая цена»: base / Booking / Airbnb of every night of the month. */
  const cellRows = useMemo(() => {
    const b = basePrices.data;
    const g = guestPrices.data;
    if (!basePriceOn || !b || !g) return undefined;
    const rows = new Map<string, CellRows>();
    for (const n of nights) {
      const baseHere = b.base[n.ymd] ?? null;
      // Only discounts that change a price RentAI sends: an Airbnb one counts only while Airbnb goes from the base.
      const pctHere = Math.max(b.discountPct?.booking[n.ymd] ?? 0, airbnbConnected && airbnbFromBase ? (b.discountPct?.airbnb[n.ymd] ?? 0) : 0);
      rows.set(n.ymd, {
        base: baseHere,
        discount: baseHere != null && pctHere > 0 ? { pct: pctHere } : null,
        booking: bookingCell(
          { ymd: n.ymd, rack: n.rack, rackFrom: n.rackFrom, rateName: n.rateName, onSale: n.kind === 'open', promotions: n.promotions, targetingPct: n.targetingPct },
          {
            base: b.base,
            typed: g.nightPrices.booking,
            markupPct: b.channels.booking.markupPct,
            geniusPct: pricingRow?.geniusPct ?? null,
            profile: g.profiles.booking,
            auto: b.auto,
            minPrice: pricingRow?.minPrice ?? null,
            discountPct: b.discountPct?.booking,
          },
        ),
        ...withGuest(n, airbnbCell(n)),
        airbnbTyped: g.nightPrices.airbnb[n.ymd] != null,
      });
    }
    return rows;

    /**
     * Not connected: typed, from the base, or the manual price of the settings (as before). Connected: what RentAI
     * sends — the own price (typed / base, whole złoty, not below the minimum) when that rule is on, else Booking −
     * Basic; nothing past the end of the last full send (kept closed there).
     */
    function airbnbCell(n: (typeof nights)[number]): { airbnb: number | null; airbnbFromBooking: boolean } {
      const minPrice = pricingRow?.minPrice ?? null;
      const airbnbPct = b!.discountPct?.airbnb[n.ymd];
      if (!airbnbConnected) {
        const own = airbnbNightPrice(n.ymd, g!.profiles.airbnb, g!.nightPrices.airbnb, { base: b!.base, markupPct: b!.channels.airbnb.markupPct });
        return { airbnb: own != null && ownAirbnb(n.ymd) ? discountedPrice(Math.round(own), airbnbPct, minPrice).price : own, airbnbFromBooking: false };
      }
      if (airbnbPlanEnd != null && n.ymd >= airbnbPlanEnd) return { airbnb: null, airbnbFromBooking: false };
      // The server prices only nights open on Booking (`airbnbNights`), the own price too.
      if (n.kind !== 'open') return { airbnb: null, airbnbFromBooking: false };
      if (airbnbFromBase) {
        const own = airbnbNightPrice(n.ymd, null, g!.nightPrices.airbnb, { base: b!.base, markupPct: b!.channels.airbnb.markupPct });
        // As the server: whole złoty, then the discount, then the minimum (rounded up).
        if (own != null) return { airbnb: wholeAboveMin(discountedPrice(Math.round(own), airbnbPct, null).price, minPrice), airbnbFromBooking: false };
      }
      const fromBooking = airbnbFromBooking(n.rack, n.promotions, minPrice);
      return { airbnb: fromBooking, airbnbFromBooking: fromBooking != null };
    }

    /** Airbnb's own lead-time discount on a one-night stay from this night, booked today: what the guest pays. */
    function withGuest(n: (typeof nights)[number], cell: { airbnb: number | null; airbnbFromBooking: boolean }) {
      // Only a night a guest can book now.
      if (!g!.airbnbDealsEnabled || cell.airbnb == null || n.kind !== 'open') return cell;
      const deal = airbnbLeadDeal(n.ymd, today, g!.airbnbDeals, { lastMinute: tDeals('lastMinute'), earlyBird: tDeals('earlyBird') });
      return deal ? { ...cell, airbnbGuest: { price: airbnbGuestNight(cell.airbnb, deal), label: deal.label, pct: deal.pct } } : cell;
    }

    /** The night has an Airbnb price of RentAI's own (typed or from the base) — the one a discount lowers. */
    function ownAirbnb(ymd: string): boolean {
      const typed = g!.nightPrices.airbnb[ymd];
      const base = b!.base[ymd];
      return (typed != null && typed > 0) || (base != null && base > 0);
    }
  }, [basePriceOn, basePrices.data, guestPrices.data, nights, pricingRow, airbnbConnected, airbnbFromBase, airbnbPlanEnd, today, tDeals]);

  return { calendar, property, nights, cellRows, basePrices, guestPrices, promotions };
}
