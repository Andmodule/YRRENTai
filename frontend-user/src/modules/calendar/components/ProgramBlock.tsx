'use client';

/**
 * Площадка брони видна на самой карточке: цвет карточки и буква (B — Booking, A — Airbnb), как в фильтре
 * площадок и строках B / A месяца объекта (просьба менеджера 2026-12-09). Свои брони — обычная карточка.
 */

import { memo, useCallback, useMemo } from 'react';
import {
  ProgramBox,
  ProgramContent,
  useProgram,
} from 'planby';
import type { ProgramItem as PlanbyProgramRow } from 'planby/dist/Epg/helpers/types';
import { format } from 'date-fns';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { useDateLocale } from '@/hooks/useDateLocale';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { BookingStatus, Reservation } from '../types';
import { calendarTimelineCardClasses } from '../lib/calendar-status-styles';
import { parseLocalCalendarDay } from '../lib/calendar-api-dates';
import { countNights } from '../lib/property-meta';
import { formatDisplayTotal } from '../lib/resolve-display-total';

const WIDE_NIGHTS_PX = 120;

/**
 * The platform of a booking at a glance: a coloured edge on the left of the bar (Booking blue, Airbnb rose), the
 * same colours as the chips of the channel filter. Own bookings keep the plain bar.
 */
export const CHANNEL_EDGE: Partial<Record<Reservation['channel'], string>> = {
  booking: 'border-l-4 border-l-blue-600 dark:border-l-blue-400',
  airbnb: 'border-l-4 border-l-rose-500 dark:border-l-rose-400',
};

/**
 * The whole card in the platform's colour too, with its letter (manager 2026-12-09: «непонятно, гости откуда —
 * буквы, может цветами»): Booking blue «B», Airbnb rose «A», as the B / A lines of the property month — a shade
 * deeper than the pale own (blue-100) and cleaning (rose-100) cards. The colours are `!important`: planby paints
 * the card background itself. Own bookings keep the plain card.
 */
const CHANNEL_CARD: Partial<Record<Reservation['channel'], string>> = {
  booking: 'bg-blue-200! text-blue-950 dark:bg-blue-800/80! dark:text-blue-50',
  airbnb: 'bg-rose-200! text-rose-950 dark:bg-rose-800/70! dark:text-rose-50',
};
const CHANNEL_LETTER: Partial<Record<Reservation['channel'], { letter: string; className: string }>> = {
  booking: { letter: 'B', className: 'bg-blue-600 text-white' },
  airbnb: { letter: 'A', className: 'bg-rose-500 text-white' },
};

const statusLabelKey: Record<BookingStatus, string> = {
  confirmed: 'statusConfirmed',
  pending: 'statusPending',
  cleaning: 'statusCleaning',
  blocked: 'statusBlocked',
  cancelled: 'statusCancelled',
};

/**
 * Полоска совпадает с Planby: since/till = полдень заезда / полдень выезда → 12h заезд : 24×(n−1)h ночи : 12h выезд.
 * Оттенки подобраны так, чтобы слева→направо яркость не «переворачивалась» между light/dark (слева темнее заезда, справа светлее выезда).
 */
function NightSegmentStrip({ nightCount, t }: { nightCount: number; t: (key: string) => string }) {
  const n = Math.max(1, nightCount);
  const growO = 12;
  const growG = 12;
  const growB = Math.max(0, 24 * n - 24);
  return (
    <div className="flex h-2.5 w-full shrink-0 overflow-hidden rounded-t-lg" aria-hidden>
      <div
        className="min-w-0 bg-teal-800 dark:bg-teal-700"
        style={{ flex: `${growO} 1 0%` }}
        title={t('timelineSegmentCheckin')}
      />
      {growB > 0 ? (
        <div
          className={cn('min-w-0 bg-sky-600 dark:bg-sky-700')}
          style={{ flex: `${growB} 1 0%` }}
          title={t('timelineSegmentStay')}
        />
      ) : null}
      <div
        className="min-w-0 bg-emerald-500 dark:bg-emerald-400"
        style={{ flex: `${growG} 1 0%` }}
        title={t('timelineSegmentCheckout')}
      />
    </div>
  );
}

interface ProgramBlockProps {
  program: {
    program: PlanbyProgramRow;
    isRTL: boolean;
    isBaseTimeFormat: boolean;
  };
  onSelect: (r: Reservation) => void;
  isMobile: boolean;
  /** Channel rack prices for OTA total fallback when CRM total is 0. */
  otaNightlyPrices?: Record<string, number>;
  otaNightlyPricesFrom?: Record<string, number>;
  /** Property / OTA currency when booking.currency is missing. */
  displayCurrencyFallback?: string | null;
}

export const ProgramBlock = memo(function ProgramBlock({
  program,
  onSelect,
  isMobile: _isMobile,
  otaNightlyPrices,
  otaNightlyPricesFrom,
  displayCurrencyFallback,
}: ProgramBlockProps) {
  const t = useTranslations('calendar');
  const locale = useDateLocale();
  const p = program.program;
  const { styles: layoutStyles } = useProgram({
    program: p,
    isRTL: program.isRTL,
    isBaseTimeFormat: program.isBaseTimeFormat,
    minWidth: 48,
  });
  const data = p.data as PlanbyProgramRow['data'] & { _reservation?: Reservation };
  const reservation = data._reservation;
  const status: BookingStatus = reservation?.status ?? 'pending';

  const blockWidth = layoutStyles.width;
  const showNights = blockWidth >= WIDE_NIGHTS_PX && reservation;
  const nights = reservation ? countNights(reservation.checkIn, reservation.checkOut) : 0;

  const tooltipText = useMemo(() => {
    if (!reservation) return '';
    if (reservation.otaInventoryBlock) {
      return [
        t('otaInventoryBlockedTooltip'),
        `${format(parseLocalCalendarDay(reservation.checkIn), 'd MMM', { locale })} → ${format(parseLocalCalendarDay(reservation.checkOut), 'd MMM yyyy', { locale })}`,
      ].join('\n');
    }
    const price = formatDisplayTotal(
      reservation.totalPrice,
      reservation.currency,
      reservation.checkIn,
      reservation.checkOut,
      otaNightlyPrices,
      t('priceUnavailable'),
      otaNightlyPricesFrom,
      displayCurrencyFallback,
    );
    const st = t(statusLabelKey[reservation.status]);
    const channel = reservation.channel === 'booking' || reservation.channel === 'airbnb' ? t(reservation.channel === 'booking' ? 'channelBooking' : 'channelAirbnb') : null;
    const lines = [
      channel ? `${reservation.guestName} · ${channel}` : reservation.guestName,
      `${format(parseLocalCalendarDay(reservation.checkIn), 'd MMM', { locale })} → ${format(parseLocalCalendarDay(reservation.checkOut), 'd MMM yyyy', { locale })}`,
      st,
      price,
    ];
    if (reservation.fromOta) lines.push(t('otaSyncedTooltip'));
    if (reservation.overbookingConflict) lines.push(t('overbookingConflictTooltip'));
    if (status !== 'cancelled' && status !== 'blocked') {
      lines.push('', t('timelineLegendShort'));
    }
    return lines.join('\n');
  }, [
    reservation,
    locale,
    t,
    status,
    otaNightlyPrices,
    otaNightlyPricesFrom,
    displayCurrencyFallback,
  ]);

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (reservation) onSelect(reservation);
    },
    [onSelect, reservation],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        if (reservation) onSelect(reservation);
      }
    },
    [onSelect, reservation],
  );

  /** Отмена: тонкая полоска сверху слота — не перехватывает клик по сетке под собой. */
  if (status === 'cancelled' && reservation) {
    const ribbon = (
      <button
        type="button"
        data-testid="program-item"
        className="pointer-events-auto absolute left-0 top-0 z-[3] h-2.5 min-h-[10px] w-full max-w-full rounded-sm border border-border/60 bg-muted-foreground/35 outline-none transition-colors hover:bg-muted-foreground/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background dark:bg-zinc-500/30 dark:hover:bg-zinc-500/45"
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        aria-label={tooltipText ? tooltipText.replace(/\n/g, ', ') : reservation.guestName}
      />
    );
    return (
      <div
        className="pointer-events-none absolute z-[5]"
        style={{ ...layoutStyles.position, width: layoutStyles.width }}
      >
        <Tooltip>
          <TooltipTrigger asChild>{ribbon}</TooltipTrigger>
          <TooltipContent side="top" className="max-w-sm whitespace-pre-line">
            {tooltipText}
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }

  const channelOf = reservation && !reservation.otaInventoryBlock ? reservation.channel : null;
  // Only live stays take the platform colour: a block or a cleaning keeps its own look.
  const channelCard = channelOf && (status === 'confirmed' || status === 'pending') ? CHANNEL_CARD[channelOf] : undefined;
  const channelLetter = channelOf ? CHANNEL_LETTER[channelOf] : undefined;

  const blockInner = (
    <ProgramContent
      className={cn(
        'box-border flex h-full min-h-[40px] w-full flex-col overflow-hidden rounded-lg border shadow-sm',
        channelCard ?? calendarTimelineCardClasses[status],
        // Brighter than the pale own / cleaning cards; the border colour is left to the conflict ring below.
        channelCard && !reservation?.overbookingConflict && (channelOf === 'booking' ? 'border-blue-400 dark:border-blue-600' : 'border-rose-400 dark:border-rose-600'),
        reservation && !reservation.otaInventoryBlock ? CHANNEL_EDGE[reservation.channel] : null,
        reservation?.overbookingConflict &&
          'ring-2 ring-destructive/80 border-destructive dark:ring-red-500/70',
      )}
      data-testid="program-content"
      width={layoutStyles.width}
      isLive={false}
    >
      {status === 'blocked' ? (
        <div
          className="h-2.5 w-full shrink-0 bg-zinc-950 dark:bg-black"
          title={t('timelineSegmentTechnical')}
          aria-hidden
        />
      ) : (
        <NightSegmentStrip nightCount={nights} t={t} />
      )}
      <button
        type="button"
        className={cn(
          'flex min-h-0 flex-1 items-center justify-between gap-1 rounded-b-lg px-1.5 py-0.5 text-left text-xs font-medium',
          'cursor-pointer transition-colors duration-200 hover:brightness-95 dark:hover:brightness-110',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        )}
        role="button"
        tabIndex={0}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        aria-label={tooltipText ? tooltipText.replace(/\n/g, ', ') : 'booking'}
      >
        {channelLetter ? (
          <span
            className={cn('shrink-0 rounded px-1 text-[10px] font-bold leading-4', channelLetter.className)}
            aria-hidden
          >
            {channelLetter.letter}
          </span>
        ) : null}
        {reservation ? (
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium leading-tight text-foreground">
            {reservation.otaInventoryBlock ? t('otaInventoryBlockedLabel') : reservation.guestName}
          </span>
        ) : null}
        {showNights && reservation ? (
          <span className="shrink-0 text-[10px] font-normal text-muted-foreground">
            {nights} {t('nightsShort')}
          </span>
        ) : null}
      </button>
    </ProgramContent>
  );

  return (
    <ProgramBox
      width={layoutStyles.width}
      style={layoutStyles.position}
      className="z-[5]"
      data-testid="program-item"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
    >
      {reservation && tooltipText ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="h-full w-full">{blockInner}</div>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-sm whitespace-pre-line">
            {tooltipText}
          </TooltipContent>
        </Tooltip>
      ) : (
        blockInner
      )}
    </ProgramBox>
  );
});
