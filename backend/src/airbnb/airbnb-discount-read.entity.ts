import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { PropertyEntity } from '../property/entities/property.entity';
import type { AirbnbStayDiscount } from './airbnb-discounts.util';

/**
 * What Airbnb itself has as the listing's discounts, last time RentAI read them (GET /airbnb-pricing-settings).
 * Migration 1779300000000; read only while ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED=true. A failed read keeps the
 * values of the last good one and sets `error`.
 */
@Entity('property_airbnb_discount_reads')
export class PropertyAirbnbDiscountReadEntity {
  @PrimaryColumn('uuid')
  propertyId!: string;

  @ManyToOne(() => PropertyEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'propertyId', foreignKeyConstraintName: 'FK_property_airbnb_discount_reads_property' })
  property?: PropertyEntity;

  @Column({ type: 'timestamptz' })
  triedAt!: Date;

  /** Last good read; null = never. */
  @Column({ type: 'timestamptz', nullable: true })
  readAt!: Date | null;

  @Column({ type: 'smallint', nullable: true })
  weeklyPct!: number | null;

  @Column({ type: 'smallint', nullable: true })
  monthlyPct!: number | null;

  @Column({ type: 'smallint', nullable: true })
  lastMinutePct!: number | null;

  @Column({ type: 'smallint', nullable: true })
  lastMinuteDays!: number | null;

  @Column({ type: 'smallint', nullable: true })
  earlyBirdPct!: number | null;

  @Column({ type: 'smallint', nullable: true })
  earlyBirdMonths!: number | null;

  /** «Продолжительность поездки» other than 7 / 28 nights (migration 1779400000000). */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  stayDiscounts!: AirbnbStayDiscount[];

  /** Rules RentAI does not know: shown, and nothing is filled in while there are any. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  other!: string[];

  /** Last time values were put into «Настройки площадок» (= `readAt` when it was these ones); null = never. */
  @Column({ type: 'timestamptz', nullable: true })
  appliedAt!: Date | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  error!: string | null;
}
