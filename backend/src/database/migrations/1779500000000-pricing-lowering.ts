import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * «Цены → Снижение цены»: the settings, the per-night percents it put on (Booking and Airbnb), its journal.
 * Additive only — three new tables, nothing existing is touched. `down` drops them.
 * Run it BEFORE setting ZODOMUS_PROMOTIONS_LOWERING_ENABLED=true.
 */
export class PricingLowering1779500000000 implements MigrationInterface {
  name = 'PricingLowering1779500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pricing_lowering_settings" (
        "ownerId" uuid NOT NULL,
        "enabled" boolean NOT NULL DEFAULT false,
        "settings" jsonb NOT NULL,
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_pricing_lowering_settings" PRIMARY KEY ("ownerId")
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "property_lowering_prices" (
        "propertyId" uuid NOT NULL,
        "date" date NOT NULL,
        "pctBooking" smallint NOT NULL,
        "pctAirbnb" smallint NOT NULL,
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_property_lowering_prices" PRIMARY KEY ("propertyId", "date"),
        CONSTRAINT "FK_property_lowering_prices_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pricing_lowering_runs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "propertyId" uuid NOT NULL,
        "runAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "dryRun" boolean NOT NULL,
        "planKey" varchar(64) NOT NULL,
        "nights" jsonb NOT NULL,
        "result" jsonb NOT NULL,
        CONSTRAINT "PK_pricing_lowering_runs" PRIMARY KEY ("id"),
        CONSTRAINT "FK_pricing_lowering_runs_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_pricing_lowering_runs_property_runAt" ON "pricing_lowering_runs" ("propertyId", "runAt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "pricing_lowering_runs"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "property_lowering_prices"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "pricing_lowering_settings"`);
  }
}
