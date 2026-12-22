import FreshDiscovery from '@server/entity/FreshDiscovery';
import FreshSourceState from '@server/entity/FreshSourceState';
import FreshWork from '@server/entity/FreshWork';
import { getFreshMembership } from '@server/lib/fresh/membership';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { refreshFreshQueryFacts } from '@server/lib/fresh/queryFactsRefresh';
import { createFreshRoutes } from '@server/routes/fresh';
import { fixtureSettings } from '@server/test/freshFixtures';
import express from 'express';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import request from 'supertest';
import { DataSource, type MigrationInterface } from 'typeorm';

it('upgrades a populated v1.0.63 migration chain, resumes backfill and restores the legacy database', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'fresh-upgrade-'));
  const databasePath = path.join(directory, 'db.sqlite3');
  const backupPath = path.join(directory, 'legacy.sqlite3');
  const catalog = new DataSource({
    type: 'sqlite',
    database: ':memory:',
    migrations: ['server/migration/sqlite/*.ts'],
  });
  let database: DataSource | undefined;
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const sourceKey = freshSourceKey(settings);
  try {
    await catalog.initialize();
    const constructors = catalog.migrations.map(
      (migration) => migration.constructor as new () => MigrationInterface
    );
    const legacy = constructors.filter(
      (ctor) => Number(ctor.name.slice(-13)) <= 1794666022028
    );
    await catalog.destroy();
    const open = async (migrations: (new () => MigrationInterface)[]) => {
      const connection = new DataSource({
        type: 'sqlite',
        database: databasePath,
        migrations,
        entities: [FreshDiscovery, FreshSourceState, FreshWork],
        synchronize: false,
      });
      await connection.initialize();
      return connection;
    };
    database = await open(legacy);
    const initial = await database.runMigrations();
    assert.equal(initial.at(-1)?.name, 'AddMediaPlexRatingKeys1794666022028');
    await database.query(
      `INSERT INTO "user" ("id", "email", "permissions", "avatar", "userType") VALUES (101, 'fixture@example.com', 32, '/avatar.png', 3)`
    );
    await database.query(
      `INSERT INTO "media" ("id", "mediaType", "tmdbId") VALUES (201, 'movie', 301)`
    );
    await database.query(
      `INSERT INTO "watchlist" ("id", "ratingKey", "mediaType", "title", "tmdbId", "requestedById", "mediaId") VALUES (401, 'fixture', 'movie', 'Preserved', 301, 101, 201)`
    );
    await database.query(
      'INSERT INTO fresh_source_state (id, sourceKey, checkpoint, filterYears) VALUES (1, ?, ?, ?)',
      [sourceKey, '123', '[2025,2026]']
    );
    const recent = new Date(now.getTime() - 86400000).toISOString();
    const old = new Date(now.getTime() - 30 * 86400000).toISOString();
    for (const [id, type, tmdbId, key, time] of [
      [1, 'movie', 10, 'movie', recent],
      [2, 'tv', 20, 'series', old],
      [3, 'tv', 20, 'season:2', recent],
      [4, 'movie', 30, 'movie', old],
    ] as const)
      await database.query(
        'INSERT INTO fresh_discovery (id, sourceKey, mediaType, tmdbId, eventKey, discoveredAt, visibleUntil, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, sourceKey, type, tmdbId, key, time, time, `Title ${tmdbId}`]
      );
    const before = await database.query(
      'SELECT id, sourceKey, mediaType, tmdbId, eventKey, discoveredAt FROM fresh_discovery ORDER BY id'
    );
    const state = await database.query('SELECT * FROM fresh_source_state');
    await database.destroy();
    database = undefined;
    copyFileSync(databasePath, backupPath);
    database = await open(constructors);
    const applied = await database.runMigrations();
    assert.deepEqual(
      applied.map((migration) => migration.name),
      ['AddFreshQueryFacts1794666034617']
    );
    assert.deepEqual(
      await database.query(
        'SELECT id, sourceKey, mediaType, tmdbId, eventKey, discoveredAt FROM fresh_discovery ORDER BY id'
      ),
      before
    );
    assert.deepEqual(
      await database.query('SELECT * FROM fresh_source_state'),
      state
    );
    assert.deepEqual(await database.query('PRAGMA foreign_key_check'), []);
    assert.equal(
      (await database.query('PRAGMA integrity_check'))[0].integrity_check,
      'ok'
    );
    const calls: number[] = [];
    const provider = {
      getMediaSummary: async (_type, id, _signal, _locale, observed) => {
        calls.push(id);
        observed?.(now.getTime());
        return {
          id,
          genres: [],
          original_language: 'en',
          vote_average: 7,
          vote_count: 100,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    const first = await refreshFreshQueryFacts({
      database,
      settings,
      provider,
      now,
      limit: 1,
    });
    assert.equal(first.refreshed, 1);
    await database.destroy();
    database = undefined;
    database = await open(constructors);
    assert.deepEqual(await database.runMigrations(), []);
    const second = await refreshFreshQueryFacts({
      database,
      settings,
      provider,
      now,
      limit: 1,
    });
    assert.equal(second.refreshed, 1);
    assert.deepEqual(
      calls.sort((a, b) => a - b),
      [10, 20]
    );
    const membership = await getFreshMembership(
      [
        { mediaType: 'movie', tmdbId: 10 },
        { mediaType: 'tv', tmdbId: 20 },
        { mediaType: 'movie', tmdbId: 30 },
      ],
      'en',
      { database, settings, now }
    );
    assert.deepEqual([...membership.values()], ['member', 'member', 'absent']);
    let activeSettings = settings;
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: 101 } as Express.Request['user'];
      next();
    });
    app.use(
      '/fresh',
      createFreshRoutes({
        database,
        settings: () => activeSettings,
        status: async () => ({
          status: 'ready',
          refreshing: false,
          backfillComplete: true,
          itemCount: 2,
          pendingWork: 0,
        }),
        related: async () => [],
        presentation: async () => ({
          presentations: new Map(),
          permanentlyUnavailable: new Set(),
        }),
      })
    );
    const feed = await request(app).get('/fresh?sort=vote_count');
    assert.equal(feed.status, 200);
    assert.equal(feed.body.totalResults, 2);
    assert.deepEqual(
      feed.body.results.map((row: { id: number }) => row.id),
      [10, 20]
    );
    const changed = { ...settings, minimumTmdbVotes: 101 };
    await refreshFreshQueryFacts({
      database,
      settings: changed,
      provider,
      now,
    });
    assert.equal(calls.length, 2, 'filter-only reevaluation is local');
    const excluded = await getFreshMembership(
      [{ mediaType: 'movie', tmdbId: 10 }],
      'en',
      { database, settings: changed, now }
    );
    assert.equal(excluded.get('movie:10'), 'absent');
    activeSettings = changed;
    const filtered = await request(app).get('/fresh');
    assert.equal(filtered.body.totalResults, 0);
    await database.destroy();
    database = undefined;
    database = await open(constructors);
    assert.deepEqual(await database.runMigrations(), []);
    const afterRestart = await getFreshMembership(
      [{ mediaType: 'movie', tmdbId: 10 }],
      'en',
      { database, settings: changed, now }
    );
    assert.equal(afterRestart.get('movie:10'), 'absent');
    await database.destroy();
    database = undefined;
    copyFileSync(backupPath, databasePath);
    database = await open(legacy);
    assert.deepEqual(await database.runMigrations(), []);
    assert.deepEqual(
      await database.query(
        'SELECT id, sourceKey, mediaType, tmdbId, eventKey, discoveredAt FROM fresh_discovery ORDER BY id'
      ),
      before
    );
    assert.deepEqual(
      await database.query('SELECT * FROM fresh_source_state'),
      state
    );
    assert.equal(
      (await database.query('SELECT COUNT(*) AS count FROM watchlist'))[0]
        .count,
      1
    );
    assert.deepEqual(await database.query('PRAGMA foreign_key_check'), []);
    assert.equal(
      (await database.query('PRAGMA integrity_check'))[0].integrity_check,
      'ok'
    );
  } finally {
    if (catalog.isInitialized) await catalog.destroy();
    if (database?.isInitialized) await database.destroy();
    rmSync(directory, { recursive: true, force: true });
  }
});
