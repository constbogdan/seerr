import { AddFreshQueryFacts1794666034617 as PostgresQueryFactsMigration } from '@server/migration/postgres/1794666034617-AddFreshQueryFacts';
import { AddFreshV21790000000048 } from '@server/migration/sqlite/1790000000048-AddFreshV2';
import { AddFreshCategories1790000000051 } from '@server/migration/sqlite/1790000000051-AddFreshCategories';
import { AddFreshQueryFacts1794666034617 } from '@server/migration/sqlite/1794666034617-AddFreshQueryFacts';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DataSource, type QueryRunner } from 'typeorm';

it('preserves existing SQLite discoveries, associations, indexes and triggers through upgrade and rollback', async () => {
  const database = new DataSource({ type: 'sqlite', database: ':memory:' });
  await database.initialize();
  const runner = database.createQueryRunner();
  try {
    await runner.query('PRAGMA foreign_keys = ON');
    await runner.query(
      'CREATE TABLE fresh_discovery (id integer primary key, title text not null, discoveredAt text not null)'
    );
    await runner.query(
      'CREATE TABLE fresh_work (id integer primary key, sourceKey text, outcome text, firstObservedAt text)'
    );
    await runner.query(
      'CREATE TABLE linked (id integer primary key, discoveryId integer references fresh_discovery(id))'
    );
    await runner.query('CREATE TABLE audit (value text)');
    await runner.query(
      'CREATE INDEX fresh_title_idx ON fresh_discovery(title)'
    );
    await runner.query(
      'CREATE TRIGGER fresh_title_trigger AFTER UPDATE OF title ON fresh_discovery BEGIN INSERT INTO audit VALUES (NEW.title); END'
    );
    await runner.query(
      "INSERT INTO fresh_discovery VALUES (1, 'Example', '2026-01-01')"
    );
    await runner.query('INSERT INTO linked VALUES (2, 1)');
    const migration = new AddFreshQueryFacts1794666034617();
    await migration.up(runner);
    assert.deepEqual(
      await runner.query(
        'SELECT id, title, discoveredAt, genreIds FROM fresh_discovery'
      ),
      [{ id: 1, title: 'Example', discoveredAt: '2026-01-01', genreIds: null }]
    );
    await runner.query(
      "UPDATE fresh_discovery SET title = 'Updated', voteCount = 0 WHERE id = 1"
    );
    await migration.down(runner);
    assert.deepEqual(await runner.query('SELECT * FROM linked'), [
      { id: 2, discoveryId: 1 },
    ]);
    assert.deepEqual(await runner.query('SELECT * FROM audit'), [
      { value: 'Updated' },
    ]);
    assert.equal(
      (
        await runner.query(
          "SELECT name FROM sqlite_master WHERE name='fresh_title_idx'"
        )
      ).length,
      1
    );
    assert.deepEqual(await runner.query('PRAGMA foreign_key_check'), []);
    assert.equal(
      (await runner.query('PRAGMA integrity_check'))[0].integrity_check,
      'ok'
    );
    await migration.up(runner);
    assert.deepEqual(
      await runner.query('SELECT id, title, discoveredAt FROM fresh_discovery'),
      [{ id: 1, title: 'Updated', discoveredAt: '2026-01-01' }]
    );
  } finally {
    await runner.release();
    await database.destroy();
  }
});

it('emits additive PostgreSQL columns and reverse-order drops without a live database', async () => {
  const statements: string[] = [];
  const runner = {
    query: async (sql: string) => {
      statements.push(sql);
    },
  } as unknown as QueryRunner;
  const migration = new PostgresQueryFactsMigration();
  await migration.up(runner);
  assert.equal(statements.length, 12);
  assert.ok(
    statements.includes(
      'ALTER TABLE "fresh_discovery" ADD COLUMN "metadataUpdatedAt" timestamp with time zone'
    )
  );
  assert.ok(
    statements.includes(
      'ALTER TABLE "fresh_discovery" ADD COLUMN "voteCount" bigint'
    )
  );
  assert.ok(
    statements
      .slice(0, 11)
      .every(
        (sql) => sql.includes(' ADD COLUMN ') && !sql.includes(' NOT NULL')
      )
  );
  assert.match(statements[11], /^CREATE INDEX "IDX_fresh_work_active_due"/);
  await migration.down(runner);
  assert.equal(statements.length, 24);
  assert.match(statements[12], /^DROP INDEX "IDX_fresh_work_active_due"/);
  assert.ok(statements.slice(13).every((sql) => sql.includes(' DROP COLUMN ')));
  assert.match(statements[13], /metadataUnavailableAt/);
  assert.match(statements[23], /genreIds/);
});

it('upgrades populated Fresh V2 source, movie, series and season records without resetting checkpoints or clocks', async () => {
  const database = new DataSource({ type: 'sqlite', database: ':memory:' });
  await database.initialize();
  const runner = database.createQueryRunner();
  try {
    await new AddFreshV21790000000048().up(runner);
    await new AddFreshCategories1790000000051().up(runner);
    await runner.query(
      `INSERT INTO fresh_source_state (id, sourceKey, checkpoint, filterYears) VALUES (1, 'source', '123', '[2025,2026]')`
    );
    await runner.query(
      `INSERT INTO fresh_discovery (id, sourceKey, mediaType, tmdbId, eventKey, discoveredAt, visibleUntil, title, isAnimation, isDocumentary) VALUES (1, 'source', 'movie', 10, 'movie', '2026-01-01', '2027-01-01', 'Movie', 0, 0), (2, 'source', 'tv', 10, 'series', '2025-01-01', '2026-01-01', 'Series', 1, 0), (3, 'source', 'tv', 10, 'season:2', '2026-12-01', '2027-12-01', 'Series', NULL, NULL)`
    );
    const before = await runner.query(
      'SELECT * FROM fresh_discovery ORDER BY id'
    );
    const state = await runner.query('SELECT * FROM fresh_source_state');
    const migration = new AddFreshQueryFacts1794666034617();
    await migration.up(runner);
    assert.equal(
      (await runner.query('SELECT COUNT(*) AS count FROM fresh_discovery'))[0]
        .count,
      3
    );
    assert.equal(
      (
        await runner.query(
          'SELECT COUNT(*) AS count FROM fresh_discovery WHERE "matchesContentFilters" IS NOT NULL'
        )
      )[0].count,
      0
    );
    assert.deepEqual(
      await runner.query('SELECT * FROM fresh_source_state'),
      state
    );
    await migration.down(runner);
    assert.deepEqual(
      await runner.query('SELECT * FROM fresh_discovery ORDER BY id'),
      before
    );
    assert.deepEqual(await runner.query('PRAGMA foreign_key_check'), []);
    assert.equal(
      (await runner.query('PRAGMA integrity_check'))[0].integrity_check,
      'ok'
    );
    await migration.up(runner);
    assert.deepEqual(
      await runner.query('SELECT * FROM fresh_source_state'),
      state
    );
  } finally {
    await runner.release();
    await database.destroy();
  }
});
