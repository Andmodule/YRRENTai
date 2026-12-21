'use client';

import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { format } from 'date-fns';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { CheckCircle2, AlertTriangle, Loader2, Plus, Settings2, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { getApiErrorMessage } from '@/lib/api/error-message';
import { cn } from '@/lib/utils';
import { useAirbnbDiscounts, useGuestPrice, useGuestPriceMutations, useReadAirbnbDiscounts } from '@/modules/pricing/hooks';
import type { BasePriceOverview, ChannelProfile, ChannelProfileInput, GuestPriceChannel, AirbnbDeals } from '@/modules/pricing/api';
import {
  airbnbStayInput,
  bookingStayInput,
  occupancyFactor,
  countBookedOrClosed,
  gapPct,
  guestPriceBreakdown,
  stayBelowMin,
  type GuestPriceBreakdown,
  type GuestPriceLine,
  type GuestPriceScenario,
  type StayQuoteInput,
} from '@/modules/pricing/lib/guest-price';
import { ymdToDate } from '@/modules/pricing/lib/pricing-ui';
import type { MonthNight } from '../lib/property-month';

type Quote = StayQuoteInput & { breakdown: GuestPriceBreakdown | null };
type OpenForm = 'observe' | 'airbnb' | 'settings' | null;

/** «12,5» / «12.5» → 12.5; empty → null; anything else → NaN. */
function parseNumber(s: string): number | null {
  const v = s.trim().replace(',', '.');
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : Number.NaN;
}

function quote(q: StayQuoteInput): Quote {
  return { ...q, breakdown: q.input.nights.length > 0 ? guestPriceBreakdown(q.input) : null };
}

/** Money as the channels print it: 241,40 — whole amounts without decimals; a signed percent: +54,11. */
function useNumbers() {
  const locale = useLocale();
  const money = useCallback(
    (n: number, currency?: string | null) => {
      const digits = Number.isInteger(n) ? 0 : 2;
      const s = new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: 2 }).format(n);
      return currency ? `${s} ${currency}` : s;
    },
    [locale],
  );
  const pct = useCallback(
    (n: number, signed = false) =>
      `${signed && n > 0 ? '+' : ''}${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n)}`,
    [locale],
  );
  return { money, pct };
}

/**
 * «Цена для гостя»: what a guest really pays for the picked nights on Booking and on Airbnb, line by line,
 * how far apart the two are, and the last calibration against Booking's own booking page.
 * Read-only towards the channels: prices come from what the calendar already has.
 */
export function GuestPricePanel({
  propertyId,
  from,
  to,
  picked,
  geniusPct,
  minPrice,
  currency,
  basePrices,
  today,
  airbnbOwnPrice = true,
}: {
  propertyId: string;
  /** Window of the month on screen — profiles and typed prices are loaded for it. */
  from: string;
  to: string;
  picked: readonly MonthNight[];
  geniusPct: number | null;
  minPrice: number | null;
  currency: string | null;
  /** «Базовая цена» when on: Airbnb nights without a typed price come from it; guest-count rules. */
  basePrices?: BasePriceOverview | null;
  /** Today (the calendar's day, browser date) — Airbnb's last-minute / early-bird discounts depend on it. */
  today?: string;
  /** Airbnb takes RentAI's own price (not connected, or «Airbnb from the base» on): RentAI's «Скидка» applies. */
  airbnbOwnPrice?: boolean;
}) {
  const t = useTranslations('calendar.propertyMonth.guestPrice');
  const { money, pct } = useNumbers();
  const data = useGuestPrice(propertyId, from, to, true);
  const mutations = useGuestPriceMutations(propertyId);
  const [scenario, setScenario] = useState<GuestPriceScenario>('min');
  const [guests, setGuests] = useState(2);
  const [open, setOpen] = useState<OpenForm>(null);

  const profiles = data.data?.profiles ?? null;
  const airbnbPrices = data.data?.nightPrices.airbnb;
  const labels = useMemo(
    () => ({
      cleaning: t('lineCleaning'),
      cityTax: t('lineCityTax'),
      mobile: t('lineMobile'),
      weekly: t('lineWeekly'),
      monthly: t('lineMonthly'),
      stay: (nights: number) => t('lineStay', { nights }),
    }),
    [t],
  );

  const booking = useMemo(
    () =>
      quote(
        bookingStayInput({
          nights: picked.map((n) => ({
            ymd: n.ymd,
            rack: n.rack,
            rackFrom: n.rackFrom,
            rateName: n.rateName,
            onSale: n.kind === 'open',
            promotions: n.promotions,
            targetingPct: n.targetingPct,
          })),
          scenario,
          geniusPct,
          profile: profiles?.booking ?? null,
          guests,
          labels,
          occupancy: occupancyFactor(guests, basePrices?.channels.booking),
        }),
      ),
    [picked, scenario, geniusPct, profiles, guests, labels, basePrices],
  );
  const airbnb = useMemo(
    () =>
      quote(
        airbnbStayInput({
          dates: picked.map((n) => n.ymd),
          profile: profiles?.airbnb ?? null,
          nightPrices: airbnbPrices ?? {},
          guests,
          labels,
          fromBase: basePrices ? { base: basePrices.base, markupPct: basePrices.channels.airbnb.markupPct } : null,
          occupancy: occupancyFactor(guests, basePrices?.channels.airbnb),
          deals: data.data?.airbnbDealsEnabled ? data.data.airbnbDeals : null,
          today,
          dealLabels: { lastMinute: t('deals.lastMinute'), earlyBird: t('deals.earlyBird') },
          rentaiDiscountPct: airbnbOwnPrice ? basePrices?.discountPct?.airbnb : undefined,
          minPrice,
        }),
      ),
    [picked, profiles, airbnbPrices, guests, labels, basePrices, data.data, today, t, airbnbOwnPrice, minPrice],
  );

  // Totals over different sets of nights cannot be compared.
  const complete = booking.missing.length === 0 && airbnb.missing.length === 0;
  const gap = complete && booking.breakdown && airbnb.breakdown ? gapPct(booking.breakdown.total, airbnb.breakdown.total) : null;
  const below = scenario === 'min' && booking.breakdown ? stayBelowMin(booking.breakdown, minPrice) : null;
  const lastCheck = data.data?.observations.find((o) => o.channel === 'booking' && o.scenario === scenario) ?? null;
  const notOnSale = countBookedOrClosed(picked);
  const first = picked[0]?.ymd ?? from;
  const last = picked[picked.length - 1]?.ymd ?? to;

  const lineLabel = (l: GuestPriceLine, channel: GuestPriceChannel): string => {
    switch (l.kind) {
      case 'rack':
        return channel === 'airbnb' ? t('lineAirbnbNights') : scenario === 'min' ? t('lineRackCheapest') : t('lineRackStandard');
      case 'genius':
        return 'Genius';
      case 'deal':
        return t('lineDeal', { name: l.label });
      default:
        return l.label;
    }
  };

  const column = (channel: GuestPriceChannel, q: Quote) => (
    <div className="min-w-0 space-y-1">
      <h4 className="text-sm font-semibold">{channel === 'booking' ? 'Booking' : 'Airbnb'}</h4>
      {q.breakdown ? (
        <>
          <dl className="space-y-0.5 text-xs tabular-nums">
            {q.breakdown.lines.map((l) => (
              <div key={`${l.kind}|${l.label}`} className="flex justify-between gap-2">
                <dt className={cn('min-w-0 truncate', l.kind === 'rack' ? '' : 'text-muted-foreground')}>{lineLabel(l, channel)}</dt>
                <dd className={cn('shrink-0', l.amount < 0 && 'text-emerald-700 dark:text-emerald-400')}>
                  {l.amount > 0 && l.kind !== 'rack' ? '+' : ''}
                  {money(l.amount)}
                </dd>
              </div>
            ))}
            {q.breakdown.vatIncluded != null ? (
              <div className="flex justify-between gap-2 text-[11px] text-muted-foreground">
                <dt>{t('vatIncluded', { pct: q.input.vatIncludedPct ?? 0 })}</dt>
                <dd>{money(q.breakdown.vatIncluded)}</dd>
              </div>
            ) : null}
          </dl>
          <p className="flex justify-between gap-2 border-t border-border pt-1 text-sm font-semibold tabular-nums">
            <span>{t('total')}</span>
            <span>{money(q.breakdown.total, currency)}</span>
          </p>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{channel === 'airbnb' ? t('airbnbNoPrice') : t('bookingNoPrice')}</p>
      )}
      {q.missing.length > 0 && q.breakdown ? (
        <p className="text-[11px] text-amber-700 dark:text-amber-400">{t('missingNights', { count: q.missing.length })}</p>
      ) : null}
    </div>
  );

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" aria-label={t('title')}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-semibold">{t('title')}</h3>
        {data.isFetching ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label={t('loading')} /> : null}
      </div>

      {data.isError ? (
        <p className="text-xs text-destructive">{getApiErrorMessage(data.error) ?? t('loadError')}</p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-md border border-border p-0.5" role="group" aria-label={t('scenarioAria')}>
          {(['min', 'regular'] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setScenario(s)}
              aria-pressed={scenario === s}
              className={cn(
                'rounded px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                scenario === s ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted',
              )}
            >
              {s === 'min' ? t('scenarioMin') : t('scenarioRegular')}
            </button>
          ))}
        </div>
        <label className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
          {t('guests')}
          <Select className="h-8 w-16 px-2 py-0 text-xs" value={guests} onChange={(e) => setGuests(Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6].map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </Select>
        </label>
      </div>

      <p className="text-[11px] text-muted-foreground">{scenario === 'min' ? t('scenarioMinHint') : t('scenarioRegularHint')}</p>

      {lastCheck ? (
        <p
          className={cn(
            'flex items-start gap-1.5 rounded-lg px-3 py-2 text-xs',
            lastCheck.withinTolerance
              ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-500/10 dark:text-emerald-200'
              : 'bg-amber-50 text-amber-950 dark:bg-amber-500/10 dark:text-amber-100',
          )}
        >
          {lastCheck.withinTolerance ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          ) : (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          )}
          <span>
            {t(lastCheck.withinTolerance ? 'checkOk' : 'checkOff', {
              date: format(new Date(lastCheck.createdAt), 'dd.MM'),
              observed: money(lastCheck.observedTotal),
              calculated: money(lastCheck.calculatedTotal),
              delta: pct(lastCheck.deltaPct, true),
            })}
          </span>
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">{t('checkNone')}</p>
      )}

      <div className="grid grid-cols-2 gap-4">
        {column('booking', booking)}
        {column('airbnb', airbnb)}
      </div>

      {gap != null ? (
        <p
          className={cn(
            'rounded-lg px-3 py-2 text-xs font-medium',
            Math.abs(gap) <= 1
              ? 'bg-muted text-foreground'
              : gap > 0
                ? 'bg-red-50 text-red-900 dark:bg-red-500/10 dark:text-red-200'
                : 'bg-amber-50 text-amber-950 dark:bg-amber-500/10 dark:text-amber-100',
          )}
        >
          {Math.abs(gap) <= 1 ? t('gapEqual') : gap > 0 ? t('gapAirbnbHigher', { pct: pct(gap) }) : t('gapAirbnbLower', { pct: pct(-gap) })}
        </p>
      ) : null}

      {below && minPrice ? (
        <p className="rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
          {t('belowMinStay', {
            nights: below.nights,
            total: money(below.total, currency),
            floor: money(below.floor, currency),
            min: money(minPrice, currency),
          })}
        </p>
      ) : null}
      {notOnSale > 0 ? <p className="text-[11px] text-muted-foreground">{t('notOnSale', { count: notOnSale })}</p> : null}

      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant={open === 'observe' ? 'secondary' : 'outline'} onClick={() => setOpen(open === 'observe' ? null : 'observe')}>
          {t('actObserve')}
        </Button>
        <Button type="button" size="sm" variant={open === 'airbnb' ? 'secondary' : 'outline'} onClick={() => setOpen(open === 'airbnb' ? null : 'airbnb')}>
          {t('actAirbnbPrice')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={open === 'settings' ? 'secondary' : 'ghost'}
          className="gap-1.5"
          onClick={() => setOpen(open === 'settings' ? null : 'settings')}
        >
          <Settings2 className="h-3.5 w-3.5" aria-hidden />
          {t('actSettings')}
        </Button>
      </div>

      {open === 'observe' ? (
        <ObserveForm
          key={`${first}|${last}|${scenario}`}
          scenario={scenario}
          pending={mutations.addObservation.isPending}
          onSubmit={(channel, observedTotal) => {
            const q = channel === 'booking' ? booking : airbnb;
            if (!q.breakdown) {
              toast.error(t('observeNoCalc'));
              return;
            }
            if (q.missing.length > 0) {
              toast.error(t('observeMissing'));
              return;
            }
            mutations.addObservation.mutate(
              {
                channel,
                scenario: channel === 'booking' ? scenario : 'min',
                guests,
                observedTotal,
                clientTotal: q.breakdown.total,
                input: q.input,
              },
              {
                onSuccess: (o) => {
                  toast.success(o.withinTolerance ? t('observeSavedOk') : t('observeSavedOff', { delta: pct(o.deltaPct, true) }));
                  setOpen(null);
                },
                onError: (e) => toast.error(getApiErrorMessage(e) ?? t('saveError')),
              },
            );
          }}
        />
      ) : null}

      {open === 'airbnb' ? (
        <AirbnbNightsForm
          key={`${first}|${last}`}
          range={first === last ? format(ymdToDate(first), 'dd.MM') : `${format(ymdToDate(first), 'dd.MM')}–${format(ymdToDate(last), 'dd.MM')}`}
          pending={mutations.setNightPrices.isPending}
          onSubmit={(price) =>
            mutations.setNightPrices.mutate(
              { from: first, to: last, price },
              {
                onSuccess: () => {
                  toast.success(price == null ? t('airbnbCleared') : t('airbnbSaved'));
                  setOpen(null);
                },
                onError: (e) => toast.error(getApiErrorMessage(e) ?? t('saveError')),
              },
            )
          }
        />
      ) : null}

      {open === 'settings' && profiles ? (
        <div className="space-y-4 rounded-lg bg-muted/50 p-3">
          {(['booking', 'airbnb'] as const).map((channel) => (
            <ProfileForm
              key={`${channel}|${profiles[channel].isDefault}|${profiles[channel].weeklyPct}|${profiles[channel].monthlyPct}`}
              channel={channel}
              profile={profiles[channel]}
              pending={mutations.saveProfile.isPending && mutations.saveProfile.variables?.channel === channel}
              onSave={(input) =>
                mutations.saveProfile.mutate(
                  { channel, input },
                  {
                    onSuccess: () => toast.success(t('settingsSaved')),
                    onError: (e) => toast.error(getApiErrorMessage(e) ?? t('saveError')),
                  },
                )
              }
            />
          ))}
          <AirbnbReadBlock propertyId={propertyId} />
          {data.data?.airbnbDealsEnabled ? (
            <AirbnbDealsForm
              key={JSON.stringify(data.data.airbnbDeals ?? null)}
              deals={data.data.airbnbDeals ?? null}
              pending={mutations.saveAirbnbDeals.isPending}
              onSave={(input) =>
                mutations.saveAirbnbDeals.mutate(input, {
                  onSuccess: () => toast.success(t('settingsSaved')),
                  onError: (e) => toast.error(getApiErrorMessage(e) ?? t('saveError')),
                })
              }
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ObserveForm({
  scenario,
  pending,
  onSubmit,
}: {
  scenario: GuestPriceScenario;
  pending: boolean;
  onSubmit: (channel: GuestPriceChannel, observedTotal: number) => void;
}) {
  const t = useTranslations('calendar.propertyMonth.guestPrice');
  const [channel, setChannel] = useState<GuestPriceChannel>('booking');
  const [total, setTotal] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = parseNumber(total);
    if (n == null || Number.isNaN(n) || n <= 0) {
      setError(t('observeTotalError'));
      return;
    }
    onSubmit(channel, n);
  };
  return (
    <form onSubmit={submit} className="space-y-2 rounded-lg bg-muted/50 p-3" noValidate>
      <p className="text-xs text-muted-foreground">
        {channel === 'booking' ? t(scenario === 'min' ? 'observeHintMin' : 'observeHintRegular') : t('observeHintAirbnb')}
      </p>
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">{t('observeChannel')}</span>
          <Select className="h-9" value={channel} onChange={(e) => setChannel(e.target.value as GuestPriceChannel)}>
            <option value="booking">Booking</option>
            <option value="airbnb">Airbnb</option>
          </Select>
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">{t('observeTotal')}</span>
          <Input
            className="h-9"
            inputMode="decimal"
            value={total}
            onChange={(e) => {
              setTotal(e.target.value);
              setError(null);
            }}
            placeholder="217,38"
            aria-invalid={!!error}
          />
        </label>
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
        {t('observeSave')}
      </Button>
    </form>
  );
}

function AirbnbNightsForm({
  range,
  pending,
  onSubmit,
}: {
  range: string;
  pending: boolean;
  onSubmit: (price: number | null) => void;
}) {
  const t = useTranslations('calendar.propertyMonth.guestPrice');
  const [price, setPrice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = parseNumber(price);
    if (n == null || Number.isNaN(n) || n <= 0) {
      setError(t('airbnbPriceError'));
      return;
    }
    onSubmit(n);
  };
  return (
    <form onSubmit={submit} className="space-y-2 rounded-lg bg-muted/50 p-3" noValidate>
      <p className="text-xs text-muted-foreground">{t('airbnbHint', { range })}</p>
      <Input
        className="h-9"
        inputMode="decimal"
        value={price}
        onChange={(e) => {
          setPrice(e.target.value);
          setError(null);
        }}
        placeholder="276"
        aria-label={t('airbnbPriceLabel')}
        aria-invalid={!!error}
      />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={pending}>
          {t('airbnbSave')}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => onSubmit(null)}>
          {t('airbnbClear')}
        </Button>
      </div>
    </form>
  );
}

type Draft = Record<
  'cleaningFee' | 'vatIncludedPct' | 'cityTaxPerGuestNight' | 'weeklyPct' | 'monthlyPct' | 'nightly' | 'weekendNightly',
  string
>;

const str = (v: number | null) => (v == null ? '' : String(v));

function ProfileForm({
  channel,
  profile,
  pending,
  onSave,
}: {
  channel: GuestPriceChannel;
  profile: ChannelProfile;
  pending: boolean;
  onSave: (input: ChannelProfileInput) => void;
}) {
  const t = useTranslations('calendar.propertyMonth.guestPrice');
  const [draft, setDraft] = useState<Draft>({
    cleaningFee: str(profile.cleaningFee),
    vatIncludedPct: str(profile.vatIncludedPct),
    cityTaxPerGuestNight: str(profile.cityTaxPerGuestNight),
    weeklyPct: str(profile.weeklyPct),
    monthlyPct: str(profile.monthlyPct),
    nightly: str(profile.nightly),
    weekendNightly: str(profile.weekendNightly),
  });
  const [extras, setExtras] = useState(profile.extraDiscounts.map((x) => ({ label: x.label, pct: String(x.pct) })));
  const [error, setError] = useState<string | null>(null);

  const fields: { key: keyof Draft; label: string; pct?: boolean; max?: number }[] =
    channel === 'booking'
      ? [
          { key: 'cleaningFee', label: t('fCleaning') },
          { key: 'vatIncludedPct', label: t('fVat'), pct: true, max: 50 },
          { key: 'cityTaxPerGuestNight', label: t('fCityTax') },
        ]
      : [
          { key: 'nightly', label: t('fNightly') },
          { key: 'weekendNightly', label: t('fWeekend') },
          { key: 'cleaningFee', label: t('fCleaning') },
          { key: 'weeklyPct', label: t('fWeekly'), pct: true, max: 99 },
          { key: 'monthlyPct', label: t('fMonthly'), pct: true, max: 99 },
          { key: 'vatIncludedPct', label: t('fVat'), pct: true, max: 50 },
          { key: 'cityTaxPerGuestNight', label: t('fCityTax') },
        ];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const input: ChannelProfileInput = {};
    for (const f of fields) {
      const n = parseNumber(draft[f.key]);
      if (n != null && (Number.isNaN(n) || n < 0 || (f.pct && (!Number.isInteger(n) || n > (f.max ?? 100))))) {
        setError(t('fieldError', { field: f.label }));
        return;
      }
      // The daily Airbnb read may have filled these two in meanwhile: sent only when changed here.
      if ((f.key === 'weeklyPct' || f.key === 'monthlyPct') && n === profile[f.key]) continue;
      (input as Record<string, number | null>)[f.key] = n;
    }
    if (channel === 'booking') {
      const list: { label: string; pct: number }[] = [];
      for (const x of extras) {
        const pct = parseNumber(x.pct);
        if (!x.label.trim() && pct == null) continue;
        if (!x.label.trim() || pct == null || Number.isNaN(pct) || pct <= 0 || pct >= 100) {
          setError(t('extraError'));
          return;
        }
        list.push({ label: x.label.trim().slice(0, 40), pct });
      }
      input.extraDiscounts = list;
    }
    setError(null);
    onSave(input);
  };

  return (
    <form onSubmit={submit} className="space-y-2" noValidate>
      <h4 className="text-sm font-semibold">{channel === 'booking' ? 'Booking' : 'Airbnb'}</h4>
      <div className="grid grid-cols-2 gap-2">
        {fields.map((f) => (
          <label key={f.key} className="space-y-1 text-xs">
            <span className="text-muted-foreground">{f.label}</span>
            <Input
              className="h-9"
              inputMode="decimal"
              value={draft[f.key]}
              onChange={(e) => {
                setDraft((d) => ({ ...d, [f.key]: e.target.value }));
                setError(null);
              }}
            />
          </label>
        ))}
      </div>
      {channel === 'airbnb' && (profile.stayDiscounts?.length ?? 0) > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t('stayFromAirbnb', {
            list: profile.stayDiscounts!.map((s) => t('stayItem', { nights: s.nights, pct: s.pct })).join(', '),
          })}
        </p>
      ) : null}
      {channel === 'booking' ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{t('extraHint')}</p>
          {extras.map((x, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                className="h-9 min-w-0 flex-1"
                value={x.label}
                maxLength={40}
                placeholder={t('extraLabel')}
                aria-label={t('extraLabel')}
                onChange={(e) => setExtras((xs) => xs.map((y, j) => (j === i ? { ...y, label: e.target.value } : y)))}
              />
              {/* `cn` only joins classes: the Input's own w-full beats w-20 — the wrapper keeps the % narrow. */}
              <div className="w-20 shrink-0">
                <Input
                  className="h-9"
                  inputMode="decimal"
                  value={x.pct}
                  placeholder="%"
                  aria-label={t('extraPct')}
                  onChange={(e) => setExtras((xs) => xs.map((y, j) => (j === i ? { ...y, pct: e.target.value } : y)))}
                />
              </div>
              <Button type="button" variant="ghost" size="icon" aria-label={t('extraRemove')} onClick={() => setExtras((xs) => xs.filter((_, j) => j !== i))}>
                <Trash2 className="h-4 w-4" aria-hidden />
              </Button>
            </div>
          ))}
          {extras.length < 5 ? (
            <Button type="button" variant="ghost" size="sm" className="gap-1.5" onClick={() => setExtras((xs) => [...xs, { label: '', pct: '' }])}>
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {t('extraAdd')}
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">{t('airbnbProfileHint')}</p>
      )}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
        {t('settingsSave')}
      </Button>
    </form>
  );
}

/** What Airbnb itself has as discounts, read by the server once a day. Hidden while the switch is off. */
function AirbnbReadBlock({ propertyId }: { propertyId: string }) {
  const t = useTranslations('calendar.propertyMonth.guestPrice.airbnbRead');
  const locale = useLocale();
  const { data } = useAirbnbDiscounts(propertyId);
  const read = useReadAirbnbDiscounts(propertyId);
  if (!data?.enabled || !data.available) return null;
  const when = (iso: string) =>
    new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  const lines = [
    data.weeklyPct != null ? t('weekly', { pct: data.weeklyPct }) : null,
    data.monthlyPct != null ? t('monthly', { pct: data.monthlyPct }) : null,
    ...(data.stayDiscounts ?? []).map((s) => t('stay', { pct: s.pct, nights: s.nights })),
    data.lastMinutePct != null ? t('lastMinute', { pct: data.lastMinutePct, days: data.lastMinuteDays ?? 0 }) : null,
    data.earlyBirdPct != null ? t('earlyBird', { pct: data.earlyBirdPct, months: data.earlyBirdMonths ?? 0 }) : null,
  ].filter((x): x is string => x != null);
  return (
    <div className="space-y-2 border-t border-border pt-3 text-xs">
      <h4 className="text-sm font-semibold">{t('title')}</h4>
      {data.readAt ? (
        <>
          {lines.length > 0 ? (
            <ul className="space-y-0.5">
              {lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : data.other.length === 0 ? (
            <p>{t('none')}</p>
          ) : null}
          {data.other.length > 0 ? (
            <div className="text-amber-700 dark:text-amber-400">
              <p>{t('other')}</p>
              <ul className="break-words">
                {data.other.map((o, i) => (
                  <li key={i}>{o}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="text-muted-foreground">
            {t('readAt', { date: when(data.readAt) })} {data.appliedAt === data.readAt ? t('applied') : t('shownOnly')}
          </p>
        </>
      ) : (
        <p className="text-muted-foreground">{t('never')}</p>
      )}
      {data.error ? <p className="text-destructive">{data.error}</p> : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={read.isPending}
        onClick={() => read.mutate(undefined, { onError: (e) => toast.error(getApiErrorMessage(e) ?? t('readError')) })}
      >
        {read.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
        {t('readNow')}
      </Button>
    </div>
  );
}

/**
 * Airbnb's own «последняя минута» / «раннее бронирование», copied by hand from Airbnb or filled in by the daily read.
 * Only for the guest price shown here and in the A line — RentAI sends Airbnb the same price either way.
 */
function AirbnbDealsForm({
  deals,
  pending,
  onSave,
}: {
  deals: AirbnbDeals | null;
  pending: boolean;
  onSave: (input: AirbnbDeals) => void;
}) {
  const t = useTranslations('calendar.propertyMonth.guestPrice.deals');
  const [draft, setDraft] = useState({
    lastMinutePct: str(deals?.lastMinutePct ?? null),
    lastMinuteDays: str(deals?.lastMinuteDays ?? null),
    earlyBirdPct: str(deals?.earlyBirdPct ?? null),
    earlyBirdMonths: str(deals?.earlyBirdMonths ?? null),
  });
  const [error, setError] = useState<string | null>(null);
  const fields: { key: keyof typeof draft; label: string; min: number; max: number }[] = [
    { key: 'lastMinutePct', label: t('lastMinutePct'), min: 1, max: 99 },
    { key: 'lastMinuteDays', label: t('lastMinuteDays'), min: 0, max: 28 },
    { key: 'earlyBirdPct', label: t('earlyBirdPct'), min: 1, max: 99 },
    { key: 'earlyBirdMonths', label: t('earlyBirdMonths'), min: 1, max: 36 },
  ];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const out: Record<string, number | null> = {};
    for (const f of fields) {
      const n = parseNumber(draft[f.key]);
      if (n != null && (Number.isNaN(n) || !Number.isInteger(n) || n < f.min || n > f.max)) {
        setError(t('fieldError', { field: f.label, min: f.min, max: f.max }));
        return;
      }
      out[f.key] = n;
    }
    if (out.lastMinutePct != null && out.lastMinuteDays == null) return setError(t('needDays'));
    if (out.earlyBirdPct != null && out.earlyBirdMonths == null) return setError(t('needMonths'));
    setError(null);
    onSave({
      lastMinutePct: out.lastMinutePct ?? null,
      lastMinuteDays: out.lastMinutePct != null ? (out.lastMinuteDays ?? null) : null,
      earlyBirdPct: out.earlyBirdPct ?? null,
      earlyBirdMonths: out.earlyBirdPct != null ? (out.earlyBirdMonths ?? null) : null,
    });
  };

  return (
    <form onSubmit={submit} className="space-y-2 border-t border-border pt-3" noValidate>
      <h4 className="text-sm font-semibold">{t('title')}</h4>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      <div className="grid grid-cols-2 gap-2">
        {fields.map((f) => (
          <label key={f.key} className="space-y-1 text-xs">
            <span className="text-muted-foreground">{f.label}</span>
            <Input
              className="h-9"
              inputMode="numeric"
              value={draft[f.key]}
              onChange={(e) => {
                setDraft((d) => ({ ...d, [f.key]: e.target.value }));
                setError(null);
              }}
            />
          </label>
        ))}
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <Button type="submit" size="sm" disabled={pending}>
        {t('save')}
      </Button>
    </form>
  );
}
