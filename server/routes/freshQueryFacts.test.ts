import FreshDiscovery from '@server/entity/FreshDiscovery';
import { getFreshMembership } from '@server/lib/fresh/membership';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import { refreshFreshQueryFacts } from '@server/lib/fresh/queryFactsRefresh';
import { createFreshRoutes } from '@server/routes/fresh';
import {
  createFixtureDatabase,
  fixtureSettings,
} from '@server/test/freshFixtures';
import express from 'express';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import request from 'supertest';

it('projects eligible catalog and query counts without exposing synchronization statistics', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const sourceKey = freshSourceKey(settings);
  const fingerprint = freshContentFilterFingerprint(settings);
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    const repository = database.getRepository(FreshDiscovery);
    for (let first = 1; first <= 700; first += 40) {
      await repository.insert(
        Array.from({ length: Math.min(40, 701 - first) }, (_, offset) => {
          const id = first + offset;
          const mediaType = id <= 350 ? 'movie' : 'tv';
          return new FreshDiscovery({
            sourceKey,
            mediaType,
            tmdbId: id,
            eventKey: mediaType === 'movie' ? 'movie' : 'series',
            title: `Fixture ${id}`,
            discoveredAt: now,
            visibleUntil: now,
            isAnimation: id <= 100,
            matchesContentFilters: id <= 600 ? true : id <= 690 ? false : null,
            contentFilterFingerprint: fingerprint,
          });
        })
      );
    }
    const app = express();
    app.use((req, _res, next) => {
      req.user = {
        id: req.header('x-test-role') === 'admin' ? 1 : 2,
      } as Express.Request['user'];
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
          itemCount: 700,
          pendingWork: 92,
          checkpoint: 'private',
        }),
        related: async () => [],
        presentation: async () => ({
          presentations: new Map(),
          permanentlyUnavailable: new Set(),
        }),
      })
    );
    for (const role of ['admin', 'user']) {
      for (const [query, expected] of [
        ['', 600],
        ['?mediaType=movie', 350],
        ['?mediaType=movie&category=animation', 100],
      ] as const) {
        const response = await request(app)
          .get('/fresh' + query)
          .set('x-test-role', role);
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.equal(response.body.status.itemCount, 600);
        assert.equal(response.body.totalResults, expected);
        assert.equal(response.body.status.pendingWork, 0);
        assert.equal(response.body.status.checkpoint, undefined);
        assert.equal(response.headers['x-fresh-incomplete'], undefined);
      }
    }
    await database.query("INSERT INTO blocklist VALUES (1, 'movie')");
    const blocked = await request(app).get('/fresh?mediaType=movie');
    assert.equal(blocked.body.status.itemCount, 599);
    assert.equal(blocked.body.totalResults, 349);
    const beyond = await request(app).get('/fresh?page=100');
    assert.equal(beyond.body.status.itemCount, 599);
    assert.equal(beyond.body.totalResults, 599);
    assert.deepEqual(beyond.body.results, []);
    settings.minimumTmdbVotes = 0;
    const unfiltered = await request(app).get('/fresh');
    assert.equal(unfiltered.body.status.itemCount, 699);
    assert.equal(unfiltered.body.totalResults, 699);
    settings.minimumTmdbVotes = 100;
    await repository
      .createQueryBuilder()
      .update()
      .set({ matchesContentFilters: false })
      .execute();
    const excluded = await request(app).get('/fresh');
    assert.equal(excluded.body.status.status, 'ready');
    assert.equal(excluded.body.status.itemCount, 0);
    assert.equal(excluded.body.totalResults, 0);
    assert.equal(excluded.headers['x-fresh-incomplete'], undefined);
  } finally {
    await database.destroy();
  }
});

it('selects and sorts filtered pages in SQL and shares eligibility with provider-free membership', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const fingerprint = freshContentFilterFingerprint(settings);
  const sourceKey = freshSourceKey(settings);
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    const repository = database.getRepository(FreshDiscovery);
    for (let id = 1; id <= 45; id++)
      await repository.save(
        new FreshDiscovery({
          sourceKey,
          mediaType: 'movie',
          tmdbId: id,
          eventKey: 'movie',
          title: `Movie ${id}`,
          discoveredAt: new Date(now.getTime() - 3600000),
          visibleUntil: now,
          voteCount: id * 10,
          voteAverage: 5,
          genreIds: [],
          originalLanguage: 'en',
          matchesContentFilters: id >= 10,
          contentFilterFingerprint: fingerprint,
        })
      );
    const calls: number[] = [];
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
          itemCount: 45,
          pendingWork: 0,
        }),
        presentation: async (rows) => {
          calls.push(rows.length);
          return {
            presentations: new Map(),
            permanentlyUnavailable: new Set(),
          };
        },
        related: async () => [],
      })
    );
    app.use(
      (
        error: { status?: number },
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        void _next;
        return res.status(error.status ?? 500).json(error);
      }
    );
    const first = await request(app).get('/fresh?sort=vote_count');
    const second = await request(app).get('/fresh?sort=vote_count&page=2');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.totalResults, 36);
    assert.equal(first.body.results.length, 20);
    assert.equal(first.body.results[0].id, 45);
    assert.equal(second.body.results.length, 16);
    assert.deepEqual(calls, [20, 16]);
    const membership = await getFreshMembership(
      [
        { mediaType: 'movie', tmdbId: 9 },
        { mediaType: 'movie', tmdbId: 10 },
      ],
      'en',
      { database, settings, now }
    );
    assert.deepEqual([...membership.values()], ['absent', 'member']);
    await repository.update({ tmdbId: 10 }, { contentFilterFingerprint: null });
    const partial = await request(app).get('/fresh');
    assert.equal(partial.status, 200);
    assert.equal(partial.headers['x-fresh-incomplete'], undefined);
    assert.equal(partial.body.totalResults, 35);
    assert.equal(
      (
        await getFreshMembership([{ mediaType: 'movie', tmdbId: 10 }], 'en', {
          database,
          settings,
          now,
        })
      ).get('movie:10'),
      'unknown'
    );
  } finally {
    await database.destroy();
  }
});

it('keeps count and rows from the same statement when the dataset changes during enrichment', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const sourceKey = freshSourceKey(fixtureSettings);
  const repository = database.getRepository(FreshDiscovery);
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    const make = (id: number) =>
      new FreshDiscovery({
        sourceKey,
        mediaType: 'movie',
        tmdbId: id,
        eventKey: 'movie',
        title: `Movie ${id}`,
        discoveredAt: now,
        visibleUntil: now,
      });
    await repository.save(make(1));
    let injected = false;
    let populationQueries = 0;
    database.logger.logQuery = (sql) => {
      if (sql.includes('WITH') && sql.includes('population'))
        populationQueries++;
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
        settings: () => fixtureSettings,
        status: async () => ({
          status: 'ready',
          refreshing: false,
          backfillComplete: true,
          itemCount: 1,
          pendingWork: 0,
        }),
        related: async () => [],
        presentation: async () => {
          if (!injected) {
            injected = true;
            await repository.save(make(2));
            await database.query(`INSERT INTO blocklist VALUES (1, 'movie')`);
          }
          return {
            presentations: new Map(),
            permanentlyUnavailable: new Set(),
          };
        },
      })
    );
    const first = await request(app).get('/fresh');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.totalResults, 1);
    assert.deepEqual(
      first.body.results.map((row: { id: number }) => row.id),
      [1]
    );
    const second = await request(app).get('/fresh');
    assert.equal(second.body.totalResults, 1);
    assert.deepEqual(
      second.body.results.map((row: { id: number }) => row.id),
      [2]
    );
    assert.equal(populationQueries, 2, 'one statement per response');
  } finally {
    await database.destroy();
  }
});

it('freezes settings while a request is awaiting its status', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    await database.getRepository(FreshDiscovery).save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(settings),
        mediaType: 'movie',
        tmdbId: 1,
        eventKey: 'movie',
        title: 'Movie',
        discoveredAt: now,
        visibleUntil: now,
        voteCount: 100,
        matchesContentFilters: true,
        contentFilterFingerprint: freshContentFilterFingerprint(settings),
      })
    );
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
        status: async () => {
          settings.minimumTmdbVotes = 101;
          return {
            status: 'ready',
            refreshing: false,
            backfillComplete: true,
            itemCount: 1,
            pendingWork: 0,
          };
        },
        related: async () => [],
        presentation: async () => ({
          presentations: new Map(),
          permanentlyUnavailable: new Set(),
        }),
      })
    );
    const response = await request(app).get('/fresh');
    assert.equal(response.status, 200);
    assert.equal(response.body.totalResults, 1);
    assert.equal(settings.minimumTmdbVotes, 101);
  } finally {
    await database.destroy();
  }
});

it('serves established results while a background provider request is held', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  let release!: () => void;
  let began!: () => void;
  let background: Promise<unknown> | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    await database.getRepository(FreshDiscovery).save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(settings),
        mediaType: 'movie',
        tmdbId: 1,
        eventKey: 'movie',
        title: 'Movie',
        discoveredAt: now,
        visibleUntil: now,
        genreIds: [],
        originalLanguage: 'en',
        voteAverage: 7,
        voteCount: 100,
        metadataUpdatedAt: new Date(now.getTime() - 2 * 86400000),
        matchesContentFilters: true,
        contentFilterFingerprint: freshContentFilterFingerprint(settings),
      })
    );
    background = refreshFreshQueryFacts({
      database,
      settings,
      now,
      provider: {
        getMediaSummary: async (_type, id, _signal, _locale, observed) => {
          began();
          await gate;
          observed?.(now.getTime());
          return {
            id,
            genres: [],
            original_language: 'en',
            vote_average: 7,
            vote_count: 100,
          } as never;
        },
      },
    });
    await started;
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
          refreshing: true,
          backfillComplete: true,
          itemCount: 1,
          pendingWork: 0,
        }),
        related: async () => [],
        presentation: async () => ({
          presentations: new Map(),
          permanentlyUnavailable: new Set(),
        }),
      })
    );
    const start = performance.now();
    const response = await request(app).get('/fresh');
    const elapsed = performance.now() - start;
    assert.equal(response.status, 200);
    assert.equal(response.body.totalResults, 1);
    process.stdout.write(
      JSON.stringify({ heldProviderInteractivePageMs: elapsed }) + '\n'
    );
    release();
    await background;
  } finally {
    release?.();
    await background;
    await database.destroy();
  }
});
