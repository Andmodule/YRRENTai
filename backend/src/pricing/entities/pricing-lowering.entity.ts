import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { LoweringNight, LoweringSettings } from '../lowering.util';

/**
 * «Цены → Снижение цены»: the tenant's settings. One row per tenant owner; no row = the defaults
 * (lowering.util.ts), switched off. Read only while ZODOMUS_PROMOTIONS_LOWERING_ENABLED=true.
 */
@Entity('pricing_lowering_settings')
export class PricingLoweringSettingsEntity {
  @PrimaryColumn('uuid')
  ownerId!: string;

  @Column({ type: 'boolean', default: false })
  enabled!: boolean;

  @Column({ type: 'jsonb' })
  settings!: LoweringSettings;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}

/**
 * The percent the lowering put on a night of each channel (only when it really sends). The channel price is then
 * made from base × (100 + pct) / 100 with the channel markup; no row = the base as it is.
 */
@Entity('property_lowering_prices')
export class PropertyLoweringPriceEntity {
  @PrimaryColumn('uuid')
  propertyId!: string;

  /** yyyy-MM-dd, the night. */
  @PrimaryColumn({ type: 'date' })
  date!: string;

  /** Signed percent for Booking, e.g. −15 or +5. */
  @Column({ type: 'smallint' })
  pctBooking!: number;

  /** Signed percent for Airbnb (Airbnb's own deals kept within the largest discount). */
  @Column({ type: 'smallint' })
  pctAirbnb!: number;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}

export type LoweringRunResult = {
  /** Nights the run wanted to set (new or other percents). */
  changed: number;
  /** Nights whose percent was taken off (back to the standard price). */
  cleared: number;
  /** Booking requests sent; null in «Только показывать». */
  sent: number | null;
  /** Nights Booking did not take: not stored, the next hour tries them again. */
  failed: number;
  mismatched: number;
  /** Nights whose Booking part was not taken yet (refused, not sent, waiting, paused): their Airbnb part went. */
  held?: number;
  /** Why nothing could be done (busy, Booking error, not in the pilot …). */
  error?: string;
};

/** Journal of the lowering: one row per property and run that changed something (or, dry, would have). */
@Entity('pricing_lowering_runs')
@Index(['propertyId', 'runAt'])
export class PricingLoweringRunEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  propertyId!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  runAt!: Date;

  @Column({ type: 'boolean' })
  dryRun!: boolean;

  /** Same key = same plan: «Только показывать» writes a row only when what it would do changes. */
  @Column({ type: 'varchar', length: 64 })
  planKey!: string;

  /** The changed nights as planned, plus the cleared ones ({ date, cleared: true }). */
  @Column({ type: 'jsonb' })
  nights!: Array<LoweringNight | { date: string; cleared: true }>;

  @Column({ type: 'jsonb' })
  result!: LoweringRunResult;
}
