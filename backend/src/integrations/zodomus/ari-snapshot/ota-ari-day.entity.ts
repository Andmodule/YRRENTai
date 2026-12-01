import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { PropertyEntity } from '../../../property/entities/property.entity';
import type { OtaCalendarRestrictionHint } from '../zodomus-inventory.util';

/** pg returns numeric as a string. */
const numericOrNull = {
  to: (v: number | null | undefined) => (v == null ? null : v),
  from: (v: string | null) => (v == null ? null : Number(v)),
};

/**
 * What Booking (through Zodomus GET /availability) had for one night of one property, as last read by the
 * background snapshot (ZODOMUS_ARI_SNAPSHOT_ENABLED). The calendar reads this table instead of asking Zodomus
 * while the person waits. A row exists for every night that was read, even when Booking had nothing for it.
 */
@Entity('ota_ari_days')
export class OtaAriDayEntity {
  @PrimaryColumn('uuid')
  propertyId!: string;

  @ManyToOne(() => PropertyEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'propertyId', foreignKeyConstraintName: 'FK_ota_ari_days_property' })
  property?: PropertyEntity;

  /** Night, YYYY-MM-DD. */
  @PrimaryColumn({ type: 'date' })
  date!: string;

  /** No room for sale / sold out on Booking that night. */
  @Column({ type: 'boolean', default: false })
  blocked!: boolean;

  /** Main rate price (calendar «B»). */
  @Column({ type: 'numeric', precision: 12, scale: 2, nullable: true, transformer: numericOrNull })
  price!: number | null;

  /** Cheapest rate. */
  @Column({ type: 'numeric', precision: 12, scale: 2, nullable: true, transformer: numericOrNull })
  priceFrom!: number | null;

  /** Cheapest rate that is open for sale. */
  @Column({ type: 'numeric', precision: 12, scale: 2, nullable: true, transformer: numericOrNull })
  priceFromOpen!: number | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  rateId!: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  rateName!: string | null;

  /** Restriction hints of the night (closed, min stay, closed on arrival / departure). */
  @Column({ type: 'jsonb', default: () => `'[]'::jsonb` })
  restrictions!: OtaCalendarRestrictionHint[];

  @Column({ type: 'varchar', length: 3, nullable: true })
  currency!: string | null;

  /** When this night was read from Zodomus. */
  @Column({ type: 'timestamptz' })
  fetchedAt!: Date;
}
