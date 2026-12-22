'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ChevronDown, Loader2, Plus, RotateCcw, TrendingDown, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { getApiErrorMessage } from '@/lib/api/error-message';
import { cn } from '@/lib/utils';
import type { LadderStep, LoweringAt, LoweringNight, LoweringOccupancy, LoweringReason, LoweringRow, LoweringRun, LoweringSettings } from '../api';
import { useLowering, useLoweringMutations, useLoweringPreview, usePricingAccess } from '../hooks';
import { addDaysYmd, examplePrice, leadTimeline, loweringFilled, loweringKey, signed, sortLadder } from '../lib/lowering-ui';
import { ChoiceChip, usePriceFormatter } from './shared';

const KNOWN_ERRORS = new Set(['BUSY', 'NOT_IN_PILOT', 'NOT_ON_BOOKING', 'DATES_OFF', 'JOB_FAILED', 'JOB_STOPPED']);
const EXAMPLE_BASE = 400;
const NIGHTS_SHOWN = 21;

/** A number field: digits only, empty while typing (NaN), whole numbers out. */
function Num({ value, onChange, aria, max = 3, className }: { value: number; onChange: (v: number) => void; aria: string; max?: number; className?: string }) {
  return (
    <span className={cn('inline-block w-16', className)}>
      <Input
        inputMode="numeric"
        aria-label={aria}
        value={Number.isFinite(value) ? String(value) : ''}
        onChange={(e) => {
          const d = e.target.value.replace(/\D/g, '').slice(0, max);
          onChange(d === '' ? Number.NaN : Number(d));
        }}
      />
    </span>
  );
}

function Card({ title, hint, children, right }: { title: string; hint?: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="space-y-3 rounded-2xl border border-border bg-card px-4 py-4 sm:px-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          {hint ? <p className="max-w-2xl text-xs text-muted-foreground">{hint}</p> : null}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center gap-2 text-sm">{children}</div>;
const Muted = ({ children }: { children: ReactNode }) => <span className="text-muted-foreground">{children}</span>;

function IconButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Trash2 className="h-4 w-4" aria-hidden />
    </button>
  );
}

/**
 * «Цены → Снижение цены»: every hour the standard price of free nights follows how close the arrival is, how full
 * the property is and short gaps between bookings — within the limits. The page shows the settings, an example, the
 * plan of every pilot property (now or at a chosen day and hour, also for settings not saved yet) and the journal.
 */
export function LoweringScreen() {
  const t = useTranslations('pricing.lowering');
  const access = usePricingAccess();
  const [at, setAt] = useState<LoweringAt | undefined>(undefined);
  const { data, isLoading, isError, refetch } = useLowering(access.lowering, at);
  const { save } = useLoweringMutations();
  const [draft, setDraft] = useState<{ enabled: boolean; settings: LoweringSettings } | null>(null);
  const [propertyId, setPropertyId] = useState<string | null>(null);

  const saved = data?.saved;
  const savedKey = saved ? loweringKey(saved.enabled, saved.settings) : '';
  useEffect(() => {
    if (saved) setDraft({ enabled: saved.enabled, settings: saved.settings });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the saved values change
  }, [savedKey]);

  const filled = !!draft && loweringFilled(draft.settings);
  const draftKey = draft ? loweringKey(draft.enabled, draft.settings) : '';
  const dirty = !!saved && !!draft && draftKey !== savedKey;
  const settingsChanged = !!saved && !!draft && loweringKey(true, draft.settings) !== loweringKey(true, saved.settings);
  // The preview follows the draft half a second after the last keystroke.
  const [debounced, setDebounced] = useState<{ key: string; settings: LoweringSettings } | null>(null);
  useEffect(() => {
    if (!draft || !settingsChanged || !filled) {
      setDebounced(null);
      return;
    }
    const id = setTimeout(() => setDebounced({ key: draftKey, settings: draft.settings }), 500);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key stands for the draft
  }, [draftKey, settingsChanged, filled]);
  const preview = useLoweringPreview(access.lowering && !!debounced, debounced?.settings ?? null, debounced?.key ?? '', at);
  const previewError = preview.error ? (getApiErrorMessage(preview.error) ?? t('error')) : null;

  if (!access.lowering) {
    return <EmptyState icon={<TrendingDown className="h-8 w-8" />} title={t('disabledTitle')} description={t('disabledText')} />;
  }

  const setS = (f: (s: LoweringSettings) => LoweringSettings) => setDraft((d) => (d ? { ...d, settings: f(d.settings) } : d));
  const s = draft?.settings;
  const onSave = () => {
    if (!draft || !filled) return;
    save.mutate(
      { enabled: draft.enabled, settings: { ...draft.settings, lead: { ...draft.settings.lead, ladder: sortLadder(draft.settings.lead.ladder) } } },
      {
        onSuccess: (o) => toast.success(t(o.dryRun ? 'saved' : 'savedLive')),
        onError: (e) => toast.error(getApiErrorMessage(e) ?? t('error')),
      },
    );
  };

  const shownRows = (settingsChanged && preview.data ? preview.data.properties : data?.properties) ?? [];
  const working = shownRows.filter((p) => p.block == null);
  const blocked = (data?.properties ?? []).filter((p) => p.block != null);
  const current = working.find((p) => p.propertyId === propertyId) ?? working[0] ?? null;

  return (
    <div className="space-y-5">
      <p className="max-w-3xl text-sm text-muted-foreground">{t('intro')}</p>

      {data ? (
        <div
          className={cn(
            'space-y-1 rounded-xl border px-4 py-3 text-sm',
            data.dryRun
              ? 'border-amber-300/60 bg-amber-50 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200'
              : 'border-emerald-300/60 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200',
          )}
        >
          <p className="font-medium">{t(data.dryRun ? 'mode.dry' : 'mode.live')}</p>
          {data.replacesAutoPrice ? <p className="text-xs">{t('mode.replacesAutoPrice')}</p> : null}
          {!data.airbnbOwnPrice ? <p className="text-xs">{t('mode.airbnbFollowsBooking')}</p> : null}
          {data.leftovers ? <p className="text-xs font-semibold">{t('mode.leftovers', { count: data.leftovers })}</p> : null}
        </div>
      ) : null}

      {isError ? <ErrorState message={t('loadError')} onRetry={() => refetch()} /> : null}
      {isLoading || !s || !draft ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <>
          <Card
            title={t('switch.title')}
            hint={t('switch.hint')}
            right={
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={draft.enabled} onCheckedChange={(v) => setDraft({ ...draft, enabled: v })} aria-label={t('switch.title')} />
                {t(draft.enabled ? 'switch.on' : 'switch.off')}
              </label>
            }
          >
            {saved?.isDefault ? <p className="text-xs text-muted-foreground">{t('switch.isDefault')}</p> : null}
            {saved?.broken ? <p className="text-xs text-destructive">{t('switch.broken')}</p> : null}
          </Card>

          <LeadCard s={s} setS={setS} />
          <OccupancyCard s={s} setS={setS} />
          <GapCard s={s} setS={setS} />
          <LimitsCard s={s} setS={setS} />
          <ExampleCard s={s} />

          <div className="sticky bottom-2 z-10 flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-card/95 px-4 py-3 shadow-sm backdrop-blur sm:px-5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-1.5"
              onClick={() => data && setDraft({ enabled: draft.enabled, settings: data.defaults })}
            >
              <RotateCcw className="h-4 w-4" aria-hidden />
              {t('reset')}
            </Button>
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              {!filled ? <span className="text-destructive">{t('notFilled')}</span> : previewError ? <span className="text-destructive">{previewError}</span> : dirty ? t('dirty') : t('clean')}
            </p>
            <Button type="button" size="sm" disabled={!dirty || !filled || !!previewError || save.isPending} onClick={onSave}>
              {save.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
              {t('save')}
            </Button>
          </div>
        </>
      )}

      <section className="overflow-hidden rounded-2xl border border-border bg-card">
        <div className="space-y-3 border-b border-border/60 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold">{t('plan.title')}</h2>
            {settingsChanged ? (
              <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-semibold text-violet-800 dark:bg-violet-500/15 dark:text-violet-300">
                {preview.isFetching ? t('plan.previewLoading') : t('plan.preview')}
              </span>
            ) : null}
          </div>
          <AtPicker at={at} setAt={setAt} today={working[0]?.at.day ?? data?.properties[0]?.at.day ?? null} />
          {working.length > 1 ? (
            <div className="flex flex-wrap gap-2">
              {working.map((p) => (
                <ChoiceChip key={p.propertyId} selected={current?.propertyId === p.propertyId} onClick={() => setPropertyId(p.propertyId)}>
                  {p.name}
                </ChoiceChip>
              ))}
            </div>
          ) : null}
        </div>
        {isLoading ? (
          <div className="p-4">
            <Skeleton className="h-40 w-full" />
          </div>
        ) : !current ? (
          <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">{t('plan.nobody')}</p>
        ) : (
          <PlanView row={current} enabled={settingsChanged || !!saved?.enabled} />
        )}
        {blocked.length > 0 ? (
          <p className="border-t border-border/60 px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
            {t('plan.blocked', { count: blocked.length, names: blocked.map((b) => b.name).slice(0, 3).join(', ') })}
          </p>
        ) : null}
      </section>

      <section className="overflow-hidden rounded-2xl border border-border bg-card">
        <h2 className="border-b border-border/60 px-4 py-3 text-sm font-semibold sm:px-5">{t('journal.title')}</h2>
        {!data || data.runs.length === 0 ? (
          <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">{t('journal.empty')}</p>
        ) : (
          <ul className="divide-y divide-border/60">
            {data.runs.map((run) => (
              <JournalRow key={run.id} run={run} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

type CardProps = { s: LoweringSettings; setS: (f: (s: LoweringSettings) => LoweringSettings) => void };

function LeadCard({ s, setS }: CardProps) {
  const t = useTranslations('pricing.lowering.lead');
  const lead = s.lead;
  const setLead = (p: Partial<LoweringSettings['lead']>) => setS((x) => ({ ...x, lead: { ...x.lead, ...p } }));
  const setStep = (i: number, st: LadderStep) => setLead({ ladder: lead.ladder.map((y, j) => (j === i ? st : y)) });
  return (
    <Card title={t('title')} hint={t('hint')}>
      <div className="flex flex-wrap gap-2">
        {(['ladder', 'smooth', 'off'] as const).map((m) => (
          <ChoiceChip key={m} selected={lead.mode === m} onClick={() => setLead({ mode: m })}>
            {t(`mode.${m}`)}
          </ChoiceChip>
        ))}
      </div>
      {lead.mode === 'ladder' ? (
        <ul className="space-y-2">
          {lead.ladder.map((st, i) => (
            <li key={i} className="flex flex-wrap items-center gap-2 text-sm">
              <select
                aria-label={t('stepKind', { n: i + 1 })}
                className="h-10 rounded-lg border border-border bg-background px-2 text-sm"
                value={st.kind}
                onChange={(e) =>
                  setStep(i, e.target.value === 'days' ? { kind: 'days', days: 1, pct: st.pct } : { kind: 'hour', hour: 12, pct: st.pct })
                }
              >
                <option value="days">{t('kindDays')}</option>
                <option value="hour">{t('kindHour')}</option>
              </select>
              {st.kind === 'days' ? (
                <>
                  <Muted>{t('daysBefore')}</Muted>
                  <Num value={st.days} max={2} aria={t('daysAria', { n: i + 1 })} onChange={(v) => setStep(i, { ...st, days: v })} />
                  <Muted>{t('daysAfter')}</Muted>
                </>
              ) : (
                <>
                  <Muted>{t('hourBefore')}</Muted>
                  <Num value={st.hour} max={2} aria={t('hourAria', { n: i + 1 })} onChange={(v) => setStep(i, { ...st, hour: v })} />
                  <Muted>{t('hourAfter')}</Muted>
                </>
              )}
              <Muted>{t('lower')}</Muted>
              <Num value={st.pct} max={2} aria={t('pctAria', { n: i + 1 })} onChange={(v) => setStep(i, { ...st, pct: v })} />
              <Muted>%</Muted>
              <IconButton label={t('remove', { n: i + 1 })} onClick={() => setLead({ ladder: lead.ladder.filter((_, j) => j !== i) })} />
            </li>
          ))}
          <li>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              disabled={lead.ladder.length >= 8}
              onClick={() => setLead({ ladder: [...lead.ladder, { kind: 'hour', hour: 20, pct: 5 }] })}
            >
              <Plus className="h-4 w-4" aria-hidden />
              {t('add')}
            </Button>
          </li>
          <li className="text-xs text-muted-foreground">{t('ladderHint')}</li>
        </ul>
      ) : lead.mode === 'smooth' ? (
        <div className="space-y-2">
          <Row>
            <Muted>{t('smoothFrom')}</Muted>
            <Num value={lead.smooth.startDays} max={2} aria={t('smoothFrom')} onChange={(v) => setLead({ smooth: { ...lead.smooth, startDays: v } })} />
            <Muted>{t('smoothMiddle')}</Muted>
            <Num value={lead.smooth.maxPct} max={2} aria={t('smoothTo')} onChange={(v) => setLead({ smooth: { ...lead.smooth, maxPct: v } })} />
            <Muted>{t('smoothAfter')}</Muted>
          </Row>
          <p className="text-xs text-muted-foreground">{t('smoothHint')}</p>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t('offHint')}</p>
      )}
    </Card>
  );
}

function OccupancyCard({ s, setS }: CardProps) {
  const t = useTranslations('pricing.lowering.occupancy');
  const o = s.occupancy;
  const setO = (p: Partial<LoweringSettings['occupancy']>) => setS((x) => ({ ...x, occupancy: { ...x.occupancy, ...p } }));
  const setP = (p: Partial<LoweringSettings['occupancy']['pacing']>) => setO({ pacing: { ...o.pacing, ...p } });
  const setM = (p: Partial<LoweringSettings['occupancy']['month']>) => setO({ month: { ...o.month, ...p } });
  return (
    <Card title={t('title')} hint={t('hint')}>
      <div className="flex flex-wrap gap-2">
        {(['pacing', 'month', 'off'] as const).map((m) => (
          <ChoiceChip key={m} selected={o.mode === m} onClick={() => setO({ mode: m })}>
            {t(`mode.${m}`)}
          </ChoiceChip>
        ))}
      </div>
      {o.mode === 'pacing' ? (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">{t('pacingHint')}</p>
          <ul className="space-y-2">
            {o.pacing.windows.map((w, i) => {
              const setW = (p: Partial<typeof w>) => setP({ windows: o.pacing.windows.map((y, j) => (j === i ? { ...y, ...p } : y)) });
              return (
                <li key={i} className="flex flex-wrap items-center gap-2 text-sm">
                  <Muted>{t('windowFrom')}</Muted>
                  <Num value={w.fromDay} aria={t('windowFromAria', { n: i + 1 })} onChange={(v) => setW({ fromDay: v })} />
                  <Muted>{t('windowTo')}</Muted>
                  <Num value={w.toDay} aria={t('windowToAria', { n: i + 1 })} onChange={(v) => setW({ toDay: v })} />
                  <Muted>{t('windowTarget')}</Muted>
                  <Num value={w.targetPct} aria={t('windowTargetAria', { n: i + 1 })} onChange={(v) => setW({ targetPct: v })} />
                  <Muted>%</Muted>
                  <IconButton label={t('removeWindow', { n: i + 1 })} onClick={() => setP({ windows: o.pacing.windows.filter((_, j) => j !== i) })} />
                </li>
              );
            })}
            <li>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
                disabled={o.pacing.windows.length >= 6}
                onClick={() => {
                  const last = o.pacing.windows[o.pacing.windows.length - 1];
                  const from = last && Number.isFinite(last.toDay) ? last.toDay + 1 : 0;
                  setP({ windows: [...o.pacing.windows, { fromDay: from, toDay: from + 14, targetPct: 20 }] });
                }}
              >
                <Plus className="h-4 w-4" aria-hidden />
                {t('addWindow')}
              </Button>
            </li>
          </ul>
          <Row>
            <Muted>{t('stepBefore')}</Muted>
            <Num value={o.pacing.stepPoints} max={2} aria={t('stepPointsAria')} onChange={(v) => setP({ stepPoints: v })} />
            <Muted>{t('stepMiddle')}</Muted>
            <Num value={o.pacing.stepPct} max={2} aria={t('stepPctAria')} onChange={(v) => setP({ stepPct: v })} />
            <Muted>{t('stepAfter')}</Muted>
          </Row>
          <Row>
            <Muted>{t('maxDown')}</Muted>
            <Num value={o.pacing.maxDownPct} max={2} aria={t('maxDown')} onChange={(v) => setP({ maxDownPct: v })} />
            <Muted>{t('maxUp')}</Muted>
            <Num value={o.pacing.maxUpPct} max={2} aria={t('maxUp')} onChange={(v) => setP({ maxUpPct: v })} />
            <Muted>%</Muted>
          </Row>
        </div>
      ) : o.mode === 'month' ? (
        <div className="space-y-3">
          <Row>
            <Muted>{t('monthBefore')}</Muted>
            <Num value={o.month.daysBefore} max={2} aria={t('monthDaysAria')} onChange={(v) => setM({ daysBefore: v })} />
            <Muted>{t('monthAfter')}</Muted>
          </Row>
          <ul className="space-y-2">
            {o.month.tiers.map((tier, i) => {
              const setT = (p: Partial<typeof tier>) => setM({ tiers: o.month.tiers.map((y, j) => (j === i ? { ...y, ...p } : y)) });
              return (
                <li key={i} className="flex flex-wrap items-center gap-2 text-sm">
                  <Muted>{t('tierBefore')}</Muted>
                  <Num value={tier.unsoldPct} aria={t('tierShareAria', { n: i + 1 })} onChange={(v) => setT({ unsoldPct: v })} />
                  <Muted>{t('tierMiddle')}</Muted>
                  <Num value={tier.pct} max={2} aria={t('tierPctAria', { n: i + 1 })} onChange={(v) => setT({ pct: v })} />
                  <Muted>%</Muted>
                  <IconButton label={t('removeTier', { n: i + 1 })} onClick={() => setM({ tiers: o.month.tiers.filter((_, j) => j !== i) })} />
                </li>
              );
            })}
            <li>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
                disabled={o.month.tiers.length >= 4}
                onClick={() => setM({ tiers: [...o.month.tiers, { unsoldPct: Number.NaN, pct: Number.NaN }] })}
              >
                <Plus className="h-4 w-4" aria-hidden />
                {t('addTier')}
              </Button>
            </li>
          </ul>
          <p className="text-xs text-muted-foreground">{t('monthHint')}</p>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t('offHint')}</p>
      )}
    </Card>
  );
}

function GapCard({ s, setS }: CardProps) {
  const t = useTranslations('pricing.lowering.gap');
  const g = s.gap;
  const setG = (p: Partial<LoweringSettings['gap']>) => setS((x) => ({ ...x, gap: { ...x.gap, ...p } }));
  return (
    <Card
      title={t('title')}
      hint={t('hint')}
      right={
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={g.enabled} onCheckedChange={(v) => setG({ enabled: v })} aria-label={t('title')} />
          {t(g.enabled ? 'on' : 'off')}
        </label>
      }
    >
      {g.enabled ? (
        <Row>
          <Muted>{t('before')}</Muted>
          <Num value={g.maxNights} max={1} aria={t('nightsAria')} onChange={(v) => setG({ maxNights: v })} />
          <Muted>{t('middle')}</Muted>
          <Num value={g.pct} max={2} aria={t('pctAria')} onChange={(v) => setG({ pct: v })} />
          <Muted>%</Muted>
        </Row>
      ) : null}
    </Card>
  );
}

function LimitsCard({ s, setS }: CardProps) {
  const t = useTranslations('pricing.lowering.limits');
  const l = s.limits;
  const setL = (p: Partial<LoweringSettings['limits']>) => setS((x) => ({ ...x, limits: { ...x.limits, ...p } }));
  return (
    <Card title={t('title')} hint={t('hint')}>
      <div className="space-y-2">
        <Row>
          <Muted>{t('maxDiscount')}</Muted>
          <Num value={l.maxDiscountPct} max={2} aria={t('maxDiscount')} onChange={(v) => setL({ maxDiscountPct: v })} />
          <Muted>%</Muted>
        </Row>
        <Row>
          <Muted>{t('maxRaise')}</Muted>
          <Num value={l.maxRaisePct} max={2} aria={t('maxRaise')} onChange={(v) => setL({ maxRaisePct: v })} />
          <Muted>{t('maxRaiseAfter')}</Muted>
        </Row>
        <Row>
          <Muted>{t('checkIn')}</Muted>
          <Num value={l.checkInHour} max={2} aria={t('checkIn')} onChange={(v) => setL({ checkInHour: v })} />
          <Muted>{t('checkInAfter')}</Muted>
        </Row>
        <Row>
          <Muted>{t('horizon')}</Muted>
          <Num value={l.horizonDays} aria={t('horizon')} onChange={(v) => setL({ horizonDays: v })} />
          <Muted>{t('horizonAfter')}</Muted>
        </Row>
        <label className="flex items-start gap-2 text-sm">
          <Switch checked={l.countAirbnbDeals} onCheckedChange={(v) => setL({ countAirbnbDeals: v })} aria-label={t('airbnbDeals')} />
          <span>
            {t('airbnbDeals')}
            <span className="block text-xs text-muted-foreground">{t('airbnbDealsHint')}</span>
          </span>
        </label>
        <p className="text-xs text-muted-foreground">{t('minPriceNote')}</p>
      </div>
    </Card>
  );
}

/** «Пример»: what a free night at 400 goes through, in words — no server call. */
function ExampleCard({ s }: { s: LoweringSettings }) {
  const t = useTranslations('pricing.lowering.example');
  const fmt = usePriceFormatter();
  if (!loweringFilled(s)) return null;
  const moments = leadTimeline(s);
  const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
  return (
    <Card title={t('title')} hint={t('hint', { price: fmt(EXAMPLE_BASE) })}>
      {moments.length ? (
        <ol className="space-y-1.5 text-sm">
          {moments.map((m, i) => (
            <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 rounded-lg bg-muted/40 px-3 py-1.5 tabular-nums">
              <span>
                {m.kind === 'days'
                  ? t('atDays', { days: m.days, step: m.stepPct })
                  : m.kind === 'hour'
                    ? t('atHour', { hour: hh(m.hour), step: m.stepPct })
                    : m.days === 0
                      ? t('atCheckIn', { hour: hh(m.hour) })
                      : t('smoothAt', { days: m.days })}
              </span>
              <span>
                <span className="text-muted-foreground">{signed(-m.totalPct)}</span> <strong>{fmt(examplePrice(EXAMPLE_BASE, m.totalPct))}</strong>
                {m.capped ? <span className="ml-1 text-xs text-amber-700 dark:text-amber-400">{t('capped')}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-sm text-muted-foreground">{t('noLead')}</p>
      )}
      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
        {s.gap.enabled ? <li>{t('gap', { nights: s.gap.maxNights, pct: s.gap.pct })}</li> : null}
        {s.occupancy.mode === 'pacing' ? (
          <li>{t('pacing', { points: s.occupancy.pacing.stepPoints, pct: s.occupancy.pacing.stepPct, down: s.occupancy.pacing.maxDownPct, up: s.occupancy.pacing.maxUpPct })}</li>
        ) : s.occupancy.mode === 'month' ? (
          <li>{t('month', { days: s.occupancy.month.daysBefore })}</li>
        ) : null}
        <li>{t('limits', { max: s.limits.maxDiscountPct, raise: s.limits.maxRaisePct })}</li>
        <li>{t('booked')}</li>
      </ul>
    </Card>
  );
}

function AtPicker({ at, setAt, today }: { at: LoweringAt | undefined; setAt: (a: LoweringAt | undefined) => void; today: string | null }) {
  const t = useTranslations('pricing.lowering.plan');
  const [day, setDay] = useState(at?.day ?? today ?? '');
  const [hour, setHour] = useState(at?.hour ?? 12);
  useEffect(() => {
    if (!at && today) setDay(today);
  }, [at, today]);
  if (!today) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-muted-foreground">{t('at')}</span>
      <ChoiceChip selected={!at} onClick={() => setAt(undefined)}>
        {t('now')}
      </ChoiceChip>
      <input
        type="date"
        aria-label={t('atDay')}
        className="h-10 rounded-lg border border-border bg-background px-2 text-sm"
        min={today}
        max={addDaysYmd(today, 60)}
        value={day}
        onChange={(e) => {
          setDay(e.target.value);
          if (e.target.value) setAt({ day: e.target.value, hour });
        }}
      />
      <select
        aria-label={t('atHour')}
        className="h-10 rounded-lg border border-border bg-background px-2 text-sm"
        value={hour}
        onChange={(e) => {
          const h = Number(e.target.value);
          setHour(h);
          if (day) setAt({ day, hour: h });
        }}
      >
        {Array.from({ length: 24 }, (_, h) => (
          <option key={h} value={h}>{`${String(h).padStart(2, '0')}:00`}</option>
        ))}
      </select>
    </div>
  );
}

function useDayLabel() {
  const locale = useLocale();
  return (ymd: string) =>
    new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', weekday: 'short', timeZone: 'UTC' }).format(new Date(`${ymd}T00:00:00Z`));
}

function useReasonLabel() {
  const t = useTranslations('pricing.lowering.reason');
  const locale = useLocale();
  const month = (ym: string) => new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(`${ym}-01T00:00:00Z`));
  return (r: LoweringReason): string => {
    switch (r.kind) {
      case 'ladder':
        return t('ladder', {
          pct: signed(-r.pct),
          steps: r.steps.map((s) => (s.kind === 'days' ? t('stepDays', { days: s.days }) : `${String(s.hour).padStart(2, '0')}:00`)).join(', '),
        });
      case 'smooth':
        return t('smooth', { pct: signed(-r.pct) });
      case 'gap':
        return t('gap', { pct: signed(-r.pct) });
      case 'pacing':
        return t('pacing', { sold: r.soldPct, target: r.targetPct, pct: signed(r.pct) });
      case 'month':
        return t('month', { month: month(r.month), unsold: r.unsoldPct, pct: signed(r.pct) });
      case 'cap':
        return t('cap', { pct: signed(r.pct) });
      case 'airbnb_deal':
        return t('airbnbDeal', { pct: r.pct });
      case 'discount':
        return t('discount', { pct: r.pct, channel: r.channel === 'booking' ? 'Booking' : 'Airbnb' });
    }
  };
}

function PlanView({ row, enabled }: { row: LoweringRow; enabled: boolean }) {
  const t = useTranslations('pricing.lowering.plan');
  const fmt = usePriceFormatter();
  const day = useDayLabel();
  const reason = useReasonLabel();
  const [all, setAll] = useState(false);
  const moved = row.nights.filter((n) => n.pctBooking !== 0 || n.pctAirbnb !== 0);
  const nights = all ? row.nights : row.nights.slice(0, NIGHTS_SHOWN);
  const price = (before: number | null, after: number | null, pct: number) =>
    before == null ? (
      <span className="text-muted-foreground">—</span>
    ) : pct === 0 ? (
      <span>{fmt(before)}</span>
    ) : (
      <span>
        <span className="text-muted-foreground line-through">{fmt(before)}</span> <strong>{fmt(after)}</strong>{' '}
        <span className={cn('text-xs', pct < 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-violet-700 dark:text-violet-300')}>{signed(pct)}</span>
      </span>
    );
  return (
    <div className="space-y-4 px-4 py-4 sm:px-5">
      <p className="text-sm">
        {t('summary', {
          at: `${day(row.at.day)}, ${String(row.at.hour).padStart(2, '0')}:00`,
          moved: moved.length,
          total: row.nights.filter((n) => n.status !== 'booked').length,
        })}
        {!enabled ? <span className="ml-1 text-muted-foreground">{t('offNote')}</span> : null}
        {enabled && (row.toSet > 0 || row.toClear.length > 0) ? (
          <span className="ml-1 text-muted-foreground">{t('nextRun', { set: row.toSet, clear: row.toClear.length })}</span>
        ) : null}
      </p>
      <p className="text-xs text-muted-foreground">
        {[
          row.minPrice != null ? t('minPrice', { price: fmt(row.minPrice) }) : t('noMinPrice'),
          row.markup.booking ? t('markup', { channel: 'Booking', pct: signed(row.markup.booking) }) : null,
          row.markup.airbnb ? t('markup', { channel: 'Airbnb', pct: signed(row.markup.airbnb) }) : null,
          row.airbnbDeals?.lastMinutePct ? t('airbnbLastMinute', { pct: row.airbnbDeals.lastMinutePct, days: row.airbnbDeals.lastMinuteDays ?? 0 }) : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>

      {row.occupancy.length > 0 ? <OccupancyList items={row.occupancy} /> : null}

      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm tabular-nums">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1.5 pr-3 font-medium">{t('night')}</th>
              <th className="py-1.5 pr-3 font-medium">Booking</th>
              <th className="py-1.5 pr-3 font-medium">Airbnb</th>
              <th className="py-1.5 font-medium">{t('why')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {nights.map((n: LoweringNight) => (
              <tr key={n.date} className={cn(n.status === 'booked' && 'text-muted-foreground')}>
                <td className="whitespace-nowrap py-1.5 pr-3">{day(n.date)}</td>
                {n.status === 'booked' || n.status === 'no_base' ? (
                  <td colSpan={3} className="py-1.5 text-xs text-muted-foreground">
                    {t(`status.${n.status}`)}
                  </td>
                ) : (
                  <>
                    <td className="whitespace-nowrap py-1.5 pr-3">{price(n.bookingBefore, n.bookingAfter, n.pctBooking)}</td>
                    <td className="whitespace-nowrap py-1.5 pr-3">{price(n.airbnbBefore, n.airbnbAfter, n.pctAirbnb)}</td>
                    <td className="py-1.5 text-xs text-muted-foreground">
                      {n.reasons.length ? n.reasons.map(reason).join(' · ') : t('status.none')}
                      {n.status === 'minimum' ? <span className="ml-1 text-amber-700 dark:text-amber-400">{t('status.minimum')}</span> : null}
                      {n.status === 'typed' ? <span className="ml-1">{t('status.typed')}</span> : null}
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {row.nights.length > NIGHTS_SHOWN ? (
        <button type="button" onClick={() => setAll((a) => !a)} className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
          {t(all ? 'showLess' : 'showAll', { count: row.nights.length })}
          <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', all && 'rotate-180')} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

function OccupancyList({ items }: { items: LoweringOccupancy[] }) {
  const t = useTranslations('pricing.lowering.plan');
  const locale = useLocale();
  const month = (ym: string) => new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(`${ym}-01T00:00:00Z`));
  return (
    <ul className="grid gap-2 sm:grid-cols-2">
      {items.map((o, i) => {
        const sold = o.total ? Math.round((o.booked * 100) / o.total) : 0;
        return (
          <li key={i} className="space-y-1.5 rounded-xl border border-border/70 px-3 py-2 text-sm">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium">{o.kind === 'pacing' ? t('window', { from: o.fromDay, to: o.toDay }) : month(o.month)}</span>
              <span className={cn('text-xs font-semibold', o.pct < 0 ? 'text-emerald-700 dark:text-emerald-400' : o.pct > 0 ? 'text-violet-700 dark:text-violet-300' : 'text-muted-foreground')}>
                {o.kind === 'month' && !o.active ? t('monthLater') : o.pct ? signed(o.pct) : t('noChange')}
              </span>
            </div>
            <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
              <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, sold)}%` }} />
              {o.kind === 'pacing' ? <div className="absolute top-0 h-full w-0.5 bg-foreground/60" style={{ left: `${Math.min(100, o.targetPct)}%` }} /> : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {o.kind === 'pacing'
                ? t('windowSold', { booked: o.booked, total: o.total, sold: o.soldPct, target: o.targetPct })
                : t('monthSold', { booked: o.booked, total: o.total, unsold: o.unsoldPct })}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

function JournalRow({ run }: { run: LoweringRun }) {
  const t = useTranslations('pricing.lowering.journal');
  const locale = useLocale();
  const day = useDayLabel();
  const [open, setOpen] = useState(false);
  const when = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(run.runAt));
  const r = run.result;
  const parts = [
    r.changed ? t(run.dryRun ? 'wouldChange' : 'changed', { count: r.changed }) : null,
    r.cleared ? t(run.dryRun ? 'wouldClear' : 'cleared', { count: r.cleared }) : null,
    !r.changed && !r.cleared ? t('nothing') : null,
    r.sent != null && r.sent > 0 ? t('sent', { count: r.sent }) : null,
    r.failed ? t('failed', { count: r.failed }) : null,
    r.mismatched ? t('mismatched', { count: r.mismatched }) : null,
    r.held ? t('held', { count: r.held }) : null,
  ].filter(Boolean);
  return (
    <li className="space-y-2 px-4 py-3 sm:px-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="text-sm">
          <span className="font-semibold">{run.propertyName}</span> <span className="text-muted-foreground">· {when}</span>
          {run.dryRun ? (
            <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">{t('dry')}</span>
          ) : null}
        </p>
        {run.nights.length > 0 ? (
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
            {t(open ? 'hide' : 'show')}
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')} aria-hidden />
          </button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">{parts.join(' · ')}</p>
      {r.error ? <p className="text-xs text-destructive">{KNOWN_ERRORS.has(r.error) ? t(`error.${r.error}` as 'error.BUSY') : r.error}</p> : null}
      {open ? (
        <ul className="grid gap-1 text-xs sm:grid-cols-2">
          {run.nights.map((n) => (
            <li key={n.date} className="flex justify-between gap-3 rounded-lg bg-muted/40 px-3 py-1.5 tabular-nums">
              <span className="text-muted-foreground">{day(n.date)}</span>
              {'cleared' in n ? (
                <span>{t('backToStandard')}</span>
              ) : (
                <span>
                  Booking {signed(n.pctBooking)} · Airbnb {signed(n.pctAirbnb)}
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
