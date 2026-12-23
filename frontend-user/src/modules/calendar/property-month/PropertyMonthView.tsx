'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ResponsiveModal, ResponsiveModalContent } from '@/components/ui/responsive-modal';
import { PropertyPicker } from './PropertyPicker';
import { Skeleton } from '@/components/ui/skeleton';
import { useDateLocale } from '@/hooks/useDateLocale';
import { useProperties } from '@/hooks/use-properties';
import { Link, usePathname, useRouter } from '@/i18n/navigation';
import { SmartCreateSheet } from '@/modules/tasks/components/manager/SmartCreateSheet';
import { usePricingAccess, usePricingProperties } from '@/modules/pricing/hooks';
import { PromotionFormSheet, type PromotionFormInitial } from '@/modules/pricing/components/PromotionFormSheet';
import { CalendarPromotionDialog } from '@/modules/pricing/components/calendar/CalendarPromotionDialog';
import { addDaysYmd, localYmd, nightsCount, promotionsForCell, ymdToDate } from '@/modules/pricing/lib/pricing-ui';
import { useStayRangeFormatter } from '@/modules/pricing/components/shared';
import type { Property, Reservation } from '../types';
import { useCalendarDatesAccess } from '../calendar-dates-api';
import { CalendarError } from '../components/CalendarError';
import { CalendarDatesSheet } from '../components/CalendarDatesSheet';
import { NewBookingSheet } from '../components/NewBookingSheet';
import { SetOtaPriceSheet } from '../components/SetOtaPriceSheet';
import { ReservationDetailPanel, ReservationDetailPanelFooter } from '../components/ReservationDetailPanel';
import {
  clampPick,
  isRealYmd,
  monthBounds,
  monthOf,
  type MonthNight,
  type NightSelection,
  nextSelection,
  parseMonth,
  pickIsLoading,
  pickWindow,
  type RangeFieldResult,
  rangeFromFields,
  type ReplacedEnd,
  shiftMonth,
  summarizeNights,
} from '../lib/property-month';
import { MonthGrid } from './MonthGrid';
import { NightPanel } from './NightPanel';
import { GuestPricePanel } from './GuestPricePanel';
import { BasePricePanel } from './BasePricePanel';
import { focusLowerPrice } from './DiscountSection';
import { MobileNightSheet } from './MobileNightSheet';
import { useBookingSend } from './useBookingSend';
import { BookingSendStatus } from './BookingSendStatus';
import { useIsMobile } from '@/hooks/useIsMobile';
import { cn } from '@/lib/utils';
import { usePropertyNights } from './usePropertyNights';
import { pickedStayBelowMin } from '@/modules/pricing/lib/guest-price';
import { airbnbApi } from '@/modules/airbnb/api';
import { lastAllowedNight } from '../lib/calendar-dates';

/** Nothing to price yet: the picked window is loading. */
const NO_NIGHTS: readonly MonthNight[] = [];

/** Calendar of one property by months (Airbnb-like): the month on the left, actions and prices on the right. */
export function PropertyMonthView({ propertyId }: { propertyId: string }) {
  const t = useTranslations('calendar.propertyMonth');
  const tc = useTranslations('calendar');
  const dateLocale = useDateLocale();
  const fmtRange = useStayRangeFormatter();
  const isMobile = useIsMobile();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const today = localYmd();
  const month = parseMonth(searchParams.get('month')) ?? monthOf(today);
  const setMonth = useCallback(
    (ym: string) => router.replace(`${pathname}?month=${ym}`, { scroll: false }),
    [router, pathname],
  );

  const { from, to } = monthBounds(month);
  const { properties: allProperties } = useProperties();
  const pricingAccess = usePricingAccess();
  const pricingOn = pricingAccess.enabled;
  const guestPriceOn = pricingAccess.guestPrice;
  // «Базовая цена» builds on «Цена для гостя» (the server switches it on only together).
  const basePriceOn = pricingAccess.basePrice && guestPriceOn;
  const pricingRows = usePricingProperties(pricingOn);
  const pricingRow = pricingRows.data?.find((r) => r.id === propertyId) ?? null;
  const datesAccess = useCalendarDatesAccess();
  /**
   * Connected to Airbnb through RentAI: a night without its own Airbnb price or a base price goes to Airbnb at the
   * Booking price minus Basic — the A line shows that instead of «A —». Database only; a property outside the
   * Airbnb pilot (or Airbnb off) answers with an error, which reads as «not connected».
   */
  const airbnbListing = useQuery({
    queryKey: ['airbnb', 'listing', propertyId],
    queryFn: () => airbnbApi.listing(propertyId),
    enabled: basePriceOn,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const airbnbConnected = airbnbListing.data?.connected === true;
  /** ZODOMUS_AIRBNB_PRICE_FROM_BASE: own Airbnb prices (typed / base) are sent; off — every night goes by Booking. */
  const airbnbFromBase = airbnbListing.data?.priceFromBase === true;
  /** Nights from here on are kept closed on Airbnb (the end of the last full send). */
  const airbnbPlanEnd = airbnbListing.data?.planEnd ?? null;

  // `?from=…&to=…` (a range dragged in the general calendar) arrives picked.
  const [selection, setSelection] = useState<NightSelection | null>(() => {
    const qFrom = searchParams.get('from');
    const qTo = searchParams.get('to');
    return isRealYmd(qFrom) && isRealYmd(qTo) ? clampPick(qFrom, qTo) : null;
  });

  const nightsOf = { propertyId, today, pricingOn, basePriceOn, pricingRow, airbnbConnected, airbnbFromBase, airbnbPlanEnd };
  const shown = usePropertyNights({ ...nightsOf, from, to, enabled: true });
  const { nights, cellRows, basePrices, property } = shown;
  const { data, isPending, isFetching, isError, refetch } = shown.calendar;
  const linked = Boolean(property?.zodomusLinked || property?.zodomusPropertyId?.trim());
  const currency = property?.otaCurrency ?? property?.currency ?? null;

  /**
   * The picked nights reach outside the month on screen (typed dates, or the month was turned): the panel and the
   * sheets work on a window of their own — the whole range, not its part in the month.
   */
  const { from: pickFrom, to: pickTo, spans } = pickWindow(selection, from, to);
  const ownWindow = usePropertyNights({ ...nightsOf, from: pickFrom, to: pickTo, enabled: spans });
  const pick = spans ? ownWindow : shown;
  const pickLoading = pickIsLoading(selection, pick.calendar);
  const pickFailed = pickLoading && pick.calendar.isError;
  const pickNights = pickLoading ? NO_NIGHTS : pick.nights;
  const pickProperty = pickLoading ? null : pick.property;

  const summary = useMemo(() => summarizeNights(nights), [nights]);

  // The Booking run is watched by the page: the panel remounts with each range and the phone sheet unmounts.
  // The dates tool off: no runs to poll (the server would answer 503). Not tied to the month's data: a month
  // that failed to load must not stop watching a run.
  const bookingSend = useBookingSend(propertyId, basePriceOn && datesAccess.enabled);

  /** Nights of the month whose RentAI price is saved but differs from Booking's (the «●» cells), in order. */
  const unsent = useMemo(() => {
    if (!cellRows) return [];
    return nights.filter((n) => !n.past && cellRows.get(n.ymd)?.booking?.pending).map((n) => n.ymd);
  }, [cellRows, nights]);

  /** «Отправить в Booking» of the base price works here: the old «Цена на канале» would only fight it. */
  const baseSends = basePriceOn && basePrices.data != null && basePrices.data.bookingSend == null;

  // Another property — nothing is picked. Turning the month keeps the range: it may go over several months.
  const shownProperty = useRef(propertyId);
  useEffect(() => {
    if (propertyId === shownProperty.current) return;
    shownProperty.current = propertyId;
    setSelection(null);
  }, [propertyId]);
  useEffect(() => {
    if (!selection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelection(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selection]);
  /** «Выделить и отправить»: the range it picked, until the price panel has checked it once. */
  const [sendPick, setSendPick] = useState<string | null>(null);
  const pickUnsent = useCallback((a: string, b: string) => {
    setSelection({ from: a, to: b });
    setSendPick(`${a}|${b}`);
  }, []);
  useEffect(() => {
    if (sendPick && (!selection || sendPick !== `${selection.from}|${selection.to}`)) setSendPick(null);
  }, [selection, sendPick]);
  const onPick = useCallback((ymd: string) => setSelection((s) => nextSelection(s, ymd)), []);
  const onRange = useCallback((a: string, b: string) => setSelection(clampPick(a, b)), []);
  /** «С» / «По» in the panel: from today (the whole month on screen when it has past nights) to the calendar's horizon. */
  const lastNight = lastAllowedNight(today, datesAccess.horizonDays);
  const fieldMin = from < today ? from : today;
  const fieldMax = lastNight;
  const replacedEnd = useRef<ReplacedEnd | null>(null);
  useEffect(() => {
    if (!selection) replacedEnd.current = null;
  }, [selection]);
  const onRangeField = useCallback(
    (field: 'from' | 'to', value: string): RangeFieldResult => {
      if (!selection) return { ok: false, reason: 'empty' };
      const r = rangeFromFields(selection, field, value, fieldMin, fieldMax, replacedEnd.current);
      if (r.ok) {
        replacedEnd.current = r.replaced;
        setSelection(r.range);
      }
      return r;
    },
    [selection, fieldMin, fieldMax],
  );
  const rangeControl = { min: fieldMin, max: fieldMax, onChange: onRangeField };
  const pickedNights = useMemo(
    () => (selection ? pickNights.filter((n) => n.ymd >= selection.from && n.ymd <= selection.to) : []),
    [pickNights, selection],
  );
  /** Below `lg` the panel sits under the month; a button takes there (no auto-scroll: a second tap makes a range). */
  const panelRef = useRef<HTMLElement>(null);

  /** Sheets get the picked nights: check-out = the day after the last night. */
  const gridDates = selection ? { checkIn: selection.from, checkOut: addDaysYmd(selection.to, 1) } : null;
  const [priceOpen, setPriceOpen] = useState(false);
  const [bookingOpen, setBookingOpen] = useState(false);
  const [datesOpen, setDatesOpen] = useState(false);
  const [discountOpen, setDiscountOpen] = useState(false);
  const [discountInitial, setDiscountInitial] = useState<PromotionFormInitial | null>(null);
  const [nightPromo, setNightPromo] = useState<string | null>(null);
  const [openReservation, setOpenReservation] = useState<Reservation | null>(null);
  const [taskReservation, setTaskReservation] = useState<Reservation | null>(null);
  // Sheets read their initial dates and prices when they open: both are kept while open. A property that changed under
  // an open sheet (the picked nights finished loading) would reset the form over what the person has typed.
  const [sheetDates, setSheetDates] = useState<{ checkIn: string; checkOut: string } | null>(null);
  const [sheetProperties, setSheetProperties] = useState<Property[]>([]);
  const withDates = (open: (o: boolean) => void) => () => {
    const p = pickProperty ?? property;
    setSheetProperties(p ? [p] : []);
    setSheetDates(gridDates);
    open(true);
  };

  const nightPromoView = useMemo(() => {
    const p = pickProperty;
    if (!nightPromo || !p) return null;
    return {
      promotions: promotionsForCell(pick.promotions.data ?? [], propertyId, nightPromo),
      rackPrice: p.otaNightlyPrices?.[nightPromo] ?? null,
      rate: p.otaNightlyPriceMeta?.[nightPromo] ? { name: p.otaNightlyPriceMeta[nightPromo]!.rateName ?? null } : null,
    };
  }, [nightPromo, pickProperty, pick.promotions.data, propertyId]);

  /** The panels price exactly the picked range, or nothing. */
  const pickReady =
    selection != null && !pickLoading && pickedNights[0]?.ymd === selection.from && pickedNights[pickedNights.length - 1]?.ymd === selection.to;
  const basePriceNode =
    basePriceOn && selection && pickReady && pick.basePrices.data && pick.guestPrices.data ? (
      <BasePricePanel
        // The Airbnb mode comes from a query that may land after the pick: remount so the default channels follow.
        key={`${selection.from}|${selection.to}|${!airbnbConnected ? 'off' : airbnbFromBase ? 'base' : 'booking'}`}
        propertyId={propertyId}
        picked={pickedNights}
        fillFrom={pickFrom}
        fillTo={pickTo}
        fillMonth={!spans}
        today={today}
        data={pick.basePrices.data}
        airbnbMode={!airbnbConnected ? 'off' : airbnbFromBase ? 'base' : 'booking'}
        typed={pick.guestPrices.data.nightPrices}
        currency={currency}
        minPrice={pricingRow?.minPrice ?? null}
        belowMin={pickedStayBelowMin(
          // room after every discount + cleaning against minimum × nights (decision 2026-10-25)
          pickedNights.map((n) => ({
            ymd: n.ymd,
            past: n.past,
            open: n.kind === 'open',
            minGuest: pick.cellRows?.get(n.ymd)?.booking?.minGuest ?? null,
          })),
          pick.guestPrices.data.profiles.booking?.cleaningFee,
          pricingRow?.minPrice,
        )}
        send={bookingSend}
        autoCheck={sendPick === `${selection.from}|${selection.to}`}
        onAutoChecked={() => setSendPick(null)}
      />
    ) : null;
  const guestPriceNode =
    guestPriceOn && selection && pickReady ? (
      <GuestPricePanel
        propertyId={propertyId}
        from={pickFrom}
        to={pickTo}
        picked={pickedNights}
        geniusPct={pricingRow?.geniusPct ?? null}
        minPrice={pricingRow?.minPrice ?? null}
        currency={currency}
        basePrices={basePriceOn ? (pick.basePrices.data ?? null) : null}
        today={today}
        airbnbOwnPrice={!airbnbConnected || airbnbFromBase}
      />
    ) : null;
  const nightActions = {
    // It starts from the price there is now: not before the picked nights are here.
    onSetPrice: linked && !baseSends && !pickLoading ? withDates(setPriceOpen) : undefined,
    // The price itself goes down (no Booking promotion): the «Снизить цену» block of «Базовая цена».
    onLowerPrice: linked && selection && basePriceNode && pick.basePrices.data?.discountsEnabled ? () => void focusLowerPrice() : undefined,
    onDiscount:
      pricingOn && linked && selection
        ? () => {
            setDiscountInitial({ propertyIds: [propertyId], stayFrom: selection.from, stayTo: selection.to });
            setDiscountOpen(true);
          }
        : undefined,
    onOpenDates: datesAccess.enabled && linked ? withDates(setDatesOpen) : undefined,
    onNewBooking: withDates(setBookingOpen),
    onOpenReservation: setOpenReservation,
    onNightDiscounts: pricingOn ? setNightPromo : undefined,
  };
  const pickStatus = pickFailed ? (
    <p className="flex flex-wrap items-center gap-2 text-sm text-amber-700 dark:text-amber-400" role="alert">
      <span className="min-w-0 flex-1">{t('pickFailed')}</span>
      <Button type="button" size="sm" variant="outline" onClick={() => void pick.calendar.refetch()}>
        {t('pickRetry')}
      </Button>
    </p>
  ) : pickLoading ? (
    <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
      {t('pickLoading')}
    </p>
  ) : spans && pickProperty && (pickProperty.otaAriPending || pickProperty.otaAriStale) ? (
    // The line above the month speaks of the month only.
    <AriFreshness
      fetchedAt={pickProperty.otaAriFetchedAt ?? null}
      pending={Boolean(pickProperty.otaAriPending)}
      refreshing={Boolean(pickProperty.otaAriRefreshing)}
      stale={Boolean(pickProperty.otaAriStale)}
      unavailable={Boolean(pickProperty.ariUnavailable)}
      dateLocale={dateLocale}
    />
  ) : null;
  /** Phone: the picked nights go to a bottom sheet with tabs; the panel under the month keeps the month summary. */
  const sheetMode = isMobile && selection != null;

  const monthLabel = format(ymdToDate(from), 'LLLL yyyy', { locale: dateLocale });

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border py-2">
        <Link
          href="/dashboard/calendar"
          className="inline-flex h-9 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          <span className="hidden sm:inline">{t('back')}</span>
        </Link>
        <div className="w-56 max-w-[60vw]">
          <PropertyPicker
            ariaLabel={t('propertyAria')}
            searchPlaceholder={t('propertySearch')}
            noMatchText={t('propertyNoMatch')}
            value={propertyId}
            currentLabel={allProperties.find((p) => p.id === propertyId)?.name ?? property?.title ?? '…'}
            options={allProperties.map((p) => ({ id: p.id, name: p.name }))}
            onPick={(id) => router.push(`/dashboard/calendar/${id}?month=${month}`)}
          />
        </div>
        <div className="ml-auto flex items-center gap-1">
          <Button type="button" variant="ghost" size="icon" aria-label={t('prevMonth')} onClick={() => setMonth(shiftMonth(month, -1))}>
            <ChevronLeft className="h-4 w-4" aria-hidden />
          </Button>
          <span className="min-w-[9.5rem] text-center text-sm font-semibold capitalize">{monthLabel}</span>
          <Button type="button" variant="ghost" size="icon" aria-label={t('nextMonth')} onClick={() => setMonth(shiftMonth(month, 1))}>
            <ChevronRight className="h-4 w-4" aria-hidden />
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={month === monthOf(today)} onClick={() => setMonth(monthOf(today))}>
            {tc('today')}
          </Button>
          <span className="inline-flex h-4 w-4 items-center justify-center" aria-live="polite">
            {isFetching ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label={t('loading')} /> : null}
          </span>
        </div>
      </div>

      {isError && !data ? (
        <CalendarError onRetry={() => refetch()} />
      ) : (isPending && !data) || (!property && isFetching) ? (
        // `!property && isFetching`: another property was picked, the previous one's data is still on screen.
        <div className="relative grid flex-1 gap-1 pt-4" aria-busy>
          <Skeleton className="h-[420px] w-full rounded-xl" />
          <MonthLoadingNote loading={t('loading')} slow={t('loadingSlow')} />
        </div>
      ) : !property ? (
        <div className="p-6 text-sm text-muted-foreground">{t('notFound')}</div>
      ) : (
        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pt-4 lg:flex-row lg:overflow-hidden',
            // the phone bar with the picked nights is pinned over the bottom of the page
            sheetMode && 'pb-24',
          )}
        >
          <div className="min-w-0 lg:flex-1 lg:overflow-y-auto lg:pr-1">
            {property.ariUnavailable ? (
              <p className="mb-2 rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
                {t('ariUnavailable')}
              </p>
            ) : null}
            <AriFreshness
              fetchedAt={property.otaAriFetchedAt ?? null}
              pending={Boolean(property.otaAriPending)}
              refreshing={Boolean(property.otaAriRefreshing)}
              stale={Boolean(property.otaAriStale)}
              unavailable={Boolean(property.ariUnavailable)}
              dateLocale={dateLocale}
            />
            {basePriceOn && datesAccess.enabled ? (
              <BookingSendStatus job={bookingSend.job} monthFrom={from} monthTo={to} onPick={onRange} />
            ) : null}
            {unsent.length > 0 && !bookingSend.running && !property.otaAriRefreshing ? (
              <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
                <span className="min-w-0 flex-1">
                  <span className="text-amber-600">●</span> {t('unsentBanner', { count: unsent.length })}
                </span>
                <Button type="button" size="sm" variant="outline" onClick={() => pickUnsent(unsent[0]!, unsent[unsent.length - 1]!)}>
                  {t('unsentPick')}
                </Button>
              </div>
            ) : null}
            <MonthGrid month={month} nights={nights} selection={selection} onPick={onPick} onRange={onRange} rows={cellRows} />
            {/* Under the grid: above it the note would move the cells when a drag or a tap starts a new pick. */}
            {spans && selection ? (
              <p className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-blue-300 bg-blue-50 px-3 py-2 text-sm text-blue-950 dark:border-blue-500/40 dark:bg-blue-500/10 dark:text-blue-100">
                <span className="min-w-0 flex-1">
                  {t('spansNote', { range: fmtRange(selection.from, selection.to), count: nightsCount(selection.from, selection.to) })}
                </span>
                <Button type="button" size="sm" variant="outline" onClick={() => setSelection(null)}>
                  {t('clear')}
                </Button>
              </p>
            ) : null}
            <p className="mt-2 text-xs text-muted-foreground">{t('gridHint')}</p>
            {sheetMode && selection ? (
              <MobileNightSheet
                nights={pickNights}
                status={pickStatus}
                selection={selection}
                currency={currency}
                geniusPct={pricingRow?.geniusPct ?? null}
                minPrice={pricingRow?.minPrice ?? null}
                linked={linked}
                ariUnavailable={Boolean((pickProperty ?? property).ariUnavailable)}
                hideBelowMin={guestPriceOn}
                actions={nightActions}
                onClear={() => setSelection(null)}
                range={rangeControl}
                basePrice={basePriceNode}
                guestPrice={guestPriceNode}
                openPrice={sendPick === `${selection.from}|${selection.to}`}
              />
            ) : selection ? (
              <div className="sticky bottom-2 z-10 mt-2 flex justify-center lg:hidden">
                <Button
                  type="button"
                  size="sm"
                  className="h-10 gap-1.5 rounded-full px-4 shadow-lg"
                  onClick={() => panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                >
                  <ChevronDown className="h-4 w-4" aria-hidden />
                  {t('toPanel')}
                </Button>
              </div>
            ) : null}
          </div>
          <aside ref={panelRef} className="shrink-0 scroll-mt-2 lg:w-[400px] lg:overflow-y-auto lg:pb-4" aria-label={t('panelAria')}>
            <NightPanel
              nights={pickNights}
              status={pickStatus}
              selection={sheetMode ? null : selection}
              summary={summary}
              currency={currency}
              geniusPct={pricingRow?.geniusPct ?? null}
              minPrice={pricingRow?.minPrice ?? null}
              linked={linked}
              ariUnavailable={Boolean((pickProperty ?? property).ariUnavailable)}
              onClear={() => setSelection(null)}
              range={rangeControl}
              hideBelowMin={guestPriceOn}
              guestPrice={sheetMode ? null : guestPriceNode}
              basePrice={sheetMode ? null : basePriceNode}
              actions={nightActions}
            />
          </aside>
        </div>
      )}

      <SetOtaPriceSheet
        open={priceOpen}
        onOpenChange={setPriceOpen}
        properties={sheetProperties}
        initialPropertyId={propertyId}
        initialGridDates={sheetDates}
      />
      <NewBookingSheet
        open={bookingOpen}
        onOpenChange={setBookingOpen}
        properties={sheetProperties}
        initialPropertyId={propertyId}
        initialGridDates={sheetDates}
      />
      {datesAccess.enabled ? (
        <CalendarDatesSheet
          open={datesOpen}
          onOpenChange={setDatesOpen}
          properties={sheetProperties}
          initialPropertyId={propertyId}
          initialFrom={sheetDates?.checkIn ?? null}
          initialTo={sheetDates ? addDaysYmd(sheetDates.checkOut, -1) : null}
        />
      ) : null}
      {pricingOn ? (
        <>
          <PromotionFormSheet open={discountOpen} onOpenChange={setDiscountOpen} initial={discountInitial} />
          {nightPromo && nightPromoView ? (
            <CalendarPromotionDialog
              open={nightPromo != null}
              onOpenChange={(o) => !o && setNightPromo(null)}
              propertyId={propertyId}
              propertyTitle={property?.title ?? ''}
              ymd={nightPromo}
              promotions={nightPromoView.promotions}
              rackPrice={nightPromoView.rackPrice}
              currency={currency}
              geniusPct={pricingRow?.geniusPct ?? null}
              targetingPct={pricingRow?.targetingPct ?? null}
              rate={nightPromoView.rate}
            />
          ) : null}
        </>
      ) : null}

      <ResponsiveModal open={!!openReservation} onOpenChange={(o) => !o && setOpenReservation(null)} desktopPresentation="side">
        {openReservation ? (
          <ResponsiveModalContent
            title={openReservation.guestName}
            footer={
              <ReservationDetailPanelFooter
                reservation={openReservation}
                onCreateTask={(r) => {
                  setOpenReservation(null);
                  setTaskReservation(r);
                }}
                zodomusLinked={linked}
                onNoShowDone={() => setOpenReservation(null)}
              />
            }
          >
            <ReservationDetailPanel
              reservation={openReservation}
              onCopy={() => toast.success(tc('copied'))}
              otaNightlyPrices={(pickProperty ?? property)?.otaNightlyPrices}
              otaNightlyPricesFrom={(pickProperty ?? property)?.otaNightlyPricesFrom}
              displayCurrencyFallback={currency}
            />
          </ResponsiveModalContent>
        ) : null}
      </ResponsiveModal>
      <div className="tasks-theme">
        <SmartCreateSheet
          open={!!taskReservation}
          onOpenChange={(o) => {
            if (!o) setTaskReservation(null);
          }}
          propertyId={taskReservation?.propertyId ?? ''}
          bookingLink={
            taskReservation
              ? { reservationUuid: taskReservation.uuid, propertyId: taskReservation.propertyId, checkOut: taskReservation.checkOut }
              : null
          }
        />
      </div>
    </div>
  );
}

/** Text over the empty month while it loads; after 4 s explains the backend wake-up (free Render sleeps). */
function MonthLoadingNote({ loading, slow }: { loading: string; slow: string }) {
  const [isSlow, setIsSlow] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setIsSlow(true), 4000);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <div className="pointer-events-none absolute inset-x-0 top-4 flex h-[420px] flex-col items-center justify-center gap-2 px-6 text-center" role="status">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden />
      <span className="text-sm font-medium">{loading}</span>
      {isSlow ? <span className="max-w-sm text-sm text-muted-foreground">{slow}</span> : null}
    </div>
  );
}

/**
 * Stored Booking snapshot (otaAriFetchedAt / otaAriPending, backend ZODOMUS_ARI_SNAPSHOT_ENABLED): when the
 * Booking prices and closed nights on this page were read. Nothing when the calendar read Booking live.
 */
function AriFreshness({
  fetchedAt,
  pending,
  refreshing,
  stale,
  unavailable,
  dateLocale,
}: {
  fetchedAt: string | null;
  pending: boolean;
  /** Sent to Booking a moment ago: what Booking has now is read again in ~half a minute. */
  refreshing: boolean;
  /** Late for its normal refresh — decided by the server (near range hourly, far range daily). */
  stale: boolean;
  unavailable: boolean;
  dateLocale: ReturnType<typeof useDateLocale>;
}) {
  const t = useTranslations('calendar.propertyMonth');
  if (unavailable) return null;
  if (refreshing) {
    return <p className="mb-2 text-xs text-muted-foreground">{t('ariRefreshing')}</p>;
  }
  if (pending) {
    return <p className="mb-2 text-xs text-muted-foreground">{t('ariPending')}</p>;
  }
  if (!fetchedAt) return null;
  const at = new Date(fetchedAt);
  if (Number.isNaN(at.getTime())) return null;
  const sameDay = format(at, 'yyyy-MM-dd') === format(new Date(), 'yyyy-MM-dd');
  const time = format(at, sameDay ? 'HH:mm' : 'd MMM HH:mm', { locale: dateLocale });
  if (stale) {
    return (
      <p className="mb-2 rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
        {t('ariStale', { time })}
      </p>
    );
  }
  return <p className="mb-2 text-xs text-muted-foreground">{t('ariFreshness', { time })}</p>;
}
