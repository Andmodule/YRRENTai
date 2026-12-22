import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Airbnb «Продолжительность поездки» (from N nights, other than 7 / 28): two new columns.
 * Additive only. Run it BEFORE the code that has these columns is deployed: TypeORM selects every column it knows.
 */
export class AirbnbStayDiscounts1779400000000 implements MigrationInterface {
  name = 'AirbnbStayDiscounts1779400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "property_channel_profiles" ADD COLUMN IF NOT EXISTS "stayDiscounts" jsonb`);
    await queryRunner.query(
      `ALTER TABLE "property_airbnb_discount_reads" ADD COLUMN IF NOT EXISTS "stayDiscounts" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "property_airbnb_discount_reads" DROP COLUMN IF EXISTS "stayDiscounts"`);
    await queryRunner.query(`ALTER TABLE "property_channel_profiles" DROP COLUMN IF EXISTS "stayDiscounts"`);
  }
}
