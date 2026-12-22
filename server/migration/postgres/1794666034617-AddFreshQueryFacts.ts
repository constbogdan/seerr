import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFreshQueryFacts1794666034617 implements MigrationInterface {
  name = 'AddFreshQueryFacts1794666034617';

  public async up(runner: QueryRunner): Promise<void> {
    for (const [name, type] of [
      ['genreIds', 'text'],
      ['originalLanguage', 'varchar(16)'],
      ['voteAverage', 'double precision'],
      ['voteCount', 'bigint'],
      ['metadataUpdatedAt', 'timestamp with time zone'],
      ['metadataPartialObservedAt', 'timestamp with time zone'],
      ['matchesContentFilters', 'boolean'],
      ['contentFilterFingerprint', 'varchar(64)'],
      ['metadataRetryAt', 'timestamp with time zone'],
      ['metadataAttempts', 'integer'],
      ['metadataUnavailableAt', 'timestamp with time zone'],
    ])
      await runner.query(
        `ALTER TABLE "fresh_discovery" ADD COLUMN "${name}" ${type}`
      );
    await runner.query(
      'CREATE INDEX "IDX_fresh_work_active_due" ON "fresh_work" ("sourceKey", "outcome", "firstObservedAt", "id")'
    );
  }

  public async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP INDEX "IDX_fresh_work_active_due"');
    for (const name of [
      'metadataUnavailableAt',
      'metadataAttempts',
      'metadataRetryAt',
      'contentFilterFingerprint',
      'matchesContentFilters',
      'metadataPartialObservedAt',
      'metadataUpdatedAt',
      'voteCount',
      'voteAverage',
      'originalLanguage',
      'genreIds',
    ])
      await runner.query(`ALTER TABLE "fresh_discovery" DROP COLUMN "${name}"`);
  }
}
