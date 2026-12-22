'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/hooks/use-auth';
import {
  pricingApi,
  type AutoPriceSettingsInput,
  type LoweringAt,
  type LoweringSettings,
  type AirbnbDeals,
  type BasePriceRangeInput,
  type PriceDiscountInput,
  type ChannelProfileInput,
  type GuestPriceChannel,
  type ObservationInput,
  type OccupancySettingsInput,
  type PromotionDetail,
  type PromotionInput,
  type RuleInput,
  type SettingsItem,
} from './api';
import { calendarDatesKeys } from '@/modules/calendar/calendar-dates-api';

export const pricingKeys = {
  all: ['pricing'] as const,
  status: ['pricing', 'status'] as const,
  list: (propertyId?: string) => ['pricing', 'promotions', propertyId ?? 'all'] as const,
  detail: (id: string) => ['pricing', 'promotion', id] as const,
  properties: ['pricing', 'properties'] as const,
  priceToday: (propertyId: string) => ['pricing', 'price-today', propertyId] as const,
  calendar: (from: string, to: string) => ['pricing', 'calendar', from, to] as const,
  rules: ['pricing', 'rules'] as const,
  occupancy: ['pricing', 'occupancy'] as const,
  autoPrice: ['pricing', 'auto-price'] as const,
  lowering: ['pricing', 'lowering'] as const,
  basePrice: (propertyId: string, from?: string, to?: string) =>
    (from && to ? ['pricing', 'base-price', propertyId, from, to] : ['pricing', 'base-price', propertyId]) as readonly string[],
  guestPrice: (propertyId: string, from?: string, to?: string) =>
    (from && to ? ['pricing', 'guest-price', propertyId, from, to] : ['pricing', 'guest-price', propertyId]) as readonly string[],
};

const MANAGER_ROLES = new Set(['OWNER', 'MANAGER']);

/** «Цены» is shown only to owners/managers and only when the backend has the feature switched on. */
export function usePricingAccess() {
  const { user } = useAuth();
  const canManage = !!user && MANAGER_ROLES.has(user.role);
  const status = useQuery({
    queryKey: pricingKeys.status,
    queryFn: pricingApi.status,
    enabled: canManage,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return {
    canManage,
    enabled: canManage && status.data?.enabled === true,
    dryRun: status.data?.dryRun ?? true,
    pilot: status.data?.pilot ?? false,
    /** «Автоправила» tab: needs the promotions feature and its own switch on the server. */
    autoRules: canManage && status.data?.enabled === true && status.data?.autoRules === true,
    occupancy: canManage && status.data?.enabled === true && status.data?.occupancy === true,
    /** «Цена для гостя» panel in the calendar of one property. */
    guestPrice: canManage && status.data?.enabled === true && status.data?.guestPrice === true,
    /** «Базовая цена»: rows of channel prices in the calendar of one property. */
    basePrice: canManage && status.data?.enabled === true && status.data?.basePrice === true,
    /** «Автоцены» tab (needs «Базовая цена» on the server as well). */
    autoPrice: canManage && status.data?.enabled === true && status.data?.autoPrice === true,
    /** «Снижение цены» tab (by lead time / occupancy / gaps, hourly). */
    lowering: canManage && status.data?.enabled === true && status.data?.lowering === true,
    /** «Снизить цену» (a cut kept on top of the base price): needs «Базовая цена» too. */
    discounts: canManage && status.data?.enabled === true && status.data?.basePrice === true && status.data?.discounts === true,
    isLoading: canManage && status.isLoading,
  };
}

/** Auto rules; refreshes quickly while Booking is still being updated. */
export function useRules(enabled: boolean) {
  return useQuery({
    queryKey: pricingKeys.rules,
    queryFn: pricingApi.rules.list,
    enabled,
    refetchInterval: (q) => (q.state.data?.some((r) => r.counts.pending > 0) ? 4000 : 60_000),
  });
}

export function usePromotions(enabled: boolean, propertyId?: string) {
  return useQuery({
    queryKey: pricingKeys.list(propertyId),
    queryFn: () => pricingApi.list(propertyId),
    enabled,
    refetchInterval: (q) => (q.state.data?.some((p) => p.counts.pending > 0) ? 4000 : 60_000),
  });
}

/** Detail; polls while Booking is still being updated. */
export function usePromotion(id: string | null) {
  return useQuery({
    queryKey: pricingKeys.detail(id ?? ''),
    queryFn: () => pricingApi.get(id!),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && q.state.data.counts.pending > 0 ? 2500 : false),
  });
}

export function usePricingProperties(enabled: boolean) {
  return useQuery({ queryKey: pricingKeys.properties, queryFn: pricingApi.properties, enabled });
}

/** Booking price today (server caches 10 min) — read-only. */
export function usePriceToday(propertyId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: pricingKeys.priceToday(propertyId ?? ''),
    queryFn: () => pricingApi.priceToday(propertyId!),
    enabled: enabled && !!propertyId,
    staleTime: 10 * 60_000,
    retry: false,
  });
}

export function useCalendarPromotions(from: string, to: string, enabled: boolean) {
  return useQuery({
    queryKey: pricingKeys.calendar(from, to),
    queryFn: () => pricingApi.calendar(from, to),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function usePricingMutations() {
  const qc = useQueryClient();
  const refresh = (detail?: PromotionDetail) => {
    if (detail) qc.setQueryData(pricingKeys.detail(detail.id), detail);
    // Not awaited: the sheet moves to «progress» as soon as the server answers. Booking prices
    // (each one is a Zodomus call on the server) and the form preview don't change — keep them.
    void qc.invalidateQueries({
      queryKey: pricingKeys.all,
      predicate: (q) => q.queryKey[1] !== 'price-today' && q.queryKey[1] !== 'preview',
    });
  };
  const create = useMutation({ mutationFn: (input: PromotionInput) => pricingApi.create(input), onSuccess: refresh });
  const update = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<PromotionInput> }) => pricingApi.update(id, input),
    onSuccess: refresh,
  });
  const setActive = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => pricingApi.setActive(id, on),
    onSuccess: refresh,
  });
  const targetAction = useMutation({
    mutationFn: ({ id, propertyId, action }: { id: string; propertyId: string; action: 'activate' | 'deactivate' | 'retry' }) =>
      pricingApi.targetAction(id, propertyId, action),
    onSuccess: refresh,
  });
  const saveSettings = useMutation({
    mutationFn: (items: SettingsItem[]) => pricingApi.updateSettings(items),
    onSuccess: (rows) => {
      qc.setQueryData(pricingKeys.properties, rows);
    },
  });
  const accessCheck = useMutation({ mutationFn: (ids?: string[]) => pricingApi.accessCheck(ids) });
  return { create, update, setActive, targetAction, saveSettings, accessCheck };
}

/** «Заполненность»: thresholds + a suggestion per property. Counted on the server from bookings. */
export function useOccupancy(enabled: boolean) {
  return useQuery({
    queryKey: pricingKeys.occupancy,
    queryFn: pricingApi.occupancy.get,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function useOccupancyMutations() {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (input: OccupancySettingsInput) => pricingApi.occupancy.saveSettings(input),
    onSuccess: (overview) => qc.setQueryData(pricingKeys.occupancy, overview),
  });
  return { save };
}

export function useAutoPrice(enabled: boolean) {
  return useQuery({
    queryKey: pricingKeys.autoPrice,
    queryFn: pricingApi.autoPrice.get,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function useAutoPriceMutations() {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (input: AutoPriceSettingsInput) => pricingApi.autoPrice.saveSettings(input),
    onSuccess: (overview) => qc.setQueryData(pricingKeys.autoPrice, overview),
  });
  return { save };
}

/** «Снижение цены»: settings, the plan of every pilot property (now, or at a local day + hour), the journal. */
export function useLowering(enabled: boolean, at?: LoweringAt) {
  return useQuery({
    queryKey: [...pricingKeys.lowering, at?.day ?? 'now', at?.hour ?? -1],
    queryFn: () => pricingApi.lowering.get(at),
    enabled,
    // Another day / hour keeps the page (and the draft) while the new plan loads.
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
}

/** The plan with settings not saved yet; `key` changes only when the draft does (debounced by the caller). */
export function useLoweringPreview(enabled: boolean, settings: LoweringSettings | null, key: string, at?: LoweringAt) {
  return useQuery({
    queryKey: [...pricingKeys.lowering, 'preview', key, at?.day ?? 'now', at?.hour ?? -1],
    queryFn: () => pricingApi.lowering.preview(settings!, at),
    enabled: enabled && !!settings,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
}

export function useLoweringMutations() {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (input: { enabled: boolean; settings: LoweringSettings }) => pricingApi.lowering.save(input),
    onSuccess: (overview) => {
      qc.setQueryData([...pricingKeys.lowering, 'now', -1], overview);
      void qc.invalidateQueries({ queryKey: pricingKeys.lowering });
    },
  });
  return { save };
}

/** «Цена для гостя»: channel profiles, typed Airbnb prices and calibrations for [from, to]. Database only. */
export function useGuestPrice(propertyId: string, from: string, to: string, enabled: boolean) {
  return useQuery({
    queryKey: pricingKeys.guestPrice(propertyId, from, to),
    queryFn: () => pricingApi.guestPrice.get(propertyId, from, to),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/** Discounts read from Airbnb; the server answers from its database. */
export function useAirbnbDiscounts(propertyId: string) {
  return useQuery({
    queryKey: ['pricing', 'airbnb-discounts', propertyId],
    queryFn: () => pricingApi.airbnbDiscounts.get(propertyId),
    staleTime: 60_000,
    retry: false,
  });
}

export function useReadAirbnbDiscounts(propertyId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => pricingApi.airbnbDiscounts.read(propertyId),
    onSuccess: (view) => {
      qc.setQueryData(['pricing', 'airbnb-discounts', propertyId], view);
      void qc.invalidateQueries({ queryKey: pricingKeys.guestPrice(propertyId) });
    },
  });
}

export function useGuestPriceMutations(propertyId: string) {
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: pricingKeys.guestPrice(propertyId) });
  const saveProfile = useMutation({
    mutationFn: ({ channel, input }: { channel: GuestPriceChannel; input: ChannelProfileInput }) =>
      pricingApi.guestPrice.saveProfile(propertyId, channel, input),
    onSuccess: refresh,
  });
  const setNightPrices = useMutation({
    mutationFn: (input: { from: string; to: string; price: number | null; channel?: GuestPriceChannel }) =>
      pricingApi.guestPrice.setNightPrices(propertyId, { ...input, channel: input.channel ?? 'airbnb' }),
    onSuccess: refresh,
  });
  const addObservation = useMutation({
    mutationFn: (input: ObservationInput) => pricingApi.guestPrice.addObservation(propertyId, input),
    onSuccess: refresh,
  });
  const saveAirbnbDeals = useMutation({
    mutationFn: (input: AirbnbDeals) => pricingApi.guestPrice.saveAirbnbDeals(propertyId, input),
    onSuccess: refresh,
  });
  return { saveProfile, setNightPrices, addObservation, saveAirbnbDeals };
}

/** «Базовая цена» for [from, to] + channel markups. Database only. */
export function useBasePrices(propertyId: string, from: string, to: string, enabled: boolean) {
  return useQuery({
    queryKey: pricingKeys.basePrice(propertyId, from, to),
    queryFn: () => pricingApi.basePrice.get(propertyId, from, to),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function useBasePriceMutations(propertyId: string) {
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: pricingKeys.basePrice(propertyId) });
  const setRange = useMutation({
    mutationFn: (input: BasePriceRangeInput) => pricingApi.basePrice.setRange(propertyId, input),
    onSuccess: refresh,
  });
  const fillFromBooking = useMutation({
    mutationFn: (input: { from: string; to: string }) => pricingApi.basePrice.fillFromBooking(propertyId, input),
    onSuccess: refresh,
  });
  const saveChannel = useMutation({
    mutationFn: ({ channel, input }: { channel: GuestPriceChannel; input: Parameters<typeof pricingApi.basePrice.saveChannel>[2] }) =>
      pricingApi.basePrice.saveChannel(propertyId, channel, input),
    onSuccess: refresh,
  });
  const previewBooking = useMutation({
    mutationFn: (input: { from: string; to: string }) => pricingApi.basePrice.previewBooking(propertyId, input),
  });
  const sendBooking = useMutation({
    mutationFn: (input: { from: string; to: string; fingerprint: string }) => pricingApi.basePrice.sendBooking(propertyId, input),
    onSuccess: (job) => qc.setQueryData(calendarDatesKeys.job(job.propertyId), job),
  });
  const createDiscount = useMutation({
    mutationFn: (input: PriceDiscountInput) => pricingApi.basePrice.createDiscount(propertyId, input),
    onSuccess: refresh,
  });
  const deleteDiscount = useMutation({
    mutationFn: (id: string) => pricingApi.basePrice.deleteDiscount(propertyId, id),
    onSuccess: refresh,
  });
  return { setRange, fillFromBooking, saveChannel, previewBooking, sendBooking, createDiscount, deleteDiscount };
}

export function useRulesMutations() {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({
      queryKey: pricingKeys.all,
      predicate: (q) => q.queryKey[1] !== 'price-today' && q.queryKey[1] !== 'preview',
    });
  };
  const create = useMutation({ mutationFn: (input: RuleInput) => pricingApi.rules.create(input), onSuccess: refresh });
  const setActive = useMutation({
    mutationFn: ({ groupId, on }: { groupId: string; on: boolean }) => pricingApi.rules.setActive(groupId, on),
    onSuccess: refresh,
  });
  const setPropertyActive = useMutation({
    mutationFn: ({ groupId, propertyId, on }: { groupId: string; propertyId: string; on: boolean }) =>
      pricingApi.rules.setPropertyActive(groupId, propertyId, on),
    onSuccess: refresh,
  });
  const resend = useMutation({ mutationFn: (groupId: string) => pricingApi.rules.resend(groupId), onSuccess: refresh });
  return { create, setActive, setPropertyActive, resend };
}
