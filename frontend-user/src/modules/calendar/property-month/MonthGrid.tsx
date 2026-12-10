'use client';

import { useMemo } from 'react';
import { format } from 'date-fns';
import { useLocale, useTranslations } from 'next-intl';
import { useDateLocale } from '@/hooks/useDateLocale';
import { cn } from '@/lib/utils';
import { signedPct } from '@/modules/pricing/lib/autoprice-ui';
import { isNotSent, isTargetingType, liveDeal, ymdToDate } from '@/modules/pricing/lib/pricing-ui';
import type { BookingCell } from '@/modules/pricing/lib/guest-price';
import type { BookingChannel } from '../types';
import { inSelection, type MonthNight, monthWeeks, type NightSelection } from '../lib/property-month';
import { useRangeDrag } from './useRangeDrag';

/**
 * Booked nights are tinted by channel with the letter of the platform, like the cards of the general calendar
 * (manager 2026-12-10: «буквы классно — добавить и в календарь объекта»). Booking and Airbnb a shade deeper than
 * before: in the dark theme the two pale tints looked alike.
 */
const CHANNEL_TONE: Record<BookingChannel, string> = {
  booking: 'bg-blue-200 text-blue-950 dark:bg-blue-800/80 dark:text-blue-50',
  airbnb: 'bg-rose-200 text-rose-950 dark:bg-rose-800/70 dark:text-rose-50',
  direct: 'bg-emerald-100 text-emerald-950 dark:bg-emerald-500/20 dark:text-emerald-100',
  other: 'bg-amber-100 text-amber-950 dark:bg-amber-500/20 dark:text-amber-100',
};
/** Same letters and colours as the cards of the general calendar (ProgramBlock). */
const CHANNEL_LETTER: Partial<Record<BookingChannel, { letter: string; name: string; className: string }>> = {
  booking: { letter: 'B', name: 'Booking', className: 'bg-blue-600 text-white' },
  airbnb: { letter: 'A', name: 'Airbnb', className: 'bg-rose-500 text-white' },
};

/** Discount badge: green only when Booking really shows it; the rest say what is going on. */
function badgeTone(n: MonthNight): { pct: number; tone: string } | null {
  const live = liveDeal(n.promotions);
  if (live) return { pct: live.discountPct, tone: 'bg-emerald-600 text-white' };
  const top = n.promotions.find((p) => !isTargetingType(p.promotionType));
  if (!top) return null;
  if (isNotSent(top.state)) {
    return { pct: top.discountPct, tone: 'border border-dashed border-red-500 text-red-700 line-through dark:text-red-300' };
  }
  if (top.state === 'pending') return { pct: top.discountPct, tone: 'bg-sky-600 text-white' };
  if (top.state === 'on') return { pct: top.discountPct, tone: 'border border-amber-500 text-amber-800 dark:text-amber-200' };
  return { pct: top.discountPct, tone: 'border border-dashed border-violet-500 text-violet-800 dark:text-violet-200' };
}

/** «Базовая цена»: the three price rows of a cell. */
export type CellRows = {
  base: number | null;
  /** «Скидка» on the night (the biggest on any channel); the B / A lines carry the lowered prices. */
  discount?: { pct: number } | null;
  booking: BookingCell | null;
  /** Airbnb's price for the night (typed, from the base, or from the settings). */
  airbnb: number | null;
  airbnbTyped: boolean;
  /** No own Airbnb price or base price: the Airbnb price is the Booking price minus Basic (what RentAI sends). */
  airbnbFromBooking?: boolean;
  /** Airbnb's own last-minute / early-bird discount on a stay from this night booked today: what the guest pays. */
  airbnbGuest?: { price: number; label: string; pct: number } | null;
};

export function MonthGrid({
  month,
  nights,
  selection,
  onPick,
  onRange,
  rows,
}: {
  /** yyyy-MM */
  month: string;
  nights: readonly MonthNight[];
  selection: NightSelection | null;
  onPick: (ymd: string) => void;
  /** A range drawn by dragging (mouse at once, finger after a long press). */
  onRange: (from: string, to: string) => void;
  /** When set, a free future night shows base / Booking / Airbnb instead of the single guest price. */
  rows?: ReadonlyMap<string, CellRows>;
}) {
  const t = useTranslations('calendar.propertyMonth');
  const dateLocale = useDateLocale();
  const locale = useLocale();
  const fmt = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }), [locale]);
  const weeks = useMemo(() => monthWeeks(month), [month]);
  const byDay = useMemo(() => new Map(nights.map((n) => [n.ymd, n])), [nights]);
  const dragRef = useRangeDrag<HTMLDivElement>(onRange);
  // 2024-01-01 is a Monday: the header row follows the grid, Monday first.
  const weekdays = useMemo(
    () => Array.from({ length: 7 }, (_, i) => format(new Date(2024, 0, 1 + i), 'EEEEEE', { locale: dateLocale })),
    [dateLocale],
  );

  return (
    <div className="min-w-0" role="grid" aria-label={t('gridAria')}>
      {rows ? (
        <p className="flex flex-wrap gap-x-3 pb-1.5 text-[11px] text-muted-foreground sm:hidden">
          <span className="font-semibold text-foreground">{t('legendBase')}</span>
          <span className="text-blue-700 dark:text-blue-300">{t('legendBooking')}</span>
          <span className="text-rose-700 dark:text-rose-300">{t('legendAirbnb')}</span>
          <span>
            <span className="text-amber-600">●</span> {t('legendPending')}
          </span>
        </p>
      ) : null}
      <div className="grid grid-cols-7 gap-1 pb-1" role="row">
        {weekdays.map((w, i) => (
          <div
            key={w}
            role="columnheader"
            className={cn('px-1 text-center text-xs font-medium capitalize text-muted-foreground', i >= 5 && 'text-foreground')}
          >
            {w}
          </div>
        ))}
      </div>
      {/* No text selection or phone menu on a long press: it starts a drag here. */}
      <div ref={dragRef} className="grid select-none gap-1 [-webkit-touch-callout:none]">
        {weeks.map((week, wi) => (
          <div key={wi} className="grid grid-cols-7 gap-1" role="row">
            {week.map((ymd, di) => {
              if (!ymd) return <div key={`e${di}`} aria-hidden />;
              const n = byDay.get(ymd);
              const selected = inSelection(selection, ymd);
              const badge = n?.kind === 'open' ? badgeTone(n) : null;
              const res = n?.reservation ?? null;
              const busy = n?.kind === 'booked' || n?.kind === 'blocked';
              const deal = n?.prices?.deal ?? null;
              const row = rows && n && !n.past && !busy ? rows.get(ymd) : undefined;
              const blocked = n?.kind === 'blocked';
              // Every night of the stay carries the letter: a later week starts mid-stay without the name.
              const letter = res && !blocked ? CHANNEL_LETTER[res.channel] : undefined;
              const dayTitle = format(ymdToDate(ymd), 'EEEE, d MMMM', { locale: dateLocale });
              return (
                <button
                  key={ymd}
                  type="button"
                  role="gridcell"
                  aria-selected={selected}
                  data-ymd={ymd}
                  onClick={() => onPick(ymd)}
                  title={letter && res ? `${dayTitle} · ${letter.name} · ${res.guestName}` : dayTitle}
                  className={cn(
                    'relative flex min-h-[72px] min-w-0 flex-col rounded-lg border p-1 text-left transition-colors sm:min-h-[92px] sm:p-1.5',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected ? 'border-primary bg-primary/10 ring-2 ring-inset ring-primary' : 'border-border bg-card hover:border-primary/50',
                    n?.kind === 'closed' && !selected && 'bg-muted/70',
                    n?.past && 'opacity-55',
                  )}
                >
                  {/* Phone: the badge goes under the day number — a column is too narrow for both. */}
                  <span className="flex flex-col items-start gap-0.5 sm:flex-row sm:justify-between sm:gap-1">
                    <span
                      className={cn(
                        'inline-flex h-6 min-w-6 items-center justify-center rounded-full text-xs font-semibold sm:text-sm',
                        n?.today && 'bg-primary px-1.5 text-primary-foreground',
                      )}
                    >
                      {Number(ymd.slice(8))}
                    </span>
                    {badge ? (
                      <span className={cn('max-w-full rounded px-0.5 text-[10px] font-bold leading-4 sm:px-1 sm:text-[11px]', badge.tone)}>
                        −{badge.pct}%
                      </span>
                    ) : null}
                  </span>

                  {busy && res ? (
                    <span
                      className={cn(
                        'mt-1 flex min-w-0 items-center gap-0.5 overflow-hidden rounded px-0.5 text-[10px] font-medium leading-4 sm:gap-1 sm:px-1 sm:text-[11px]',
                        blocked ? 'bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100' : CHANNEL_TONE[res.channel],
                      )}
                    >
                      {letter ? (
                        <>
                          <span
                            className={cn('shrink-0 rounded-sm px-[3px] text-[9px] font-bold leading-[13px] sm:text-[10px]', letter.className)}
                            aria-hidden
                          >
                            {letter.letter}
                          </span>
                          <span className="sr-only">{letter.name}</span>
                        </>
                      ) : null}
                      <span className="min-w-0 truncate">{blocked ? t('blockShort') : n?.arrival ? res.guestName : '···'}</span>
                    </span>
                  ) : n?.kind === 'closed' ? (
                    <span className="mt-1 truncate text-[10px] font-medium text-muted-foreground sm:text-[11px]">{t('closedShort')}</span>
                  ) : null}

                  {row ? (
                    <span className="mt-auto grid gap-px text-right text-[10px] leading-[14px] tabular-nums sm:text-[11px]">
                      {row.base != null ? (
                        // Own Booking price on the night: the base price does not reach Booking — struck.
                        <span
                          className={cn(
                            'font-semibold text-foreground',
                            row.booking?.typed && 'font-normal text-muted-foreground line-through',
                          )}
                          title={row.booking?.typed ? t('rowTypedTitle', { price: fmt.format(row.booking.price), base: fmt.format(row.base) }) : undefined}
                        >
                          {fmt.format(row.base)}
                          {row.discount ? (
                            // The base price stays; the discount is on the channel prices below (B / A).
                            <span className="ml-0.5 font-normal text-sky-700 dark:text-sky-300" title={t('rowDiscountTitle', { pct: row.discount.pct })}>
                              −{row.discount.pct}%
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="font-semibold text-foreground">
                          <span className="hidden sm:inline">—</span>
                          {/* Phone shows one row: without a base price it is the guest price, as before base prices. */}
                          <span className={cn('sm:hidden', deal && 'text-emerald-700 dark:text-emerald-400')}>
                            {n?.prices ? fmt.format(n.prices.regular) : '—'}
                          </span>
                        </span>
                      )}
                      {/* Phone: «B price» only — the old price, marks and the guest minimum stay for the computer. */}
                      <span className="truncate text-blue-700 dark:text-blue-300 sm:overflow-visible sm:whitespace-normal" title={t('rowBookingTitle')}>
                        {row.booking ? (
                          <>
                            {row.booking.pending ? <span className="mr-0.5 text-amber-600" aria-label={t('rowPending')}>●</span> : null}
                            {/* Phone: no letter — a 35 px cell fits the number only; the colour and the legend say it. */}
                            <span className="hidden sm:inline">B </span>
                            {row.booking.current != null ? (
                              <>
                                <span className="hidden sm:inline">{`${fmt.format(row.booking.current)}→${fmt.format(row.booking.price)}`}</span>
                                {/* Phone: when the new price is the base row above, the blue row is what Booking has now;
                                    a typed / auto / discounted / marked-up price differs from the base and stays visible here. */}
                                <span className="sm:hidden">
                                  {fmt.format(
                                    row.base != null && Math.abs(row.booking.price - row.base) < 0.005
                                      ? row.booking.current
                                      : row.booking.price,
                                  )}
                                </span>
                              </>
                            ) : (
                              fmt.format(row.booking.price)
                            )}
                            {row.booking.typed ? (
                              <span
                                className="hidden font-semibold text-amber-600 dark:text-amber-400 sm:inline"
                                title={
                                  row.base != null
                                    ? t('rowTypedTitle', { price: fmt.format(row.booking.price), base: fmt.format(row.base) })
                                    : t('rowTypedTitleNoBase', { price: fmt.format(row.booking.price) })
                                }
                              >
                                ✎
                              </span>
                            ) : null}
                            {row.booking.autoPct ? (
                              // «Автоцены» moved this night: an arrow in the cell, the percent on hover.
                              <span className="hidden text-violet-600 dark:text-violet-400 sm:inline" title={t('rowAuto', { pct: signedPct(row.booking.autoPct) })}>
                                {row.booking.autoPct < 0 ? '↓' : '↑'}
                              </span>
                            ) : null}
                            <span className="hidden text-muted-foreground sm:inline"> / {fmt.format(row.booking.minGuest)}</span>
                          </>
                        ) : (
                          <>
                            <span className="hidden sm:inline">B </span>—
                          </>
                        )}
                      </span>
                      {/* Phone: the A line only where Airbnb has a price (one listing is connected) — «A —» everywhere was noise. */}
                      <span
                        className={cn('truncate text-rose-700 dark:text-rose-300 sm:overflow-visible sm:whitespace-normal', row.airbnb == null && 'hidden sm:block')}
                        title={t(row.airbnbFromBooking ? 'rowAirbnbFromBookingTitle' : 'rowAirbnbTitle')}
                      >
                        <span className="hidden sm:inline">A </span>
                        {row.airbnb != null ? fmt.format(row.airbnb) : '—'}
                        {row.airbnbTyped ? '✎' : ''}
                        {row.airbnbGuest ? (
                          // What the guest pays after Airbnb's own discount (Airbnb takes it off; RentAI sends the price before).
                          <span
                            className="hidden text-muted-foreground sm:inline"
                            title={t('rowAirbnbGuestTitle', { label: row.airbnbGuest.label, pct: row.airbnbGuest.pct })}
                          >
                            {/* Not «→»: in the B line that means «now → not sent yet». */}
                            {` · ${fmt.format(row.airbnbGuest.price)}`}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  ) : (
                  <span className="mt-auto flex flex-wrap items-baseline justify-end gap-x-1 text-right tabular-nums">
                    {n?.minStay ? <span className="mr-auto text-[10px] text-muted-foreground">{t('minStayShort', { n: n.minStay })}</span> : null}
                    {n?.kind === 'open' && n.prices ? (
                      <>
                        {deal && n.rack != null ? (
                          <s className="hidden text-[10px] text-muted-foreground sm:inline">{fmt.format(n.rack)}</s>
                        ) : null}
                        <span className={cn('text-xs font-semibold sm:text-sm', deal && 'text-emerald-700 dark:text-emerald-400')}>
                          {fmt.format(n.prices.regular)}
                        </span>
                      </>
                    ) : n?.rack != null ? (
                      <span className="text-[10px] text-muted-foreground sm:text-[11px]">{fmt.format(n.rack)}</span>
                    ) : null}
                  </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
