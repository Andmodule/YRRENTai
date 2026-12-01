import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stored Booking snapshot for the calendar (ota_ari_days, ota_ari_sync_state). Additive only — two new tables.
 * Run it BEFORE setting ZODOMUS_ARI_SNAPSHOT_ENABLED=true.
 */
export class OtaAriSnapshot1779200000000 implements MigrationInterface {
  name = 'OtaAriSnapshot1779200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ota_ari_days" (
        "propertyId" uuid NOT NULL,
        "date" date NOT NULL,
        "blocked" boolean NOT NULL DEFAULT false,
        "price" numeric(12,2),
        "priceFrom" numeric(12,2),
        "priceFromOpen" numeric(12,2),
        "rateId" varchar(64),
        "rateName" varchar(200),
        "restrictions" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "currency" varchar(3),
        "fetchedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_ota_ari_days" PRIMARY KEY ("propertyId", "date"),
        CONSTRAINT "FK_ota_ari_days_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ota_ari_sync_state" (
        "propertyId" uuid NOT NULL,
        "nearFetchedAt" TIMESTAMP WITH TIME ZONE,
        "farFetchedAt" TIMESTAMP WITH TIME ZONE,
        "dirtyAt" TIMESTAMP WITH TIME ZONE,
        "lastAttemptAt" TIMESTAMP WITH TIME ZONE,
        "lastError" text,
        "failCount" integer NOT NULL DEFAULT 0,
        CONSTRAINT "PK_ota_ari_sync_state" PRIMARY KEY ("propertyId"),
        CONSTRAINT "FK_ota_ari_sync_state_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "ota_ari_sync_state"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "ota_ari_days"`);
  }
}
