import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { PropertyEntity } from '../../../property/entities/property.entity';

/** Per property: when the Booking snapshot was last read, whether it must be read again soon, last failure. */
@Entity('ota_ari_sync_state')
export class OtaAriSyncStateEntity {
  @PrimaryColumn('uuid')
  propertyId!: string;

  @ManyToOne(() => PropertyEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'propertyId', foreignKeyConstraintName: 'FK_ota_ari_sync_state_property' })
  property?: PropertyEntity;

  /** Last full read of the near range (yesterday … today + NEAR_DAYS). */
  @Column({ type: 'timestamptz', nullable: true })
  nearFetchedAt!: Date | null;

  /** Last full read of the far range (today + NEAR_DAYS … today + FAR_DAYS). */
  @Column({ type: 'timestamptz', nullable: true })
  farFetchedAt!: Date | null;

  /** RentAI wrote to Booking for this property: read the near range again after a short pause. */
  @Column({ type: 'timestamptz', nullable: true })
  dirtyAt!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastAttemptAt!: Date | null;

  @Column({ type: 'text', nullable: true })
  lastError!: string | null;

  /** Failed reads in a row (backoff). */
  @Column({ type: 'int', default: 0 })
  failCount!: number;
}
