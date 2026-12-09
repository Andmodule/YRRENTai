'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ResponsiveModal, ResponsiveModalContent } from '@/components/ui/responsive-modal';
import { getApiErrorMessage } from '@/lib/api/error-message';
import { pricingApi, type GuestPriceChannel, type PriceDiscountCreated } from '@/modules/pricing/api';
import { pricingKeys } from '@/modules/pricing/hooks';
import { ChoiceChip, useStayRangeFormatter } from '@/modules/pricing/components/shared';
import { calendarDatesKeys } from '../calendar-dates-api';

const CHANNELS: GuestPriceChannel[] = ['booking', 'airbnb'];
const CHANNEL_NAME: Record<GuestPriceChannel, string> = { booking: 'Booking', airbnb: 'Airbnb' };

type Row = {
  id: string;
  title: string;
  saved?: PriceDiscountCreated;
  error?: string;
  /** Booking checked after the save: what «Отправить» would change. */
  preview?: { fingerprint: string; nights: number };
  previewError?: string;
  sent?: boolean;
  sendError?: string;
};

type Step = 'form' | 'saving' | 'checking' | 'result' | 'sending';

/**
 * «Снизить цену» from the grid, for every picked property at once: the same «Снизить цену» as in a property's
 * month (a discount kept on top of the base price, no Booking promotion), one save per property. Airbnb follows
 * by itself; Booking is checked right after and goes only with «Отправить в Booking» — one send per property.
 * Removing it stays in the month («Убрать»).
 */
export function LowerPriceSheet({
  open,
  onOpenChange,
  properties,
  from,
  to,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Picked properties connected to Booking. */
  properties: readonly { id: string; title: string }[];
  /** First and last night, inclusive (yyyy-MM-dd). */
  from: string;
  to: string;
}) {
  const t = useTranslations('pricing.calendar.lower');
  const fmtRange = useStayRangeFormatter();
  const qc = useQueryClient();
  const [pct, setPct] = useState('');
  const [channels, setChannels] = useState<Set<GuestPriceChannel>>(() => new Set(CHANNELS));
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('form');
  const [rows, setRows] = useState<Row[]>([]);

  // A new opening starts from the form (the previous result is gone).
  useEffect(() => {
    if (!open) return;
    setStep('form');
    setRows([]);
    setError(null);
  }, [open]);

  const busy = step === 'saving' || step === 'checking' || step === 'sending';
  const patch = (id: string, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const msg = (e: unknown) => getApiErrorMessage(e) ?? String(e);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const n = Number(pct.trim().replace(',', '.'));
    if (!Number.isInteger(n) || n < 1 || n > 90) {
      setError(t('pctError'));
      return;
    }
    if (channels.size === 0) {
      setError(t('channelsError'));
      return;
    }
    setError(null);
    const list = properties.map((p) => ({ id: p.id, title: p.title }) as Row);
    setRows(list);
    setStep('saving');
    const input = { from, to, pct: n, channels: CHANNELS.filter((c) => channels.has(c)), name: name.trim() || null };
    const saved: string[] = [];
    // One property after another: each save may read Booking (nights without a base price).
    for (const p of list) {
      try {
        const created = await pricingApi.basePrice.createDiscount(p.id, input);
        patch(p.id, { saved: created });
        saved.push(p.id);
      } catch (err) {
        patch(p.id, { error: msg(err) });
      }
      void qc.invalidateQueries({ queryKey: pricingKeys.basePrice(p.id) });
    }
    if (channels.has('booking') && saved.length > 0) {
      setStep('checking');
      for (const id of saved) {
        try {
          const pv = await pricingApi.basePrice.previewBooking(id, { from, to });
          // As in the month: only price changes go, and a range too big for one send is not offered.
          if (pv.tooMany) patch(id, { previewError: t('rowTooMany') });
          else patch(id, { preview: { fingerprint: pv.fingerprint, nights: pv.changes.price } });
        } catch (err) {
          patch(id, { previewError: msg(err) });
        }
      }
    }
    void qc.invalidateQueries({ queryKey: ['calendar'] });
    setStep('result');
  };

  const toSend = rows.filter((r) => r.preview && r.preview.nights > 0 && !r.sent);
  const send = async () => {
    setStep('sending');
    for (const r of toSend) {
      try {
        const job = await pricingApi.basePrice.sendBooking(r.id, { from, to, fingerprint: r.preview!.fingerprint });
        qc.setQueryData(calendarDatesKeys.job(job.propertyId), job);
        patch(r.id, { sent: true, sendError: undefined });
      } catch (err) {
        patch(r.id, { sendError: msg(err) });
      }
    }
    void qc.invalidateQueries({ queryKey: ['calendar'] });
    setStep('result');
  };

  const footer =
    step === 'form' || step === 'saving' || step === 'checking' ? (
      <Button type="submit" form="lower-price-form" className="w-full" disabled={busy || properties.length === 0}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
        {step === 'saving' ? t('applying') : step === 'checking' ? t('checking') : t('apply')}
      </Button>
    ) : (
      <div className="flex w-full gap-2">
        {toSend.length > 0 || step === 'sending' ? (
          <Button type="button" className="flex-1" disabled={busy} onClick={() => void send()}>
            {step === 'sending' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            {step === 'sending' ? t('sending') : t('send', { count: toSend.length })}
          </Button>
        ) : null}
        <Button type="button" variant="outline" className="flex-1" disabled={busy} onClick={() => onOpenChange(false)}>
          {toSend.length > 0 ? t('close') : t('done')}
        </Button>
      </div>
    );

  return (
    <ResponsiveModal open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <ResponsiveModalContent
        title={t('title')}
        description={t('description', { range: fmtRange(from, to), count: properties.length })}
        footer={footer}
        className="sm:max-w-lg"
      >
        <form id="lower-price-form" onSubmit={(e) => void submit(e)} className="space-y-4 pb-2" noValidate>
          <div className="grid grid-cols-[7rem_1fr] gap-3">
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">{t('pct')}</span>
              <Input
                inputMode="numeric"
                value={pct}
                autoFocus
                disabled={step !== 'form'}
                onChange={(e) => {
                  setPct(e.target.value);
                  setError(null);
                }}
                placeholder="5"
                aria-invalid={error === t('pctError')}
              />
            </label>
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">{t('name')}</span>
              <Input value={name} maxLength={80} disabled={step !== 'form'} onChange={(e) => setName(e.target.value)} />
            </label>
          </div>
          <div className="space-y-1.5">
            <p className="text-sm text-muted-foreground">{t('channels')}</p>
            <div className="flex gap-1.5">
              {CHANNELS.map((c) => (
                <ChoiceChip
                  key={c}
                  type="button"
                  selected={channels.has(c)}
                  disabled={step !== 'form'}
                  onClick={() => {
                    const next = new Set(channels);
                    if (next.has(c)) next.delete(c);
                    else next.add(c);
                    setChannels(next);
                    setError(null);
                  }}
                >
                  {CHANNEL_NAME[c]}
                </ChoiceChip>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{t('airbnbNote')}</p>
          </div>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </form>

        {rows.length > 0 ? (
          <ul className="mt-2 space-y-2" aria-live="polite">
            {rows.map((r) => (
              <li key={r.id} className="rounded-lg border border-border px-3 py-2 text-sm">
                <p className="font-medium">{r.title}</p>
                {r.error ? (
                  <Line bad>{t('rowError', { error: r.error })}</Line>
                ) : r.saved ? (
                  <>
                    <Line>{t('rowSaved')}</Line>
                    {r.saved.noPrice.length > 0 ? <Line warn>{t('rowNoPrice', { count: r.saved.noPrice.length })}</Line> : null}
                    {r.saved.atMin.length > 0 ? <Line warn>{t('rowAtMin', { count: r.saved.atMin.length })}</Line> : null}
                    {r.previewError ? <Line bad>{t('rowBookingError', { error: r.previewError })}</Line> : null}
                    {r.preview && !r.sent ? (
                      <Line>{r.preview.nights > 0 ? t('rowBooking', { count: r.preview.nights }) : t('rowBookingSame')}</Line>
                    ) : null}
                    {r.sent ? <Line>{t('rowSent')}</Line> : null}
                    {r.sendError ? <Line bad>{t('rowSendError', { error: r.sendError })}</Line> : null}
                  </>
                ) : (
                  <Loader2 className="mt-1 h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden />
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

function Line({ children, bad = false, warn = false }: { children: ReactNode; bad?: boolean; warn?: boolean }) {
  return (
    <p
      className={
        bad
          ? 'flex gap-1.5 text-xs text-destructive'
          : warn
            ? 'flex gap-1.5 text-xs text-amber-700 dark:text-amber-400'
            : 'flex gap-1.5 text-xs text-muted-foreground'
      }
    >
      {bad || warn ? <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden /> : <Check className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />}
      <span>{children}</span>
    </p>
  );
}
