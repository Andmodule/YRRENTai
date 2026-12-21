import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Discounts read from Airbnb (property_airbnb_discount_reads).
 * Additive only — one new table. Run it BEFORE setting ZODOMUS_AIRBNB_READ_DISCOUNTS_ENABLED=true.
 */
export class AirbnbDiscountReads1779300000000 implements MigrationInterface {
  name = 'AirbnbDiscountReads1779300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "property_airbnb_discount_reads" (
        "propertyId" uuid NOT NULL,
        "triedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "readAt" TIMESTAMP WITH TIME ZONE,
        "weeklyPct" smallint,
        "monthlyPct" smallint,
        "lastMinutePct" smallint,
        "lastMinuteDays" smallint,
        "earlyBirdPct" smallint,
        "earlyBirdMonths" smallint,
        "other" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "appliedAt" TIMESTAMP WITH TIME ZONE,
        "error" varchar(300),
        CONSTRAINT "PK_property_airbnb_discount_reads" PRIMARY KEY ("propertyId"),
        CONSTRAINT "FK_property_airbnb_discount_reads_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "property_airbnb_discount_reads"`);
  }
}
