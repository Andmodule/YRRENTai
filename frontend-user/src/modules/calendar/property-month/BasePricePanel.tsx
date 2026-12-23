'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { format } from 'date-fns';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { AlertTriangle, Loader2, Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getApiErrorMessage } from '@/lib/api/error-message';
import { cn } from '@/lib/utils';
import { useBasePriceMutations, useGuestPriceMutations } from '@/modules/pricing/hooks';
import type { BasePriceOverview, BookingWeekday, GuestPriceChannel } from '@/modules/pricing/api';
import { ChoiceChip } from '@/modules/pricing/components/shared';
import { WEEKDAYS, weekdayOf, ymdToDate } from '@/modules/pricing/lib/pricing-ui';
import type { CalendarDatesPreview } from '../calendar-dates-api';
import { typedBookingNights, type MonthNight } from '../lib/property-month';
import { basePrefill, bookingHint, prefillText, samePrice } from '../lib/price-prefill';
import type { BookingSendWatch } from './useBookingSend';
import { DiscountSection } from './DiscountSection';

type Preview = CalendarDatesPreview & { fingerprint: string };

/** Day of the week as the server counts it (0 = Sunday … 6 = Saturday). */
const JS_DAY: Record<BookingWeekday, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** «12,5» / «12.5» → 12.5; empty → null; anything else → NaN. */
function parseNumber(s: string): number | null {
  const v = s.trim().replace(',', '.');
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : Number.NaN;
}

/**
 * «Базовая цена» for the picked nights: the property's own price (for two guests), days of the week,
 * prices typed for one channel on these nights, channel markups, and «Отправить в Booking».
 * Saving a price shows at once what changes on Booking, with the send button next to it; nothing reaches
 * Booking without that second click (the server also refuses a send whose prices changed since the check).
 */
export function BasePricePanel({
  propertyId,
  picked,
  fillFrom: windowFrom,
  fillTo,
  fillMonth,
  today,
  data,
  airbnbMode,
  typed,
  currency,
  minPrice,
  belowMin,
  send,
  autoCheck = false,
  onAutoChecked,
}: {
  propertyId: string;
  picked: readonly MonthNight[];
  /** «Заполнить из Booking» fills these nights (from today on): the month on screen, or the picked range over several months. */
  fillFrom: string;
  fillTo: string;
  /** It is the month on screen (the button says so). */
  fillMonth: boolean;
  today: string;
  data: BasePriceOverview;
  /** How Airbnb takes its price: from the base (a discount reaches it), from Booking, or not connected. */
  airbnbMode: 'base' | 'booking' | 'off';
  /** Prices typed per night and channel (from «Цена для гостя»). */
  typed: Record<GuestPriceChannel, Record<string, number>>;
  currency: string | null;
  minPrice: number | null;
  /** The picked stay on Booking (room after every discount + cleaning) when it falls below minimum × nights. */
  belowMin: { total: number; floor: number; nights: number } | null;
  /** The property's Booking run, watched by the page (see `useBookingSend`). */
  send: BookingSendWatch;
  /** «Выделить и отправить»: check once on mount, so «сейчас → будет» and «Отправить в Booking» are there at once. */
  autoCheck?: boolean;
  onAutoChecked?: () => void;
}) {
  const t = useTranslations('calendar.propertyMonth.basePrice');
  const tw = useTranslations('pricing.form.weekdayShort');
  const locale = useLocale();
  const fmt = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }), [locale]);
  const base = useBasePriceMutations(propertyId);
  const guest = useGuestPriceMutations(propertyId);
  const [preview, setPreview] = useState<Preview | null>(null);
  const sendRef = useRef<HTMLDivElement>(null);
  const { sent, setSent } = send;
  /**
   * A finished run shows only when it was started here: an older one (another range, an earlier visit) next
   * to a new check read as «the send did nothing». A running one shows whoever started it — it locks the buttons.
   */
  const shownJob = send.job && (send.job.state === 'running' || send.job.id === sent?.jobId) ? send.job : null;
  const [showRules, setShowRules] = useState(false);
  const rulesRef = useRef<HTMLDivElement>(null);

  const from = picked[0]?.ymd ?? today;
  const to = picked[picked.length - 1]?.ymd ?? today;
  const range = from === to ? format(ymdToDate(from), 'dd.MM') : `${format(ymdToDate(from), 'dd.MM')}–${format(ymdToDate(to), 'dd.MM')}`;
  const values = picked.map((n) => data.base[n.ymd]).filter((v): v is number => v != null);
  const withoutBase = picked.length - values.length;
  const min = values.length ? Math.min(...values) : null;
  const max = values.length ? Math.max(...values) : null;
  const fillFrom = windowFrom < today ? today : windowFrom;
  const datesOff = data.bookingSend === 'DATES_OFF';
  const sendBlock = data.bookingSend;
  const running = send.running;
  // What Booking has now on each picked night — the preview shows «now → new».
  const nowOnBooking = useMemo(() => new Map(picked.map((n) => [n.ymd, n.rack])), [picked]);
  // Days of the week (only for a range that has more than one of them).
  const pickedDays = useMemo(() => new Set(picked.map((n) => weekdayOf(n.ymd))), [picked]);
  const dayChoice = WEEKDAYS.filter((d) => pickedDays.has(d));
  const [days, setDays] = useState<Set<BookingWeekday>>(() => new Set(WEEKDAYS));
  const chosenDays = dayChoice.filter((d) => days.has(d));
  const weekdays = chosenDays.length === dayChoice.length ? undefined : chosenDays.map((d) => JS_DAY[d]);

  // Nights with their own Booking price on the chosen days: that price goes to Booking, the base price saved there does not.
  const dayNights = useMemo(() => (weekdays ? picked.filter((n) => days.has(weekdayOf(n.ymd))) : picked), [picked, days, weekdays]);
  const typedNights = useMemo(() => typedBookingNights(dayNights, typed.booking, data.base), [dayNights, typed.booking, data.base]);
  // «Вернуть к базовой» only where there is a base price to return to: runs of consecutive such nights, one clear each.
  const resetRanges = useMemo(() => {
    const out: { from: string; to: string }[] = [];
    for (const n of typedNights) {
      if (n.base == null) continue;
      const last = out[out.length - 1];
      if (last && addDays(last.to, 1) === n.ymd) last.to = n.ymd;
      else out.push({ from: n.ymd, to: n.ymd });
    }
    return out;
  }, [typedNights]);
  const typedWithoutBase = typedNights.filter((n) => n.base == null).length;
  // «29.10 — 260 (базовая 250)», the first three nights, then «и ещё N».
  const typedShown = typedNights.slice(0, 3).map((n) => {
    const day = format(ymdToDate(n.ymd), 'dd.MM');
    return n.base != null
      ? t('typedItemBase', { day, price: fmt.format(n.price), base: fmt.format(n.base) })
      : t('typedItem', { day, price: fmt.format(n.price) });
  });
  const typedList =
    typedNights.length > 3 ? t('typedMore', { list: typedShown.join(', '), count: typedNights.length - 3 }) : typedShown.join(', ');
  const [keepTyped, setKeepTyped] = useState(false);

  const fail = (e: unknown) => toast.error(getApiErrorMessage(e) ?? t('saveError'));
  /** The field starts from the price there is now (the manager typed it over by hand from the cell). */
  const basePrefillValue = useMemo(() => basePrefill(picked, data.base), [picked, data.base]);
  const bookingNow = useMemo(() => bookingHint(picked, data.base), [picked, data.base]);

  /** Asks the server what a send would change now; `scroll` brings the result into view (after a save). */
  const check = (scroll: boolean) => {
    setSent(null);
    base.previewBooking.mutate(
      { from, to },
      {
        onSuccess: (p) => {
          setPreview(p);
          if (scroll) requestAnimationFrame(() => sendRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
        },
        onError: (e) => {
          setPreview(null);
          fail(e);
        },
      },
    );
  };
  // After a save the price goes on to Booking only with «Отправить»; when Booking cannot be sent to, a save only saves.
  const canCheck = !sendBlock && !running;
  // One read per press: the parent drops `autoCheck` right away, so a remount (sheet reopened) does not check again;
  // a press on the range already picked (panel mounted) still checks.
  // StrictMode (dev) re-runs the effect with the same props: the ref keeps it to one Booking read.
  const autoCheckedRef = useRef(false);
  useEffect(() => {
    if (!autoCheck) {
      autoCheckedRef.current = false;
      return;
    }
    if (autoCheckedRef.current) return;
    autoCheckedRef.current = true;
    onAutoChecked?.();
    if (canCheck) check(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCheck]);

  /** Drops the own Booking price of the listed nights that have a base price: the base price applies there again. */
  const resetTyped = async () => {
    try {
      for (const r of resetRanges) await guest.setNightPrices.mutateAsync({ from: r.from, to: r.to, price: null, channel: 'booking' });
    } catch (e) {
      fail(e);
      return;
    }
    toast.success(t('typedCleared'));
    if (canCheck) check(true);
    else setPreview(null);
  };
  const resetPending = guest.setNightPrices.isPending && guest.setNightPrices.variables?.channel === 'booking';
  const canReset = resetRanges.length > 0 && !resetPending && !running;

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" aria-label={t('title')}>
      <div className="flex items-baseline gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-semibold">{t('title')}</h3>
        <span className="text-xs text-muted-foreground">{range}</span>
      </div>
      <p className="text-xs text-muted-foreground">
        {min == null
          ? t('noneYet')
          : min === max
            ? t('now', { price: fmt.format(min), currency: currency ?? '' })
            : t('nowRange', { min: fmt.format(min), max: fmt.format(max!), currency: currency ?? '' })}
        {withoutBase > 0 && min != null ? ` ${t('someWithout', { count: withoutBase })}` : ''}
      </p>

      {/* The channel percents used to hide under a button at the bottom: what goes where is visible here. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-muted/60 px-3 py-2 text-xs">
        <span className="min-w-0 flex-1">
          {t('channelsLine', {
            booking: pctLabel(data.channels.booking.markupPct),
            airbnb: pctLabel(data.channels.airbnb.markupPct),
          })}
        </span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-8 px-2 text-xs"
          onClick={() => {
            setShowRules(true);
            requestAnimationFrame(() => rulesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
          }}
        >
          {t('channelsEdit')}
        </Button>
        <span className="basis-full text-[11px] text-muted-foreground">{t('channelsNote')}</span>
      </div>

      {dayChoice.length > 1 ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{t('weekdays')}</p>
          <div className="grid grid-cols-7 gap-1">
            {WEEKDAYS.map((d) => (
              <ChoiceChip
                key={d}
                compact
                selected={pickedDays.has(d) && days.has(d)}
                disabled={!pickedDays.has(d)}
                onClick={() => {
                  const next = new Set(days);
                  if (next.has(d)) next.delete(d);
                  else next.add(d);
                  if (dayChoice.some((x) => next.has(x))) setDays(next);
                }}
              >
                {tw(d)}
              </ChoiceChip>
            ))}
          </div>
        </div>
      ) : null}

      <PriceForm
        key={`base|${from}|${to}|${basePrefillValue ?? ''}`}
        initial={basePrefillValue}
        placeholder={bookingNow != null ? prefillText(bookingNow) : undefined}
        hint={bookingNow != null ? t('bookingNowHint', { price: fmt.format(bookingNow), currency: currency ?? '' }) : undefined}
        label={t('baseLabel')}
        saveLabel={canCheck ? t('saveBaseAndCheck') : t('saveBase')}
        clearLabel={t('clearBase')}
        pending={base.setRange.isPending}
        onSave={(price) =>
          base.setRange.mutate(
            { from, to, price, ...(weekdays ? { weekdays } : {}) },
            {
              onSuccess: () => {
                if (price != null && canCheck) {
                  toast.success(t('baseSavedChecking'));
                  check(true);
                } else {
                  setPreview(null);
                  toast.success(price == null ? t('baseCleared') : t('baseSaved'));
                }
              },
              onError: fail,
            },
          )
        }
      />

      {data.discountsEnabled ? (
        <DiscountSection
          propertyId={propertyId}
          from={from}
          to={to}
          data={data}
          airbnbMode={airbnbMode}
          canCheck={canCheck}
          disabled={running}
          onChanged={(checkBooking) => (checkBooking ? check(true) : setPreview(null))}
        />
      ) : null}

      {typedNights.length > 0 && !keepTyped ? (
        <div
          className="space-y-2 rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100"
        >
          <p className="flex gap-1.5">
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            <span>
              {t('typedWarn', { count: typedNights.length, total: dayNights.length, list: typedList })}
              {typedWithoutBase > 0 ? ` ${t('typedNoBase', { count: typedWithoutBase })}` : ''}
            </span>
          </p>
          <div className="flex flex-wrap gap-2 pl-5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="border-amber-400 bg-transparent text-amber-900 hover:bg-amber-100 dark:border-amber-500/60 dark:text-amber-100 dark:hover:bg-amber-500/20"
              disabled={!canReset}
              onClick={() => void resetTyped()}
            >
              {resetPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
              {t('typedReset')}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setKeepTyped(true)}>
              {t('typedKeep')}
            </Button>
          </div>
        </div>
      ) : null}

      <div ref={sendRef} className="space-y-2 rounded-lg border border-border p-3">
        <h4 className="text-xs font-semibold">{t('sendTitle')}</h4>
        {sendBlock ? <p className="text-xs text-amber-700 dark:text-amber-400">{t(`block.${sendBlock}`)}</p> : null}

        {preview ? (
          <div className="space-y-1.5 text-xs">
            <p className="font-medium">
              {preview.changes.price > 0
                ? t('previewChanges', { count: preview.changes.price })
                : typedNights.length > 0
                  ? t('previewNothingTyped')
                  : t('previewNothing')}
            </p>
            {preview.ranges.length > 0 ? (
              <ul className="space-y-0.5 tabular-nums">
                {preview.ranges.map((r) => {
                  const now = r.nights === 1 ? nowOnBooking.get(r.dateFrom) : null;
                  return (
                    <li key={r.dateFrom}>
                      {format(ymdToDate(r.dateFrom), 'dd.MM')}
                      {r.nights > 1 ? `–${format(ymdToDate(addDays(r.dateToExclusive, -1)), 'dd.MM')}` : ''}:{' '}
                      {now != null ? `${fmt.format(now)} → ` : '→ '}
                      <span className="font-semibold">{fmt.format(r.price)}</span> {preview.currency}
                    </li>
                  );
                })}
                {preview.requests > preview.ranges.length ? <li>…</li> : null}
              </ul>
            ) : null}
            <SkippedLine skipped={preview.skipped} />
            {typedNights.length > 0 ? (
              <div className="space-y-1 rounded-md border border-amber-300/70 bg-amber-50 px-2 py-1.5 text-amber-950 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100">
                <p>{t('typedInPreview', { count: typedNights.length, list: typedList })}</p>
                <button
                  type="button"
                  className="text-left font-medium underline underline-offset-2 disabled:opacity-60"
                  disabled={!canReset}
                  onClick={() => void resetTyped()}
                >
                  {t('typedResetCheck')}
                </button>
              </div>
            ) : null}
            {preview.tooMany ? <p className="text-amber-700 dark:text-amber-400">{t('tooMany')}</p> : null}
            {preview.changes.price > 0 && !preview.tooMany ? (
              <Button
                type="button"
                size="sm"
                className="mt-1 gap-1.5"
                disabled={!!sendBlock || base.sendBooking.isPending || running}
                onClick={() =>
                  base.sendBooking.mutate(
                    { from, to, fingerprint: preview.fingerprint },
                    {
                      onSuccess: (started) => {
                        setSent({
                          jobId: started.id,
                          ranges: preview.ranges.filter((r) => !r.closed),
                          currency: preview.currency,
                          more: preview.requests > preview.ranges.length,
                        });
                        setPreview(null);
                        toast.success(t('sendStarted'));
                      },
                      onError: (e) => {
                        // 409: the prices changed since the check — the next click checks again.
                        setPreview(null);
                        fail(e);
                      },
                    },
                  )
                }
              >
                <Send className="h-3.5 w-3.5" aria-hidden />
                {t('send', { count: preview.changes.price })}
              </Button>
            ) : null}
          </div>
        ) : null}

        <Button type="button" size="sm" variant="outline" disabled={datesOff || base.previewBooking.isPending || running} onClick={() => check(false)}>
          {base.previewBooking.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
          {preview ? t('checkAgain', { range }) : t('check', { range })}
        </Button>

        {belowMin && minPrice ? (
          <p className="rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
            {t('belowMinStay', {
              nights: belowMin.nights,
              total: fmt.format(belowMin.total),
              floor: fmt.format(belowMin.floor),
              min: fmt.format(minPrice),
              currency: currency ?? '',
            })}
          </p>
        ) : null}

        {shownJob && shownJob.action === 'price' ? (
          <p
            role="status"
            className={cn(
              'rounded-lg px-3 py-2 text-xs',
              shownJob.state === 'done' && shownJob.failed.length === 0 && !shownJob.verify?.mismatched.length && !shownJob.verify?.error
                ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-500/10 dark:text-emerald-200'
                : shownJob.state === 'running'
                  ? 'bg-muted'
                  : 'bg-amber-50 text-amber-950 dark:bg-amber-500/10 dark:text-amber-100',
            )}
          >
            {shownJob.state === 'running'
              ? t('jobRunning', { sent: shownJob.sent, total: shownJob.total })
              : sent && shownJob.id === sent.jobId && shownJob.state === 'done' && shownJob.failed.length === 0 && !shownJob.verify?.mismatched.length && !shownJob.verify?.error
                ? t('sentDone', {
                    time: format(new Date(shownJob.finishedAt ?? Date.now()), 'HH:mm'),
                    list: sent.ranges
                      .map(
                        (r) =>
                          `${format(ymdToDate(r.dateFrom), 'dd.MM')}${r.nights > 1 ? `–${format(ymdToDate(addDays(r.dateToExclusive, -1)), 'dd.MM')}` : ''} — ${fmt.format(r.price)} ${sent.currency}`,
                      )
                      .join(', ') + (sent.more ? ', …' : ''),
                  })
                : t('jobDone', {
                    state: t(`jobState.${shownJob.state}`),
                    applied: shownJob.applied?.price ?? 0,
                    mismatched: shownJob.verify?.mismatched.length ?? 0,
                    failed: shownJob.failed.length,
                  })}
          </p>
        ) : null}
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <h4 className="text-xs font-semibold">{t('typedTitle')}</h4>
        {(['booking', 'airbnb'] as const).map((channel) => {
          const typedHere = picked.filter((n) => typed[channel][n.ymd] != null).length;
          // The own price the nights share already — the field starts from it.
          const typedNow = samePrice(picked.map((n) => typed[channel][n.ymd]));
          return (
            <PriceForm
              key={`${channel}|${from}|${to}|${typedNow ?? ''}`}
              initial={typedNow}
              label={t(channel === 'booking' ? 'typedBooking' : 'typedAirbnb', { count: typedHere })}
              saveLabel={t('saveTyped')}
              clearLabel={t('clearTyped')}
              pending={guest.setNightPrices.isPending && guest.setNightPrices.variables?.channel === channel}
              onSave={(price) =>
                guest.setNightPrices.mutate(
                  { from, to, price, channel },
                  {
                    onSuccess: () => {
                      toast.success(price == null ? t('typedCleared') : t('typedSaved'));
                      // A Booking price changes what a send would do: check again at once.
                      if (channel === 'booking' && price != null && canCheck) check(true);
                      else setPreview(null);
                    },
                    onError: fail,
                  },
                )
              }
            />
          );
        })}
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={datesOff || fillFrom > fillTo || base.fillFromBooking.isPending}
            onClick={() =>
              base.fillFromBooking.mutate(
                { from: fillFrom, to: fillTo },
                {
                  onSuccess: (r) => {
                    setPreview(null);
                    toast.success(t('filled', { filled: r.filled, kept: r.kept, notOpen: r.notOpen }));
                  },
                  onError: fail,
                },
              )
            }
          >
            {base.fillFromBooking.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
            {fillMonth ? t('fillFromBooking') : t('fillFromBookingRange', { range })}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setShowRules((v) => !v)} aria-expanded={showRules}>
            {t('rulesToggle')}
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">{t(fillMonth ? 'fillHint' : 'fillHintRange')}</p>

        {showRules ? (
          <div ref={rulesRef} className="scroll-mt-4 space-y-3 rounded-lg bg-muted/50 p-3">
            {(['booking', 'airbnb'] as const).map((channel) => (
              <ChannelRuleForm
                key={`${channel}|${data.channels[channel].isDefault}`}
                channel={channel}
                rule={data.channels[channel]}
                pending={base.saveChannel.isPending && base.saveChannel.variables?.channel === channel}
                onSave={(input) =>
                  base.saveChannel.mutate(
                    { channel, input },
                    {
                      onSuccess: () => {
                        setPreview(null);
                        toast.success(t('rulesSaved'));
                      },
                      onError: fail,
                    },
                  )
                }
              />
            ))}
            <p className="text-[11px] text-muted-foreground">{t('rulesHint')}</p>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** «+10 %», «−5 %», «0 %» — the channel markup as the line under the base price shows it. */
function pctLabel(pct: number): string {
  if (pct > 0) return `+${pct} %`;
  if (pct < 0) return `−${Math.abs(pct)} %`;
  return '0 %';
}

function addDays(ymd: string, days: number): string {
  const d = new Date(Date.parse(`${ymd}T12:00:00Z`) + days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function SkippedLine({ skipped }: { skipped: CalendarDatesPreview['skipped'] }) {
  const t = useTranslations('calendar.propertyMonth.basePrice.skipped');
  const parts = (['unchanged', 'closed', 'crm', 'booked', 'belowMin', 'missing'] as const)
    .filter((k) => skipped[k] > 0)
    .map((k) => t(k, { count: skipped[k] }));
  return parts.length ? <p className="text-muted-foreground">{parts.join(' · ')}</p> : null;
}

function PriceForm({
  initial = null,
  placeholder,
  hint,
  label,
  saveLabel,
  clearLabel,
  pending,
  onSave,
}: {
  /** The price the field starts with (the parent remounts the form with a key when it changes). */
  initial?: number | null;
  /** Shown greyed in the empty field — a reference, never saved by itself. */
  placeholder?: string;
  /** A line under the field (what the price is now elsewhere). */
  hint?: string;
  label: string;
  saveLabel: string;
  clearLabel: string;
  pending: boolean;
  onSave: (price: number | null) => void;
}) {
  const t = useTranslations('calendar.propertyMonth.basePrice');
  const [value, setValue] = useState(() => prefillText(initial));
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = parseNumber(value);
    if (n == null || Number.isNaN(n) || n <= 0) {
      setError(t('priceError'));
      return;
    }
    onSave(n);
  };
  return (
    <form onSubmit={submit} className="space-y-1" noValidate>
      <label className="block text-xs text-muted-foreground">{label}</label>
      <div className="flex flex-wrap items-center gap-2">
        {/* `cn` only joins classes: the Input's own w-full wins over a width given to it — size the wrapper. */}
        <div className="w-28 shrink-0">
          <Input
            className="h-9"
            inputMode="decimal"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            aria-label={label}
            aria-invalid={!!error}
            placeholder={placeholder}
          />
        </div>
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
          {saveLabel}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => onSave(null)}>
          {clearLabel}
        </Button>
      </div>
      {hint ? <p className="text-[11px] text-muted-foreground">{hint}</p> : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </form>
  );
}

function ChannelRuleForm({
  channel,
  rule,
  pending,
  onSave,
}: {
  channel: GuestPriceChannel;
  rule: BasePriceOverview['channels'][GuestPriceChannel];
  pending: boolean;
  onSave: (input: { markupPct: number; singleGuestPct: number | null; extraGuestPct: number | null }) => void;
}) {
  const t = useTranslations('calendar.propertyMonth.basePrice');
  const [markup, setMarkup] = useState(String(rule.markupPct));
  const [single, setSingle] = useState(rule.singleGuestPct == null ? '' : String(rule.singleGuestPct));
  const [extra, setExtra] = useState(rule.extraGuestPct == null ? '' : String(rule.extraGuestPct));
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const m = parseNumber(markup);
    const s = parseNumber(single);
    const x = parseNumber(extra);
    const whole = (v: number | null, lo: number, hi: number) => v == null || (Number.isInteger(v) && v >= lo && v <= hi);
    if (m == null || !whole(m, -50, 200) || !whole(s, 0, 90) || !whole(x, 0, 200)) {
      setError(t('ruleError'));
      return;
    }
    setError(null);
    onSave({ markupPct: m, singleGuestPct: s, extraGuestPct: x });
  };
  return (
    <form onSubmit={submit} className="space-y-1.5" noValidate>
      <h4 className="text-xs font-semibold">{channel === 'booking' ? 'Booking' : 'Airbnb'}</h4>
      <div className="grid grid-cols-3 gap-2">
        {[
          { label: t('fMarkup'), value: markup, set: setMarkup },
          { label: t('fSingle'), value: single, set: setSingle },
          { label: t('fExtra'), value: extra, set: setExtra },
        ].map((f) => (
          <label key={f.label} className="space-y-1 text-xs">
            <span className="text-muted-foreground">{f.label}</span>
            <Input
              className="h-9"
              inputMode="numeric"
              value={f.value}
              onChange={(e) => {
                f.set(e.target.value);
                setError(null);
              }}
            />
          </label>
        ))}
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
        {t('rulesSave')}
      </Button>
    </form>
  );
}
