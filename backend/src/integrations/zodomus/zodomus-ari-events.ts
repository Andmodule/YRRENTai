/** Emitted after RentAI successfully wrote prices / availability / restrictions / promotions to a channel. */
export const ZODOMUS_ARI_WRITTEN = 'zodomus.ari.written';

export type ZodomusAriWrittenEvent = {
  channelId: number;
  /** Channel-side property id (the one sent to Zodomus). */
  externalPropertyId: string;
  /** Last night touched (YYYY-MM-DD), when the write has dates. */
  lastNight?: string | null;
};
