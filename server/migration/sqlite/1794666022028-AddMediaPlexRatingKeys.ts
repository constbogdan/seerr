import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMediaPlexRatingKeys1794666022028 implements MigrationInterface {
  name = 'AddMediaPlexRatingKeys1794666022028';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // A table rebuild drops downstream-owned indexes, triggers and columns.
    await queryRunner.query(
      'ALTER TABLE "media" ADD COLUMN "plexRatingKeys" text'
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "media" DROP COLUMN "plexRatingKeys"');
  }
}
