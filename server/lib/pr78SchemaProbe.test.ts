import { AddMediaPlexRatingKeys1794666022028 } from '@server/migration/sqlite/1794666022028-AddMediaPlexRatingKeys';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DataSource } from 'typeorm';

it('preserves downstream data and media schema objects through the Plex rating key migration', async () => {
  const catalog = new DataSource({
    type: 'sqlite',
    database: ':memory:',
    migrations: ['server/migration/sqlite/*.ts'],
  });
  await catalog.initialize();
  const migrations = catalog.migrations
    .filter(
      (m) => Number((m.name ?? m.constructor.name).slice(-13)) < 1794666022028
    )
    .map((m) => m.constructor as never);
  await catalog.destroy();
  const database = new DataSource({
    type: 'sqlite',
    database: ':memory:',
    migrations,
  });
  await database.initialize();
  try {
    await database.runMigrations();
    await database.query(
      `ALTER TABLE "media" ADD COLUMN "pr78_fixture_extension" text`
    );
    await database.query(
      `INSERT INTO "user" ("id", "email", "permissions", "avatar", "userType") VALUES (101, 'fixture@example.com', 32, '/avatar.png', 3)`
    );
    await database.query(
      `INSERT INTO "media" ("id", "mediaType", "tmdbId", "tvdbId", "status", "status4k", "serviceId", "serviceId4k", "jellyfinMediaId") VALUES (201, 'tv', 301, 401, 5, 3, 0, 7, 'item-guid')`
    );
    await database.query(
      `UPDATE "media" SET "pr78_fixture_extension" = 'preserve me' WHERE "id" = 201`
    );
    await database.query(
      `INSERT INTO "media_request" ("id", "status", "type", "mediaId", "requestedById", "is4k") VALUES (501, 2, 'tv', 201, 101, 0)`
    );
    await database.query(
      `INSERT INTO "season" ("id", "seasonNumber", "mediaId", "status", "status4k") VALUES (601, 1, 201, 5, 3)`
    );
    await database.query(
      `INSERT INTO "season_request" ("id", "seasonNumber", "status", "requestId") VALUES (701, 1, 2, 501)`
    );
    await database.query(
      `INSERT INTO "issue" ("id", "issueType", "mediaId", "createdById", "problemSeason", "problemEpisode") VALUES (801, 1, 201, 101, 1, 2)`
    );
    await database.query(
      `INSERT INTO "watchlist" ("id", "ratingKey", "mediaType", "title", "tmdbId", "requestedById", "mediaId") VALUES (901, 'key', 'tv', 'Fixture', 301, 101, 201)`
    );
    await database.query(
      `INSERT INTO "user_media_state" ("id", "userId", "mediaType", "tmdbId", "mediaId", "jellyfinPlayed", "jellyfinLikes") VALUES (1001, 101, 'tv', 301, 201, 1, 0)`
    );
    await database.query(
      `INSERT INTO "canonical_media" ("id", "mediaType", "titleSnapshot", "currentMediaId") VALUES (1101, 'series', 'Historical fixture', 201)`
    );
    await database.query(
      `INSERT INTO "viewing_evidence" ("id", "source", "sourceScope", "sourceClass", "sourceActivityId", "canonicalMediaId") VALUES (1201, 'fixture', 'fixture-scope', 'fixture-class', 'event-1', 1101)`
    );
    await database.query(
      `CREATE INDEX "pr78_fixture_media_service" ON "media" ("serviceId")`
    );
    await database.query(
      `CREATE TRIGGER "pr78_fixture_media_trigger" AFTER UPDATE ON "media" BEGIN SELECT 1; END`
    );
    const tables = [
      'user',
      'media_request',
      'season',
      'season_request',
      'issue',
      'watchlist',
      'user_media_state',
      'canonical_media',
      'viewing_evidence',
    ];
    const snapshot = await Promise.all(
      tables.map((table) =>
        database.query(`SELECT * FROM "${table}" ORDER BY "id"`)
      )
    );
    const mediaBefore = await database.query('SELECT * FROM "media"');
    const columnsBefore = await database.query('PRAGMA table_info("media")');
    const foreignKeysBefore = await Promise.all(
      tables.map((table) =>
        database.query(`PRAGMA foreign_key_list("${table}")`)
      )
    );
    const objectsBefore = await database.query(
      `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'media' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name`
    );
    await database.query('PRAGMA foreign_keys = OFF');
    const runner = database.createQueryRunner();
    try {
      await new AddMediaPlexRatingKeys1794666022028().up(runner);
    } finally {
      await runner.release();
    }
    await database.query('PRAGMA foreign_keys = ON');
    const mediaAfter = await database.query('SELECT * FROM "media"');
    assert.deepEqual(
      mediaAfter.map(
        ({ plexRatingKeys, ...row }: { plexRatingKeys: string | null }) => {
          assert.equal(plexRatingKeys, null);
          return row;
        }
      ),
      mediaBefore
    );
    assert.deepEqual(
      await Promise.all(
        tables.map((table) =>
          database.query(`SELECT * FROM "${table}" ORDER BY "id"`)
        )
      ),
      snapshot
    );
    assert.deepEqual(
      await database.query(
        `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'media' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name`
      ),
      objectsBefore
    );
    assert.deepEqual(await database.query('PRAGMA integrity_check'), [
      { integrity_check: 'ok' },
    ]);
    assert.deepEqual(await database.query('PRAGMA foreign_key_check'), []);
    const columnsAfter = await database.query('PRAGMA table_info("media")');
    assert.deepEqual(columnsAfter.slice(0, -1), columnsBefore);
    assert.equal(columnsAfter.at(-1)?.name, 'plexRatingKeys');
    assert.deepEqual(
      await Promise.all(
        tables.map((table) =>
          database.query(`PRAGMA foreign_key_list("${table}")`)
        )
      ),
      foreignKeysBefore
    );
    const rollback = database.createQueryRunner();
    try {
      await new AddMediaPlexRatingKeys1794666022028().down(rollback);
    } finally {
      await rollback.release();
    }
    assert.deepEqual(
      await database.query('SELECT * FROM "media"'),
      mediaBefore
    );
    assert.deepEqual(
      await database.query(
        `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'media' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name`
      ),
      objectsBefore
    );
    assert.deepEqual(
      await Promise.all(
        tables.map((table) =>
          database.query(`SELECT * FROM "${table}" ORDER BY "id"`)
        )
      ),
      snapshot
    );
    assert.deepEqual(await database.query('PRAGMA integrity_check'), [
      { integrity_check: 'ok' },
    ]);
    assert.deepEqual(await database.query('PRAGMA foreign_key_check'), []);
  } finally {
    await database.destroy();
  }
});
