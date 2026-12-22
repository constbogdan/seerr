import FreshDiscovery from '@server/entity/FreshDiscovery';
import FreshSourceState from '@server/entity/FreshSourceState';
import FreshWork from '@server/entity/FreshWork';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import { createFreshRoutes } from '@server/routes/fresh';
import { fixtureSettings } from '@server/test/freshFixtures';
import express from 'express';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import request from 'supertest';
import { DataSource } from 'typeorm';

it('keeps a single response consistent with either side of a concurrent SQLite commit', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'fresh-consistency-'));
  const filename = path.join(directory, 'fixture.sqlite3');
  const database = new DataSource({
    type: 'sqlite',
    database: filename,
    synchronize: true,
    entities: [FreshDiscovery, FreshSourceState, FreshWork],
  });
  const writer = new DataSource({ type: 'sqlite', database: filename });
  let write: Promise<void> | undefined;
  try {
    await database.initialize();
    await database.query('PRAGMA journal_mode = WAL');
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    await writer.initialize();
    await writer.query('PRAGMA busy_timeout = 5000');
    const now = new Date();
    const sqliteDate = (date: Date) =>
      date.toISOString().slice(0, 23).replace('T', ' ');
    const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
    const sourceKey = freshSourceKey(settings);
    const fingerprint = freshContentFilterFingerprint(settings);
    const repository = database.getRepository(FreshDiscovery);
    const make = (
      mediaType: 'movie' | 'tv',
      id: number,
      eventKey: string,
      age: number
    ) =>
      new FreshDiscovery({
        sourceKey,
        mediaType,
        tmdbId: id,
        eventKey,
        title: `Title ${id}`,
        discoveredAt: new Date(now.getTime() - age),
        visibleUntil: now,
        voteCount: 100,
        matchesContentFilters: true,
        contentFilterFingerprint: fingerprint,
      });
    await repository.save([
      make('movie', 1, 'movie', 3600000),
      make('tv', 10, 'series', 30 * 86400000),
    ]);
    let armed = true;
    database.logger.logQuery = (sql) => {
      if (!armed || !sql.includes('WITH') || !sql.includes('population'))
        return;
      armed = false;
      write = writer.transaction(async (manager) => {
        await manager.query(`INSERT INTO blocklist VALUES (1, 'movie')`);
        await manager.query(
          'INSERT INTO fresh_discovery (sourceKey, mediaType, tmdbId, eventKey, title, discoveredAt, visibleUntil, voteCount, matchesContentFilters, contentFilterFingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            sourceKey,
            'movie',
            2,
            'movie',
            'Title 2',
            sqliteDate(new Date(now.getTime() - 1800000)),
            sqliteDate(now),
            100,
            1,
            fingerprint,
          ]
        );
        await manager.query(
          'INSERT INTO fresh_discovery (sourceKey, mediaType, tmdbId, eventKey, title, discoveredAt, visibleUntil) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [
            sourceKey,
            'tv',
            10,
            'season:2',
            'Title 10',
            sqliteDate(new Date(now.getTime() - 1200000)),
            sqliteDate(now),
          ]
        );
      });
    };
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: 1 } as Express.Request['user'];
      next();
    });
    app.use(
      '/fresh',
      createFreshRoutes({
        database,
        settings: () => settings,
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
    const response = await request(app).get('/fresh');
    assert.ok(write, 'writer is started as the feed statement begins');
    await write;
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const ids = response.body.results.map((row: { id: number }) => row.id);
    assert.ok(
      (response.body.totalResults === 1 &&
        response.body.status.itemCount === 1 &&
        JSON.stringify(ids) === JSON.stringify([1])) ||
        (response.body.totalResults === 2 &&
          response.body.status.itemCount === 2 &&
          JSON.stringify(ids) === JSON.stringify([10, 2])),
      `mixed snapshot: ${JSON.stringify(response.body)}`
    );
    const after = await request(app).get('/fresh');
    assert.equal(after.body.totalResults, 2);
    assert.deepEqual(
      after.body.results.map((row: { id: number }) => row.id),
      [10, 2]
    );
  } finally {
    await write;
    if (writer.isInitialized) await writer.destroy();
    if (database.isInitialized) await database.destroy();
    rmSync(directory, { recursive: true, force: true });
  }
});
