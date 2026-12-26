import { MediaStatus, MediaType } from '@server/constants/media';
import FreshDiscovery from '@server/entity/FreshDiscovery';
import Media from '@server/entity/Media';
import { freshSourceKey } from '@server/lib/fresh/engine';
import {
  clearFreshFilterIncomplete,
  runFreshFilterTransition,
} from '@server/lib/fresh/filterTransition';
import { getFreshMembership } from '@server/lib/fresh/membership';
import {
  FreshPermanentAbsenceCache,
  freshPresentationKey,
  resolveFreshPresentationOutcomes,
  type FreshProviderPresentation,
  type resolveFreshPagePresentation,
} from '@server/lib/fresh/presentation';
import {
  evaluateFreshContentFilters,
  freshContentFilterFingerprint,
} from '@server/lib/fresh/queryFacts';
import { refreshFreshQueryFacts } from '@server/lib/fresh/queryFactsRefresh';
import freshService, { FreshService } from '@server/lib/fresh/service';
import type { FreshStatus } from '@server/lib/fresh/types';
import { Permission } from '@server/lib/permissions';
import type { FreshSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import { isAuthenticated } from '@server/middleware/auth';
import { createFreshRoutes } from '@server/routes/fresh';
import {
  createFreshSettingsRoutes,
  mergeFreshSettingsUpdate,
} from '@server/routes/settings/fresh';
import {
  createFixtureDatabase,
  fixtureSettings,
} from '@server/test/freshFixtures';
import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import request from 'supertest';
import type { DataSource } from 'typeorm';

// SQLite may label a flattened correlated lookup as "anchor EXISTS". Require
// an indexed SEARCH on all four identity keys, regardless of that display label.
const categoryAnchorIndex = (detail: string) =>
  /^SEARCH anchor(?: EXISTS)? USING (?:COVERING )?INDEX (\S+) \(sourceKey=\? AND mediaType=\? AND tmdbId=\? AND eventKey=\?\)(?: LEFT-JOIN)?$/.exec(
    detail
  )?.[1];

describe('Fresh category query-plan recognition', () => {
  it('accepts indexed identity searches across SQLite plan formats and rejects scans or incomplete lookups', () => {
    const keys = '(sourceKey=? AND mediaType=? AND tmdbId=? AND eventKey=?)';
    for (const operation of [
      'SEARCH anchor USING INDEX',
      'SEARCH anchor EXISTS USING INDEX',
      'SEARCH anchor EXISTS USING COVERING INDEX',
    ])
      assert.equal(
        categoryAnchorIndex(`${operation} fixture_identity ${keys}`),
        'fixture_identity'
      );
    assert.equal(
      categoryAnchorIndex(
        `SEARCH anchor USING INDEX fixture_identity ${keys} LEFT-JOIN`
      ),
      'fixture_identity'
    );
    for (const detail of [
      `SCAN anchor USING INDEX fixture_identity ${keys}`,
      'SCAN anchor',
      'SEARCH anchor USING INDEX fixture_identity (sourceKey=?)',
      'SEARCH anchor USING INDEX fixture_identity (tmdbId=? AND mediaType=?)',
      `SEARCH discovery USING INDEX fixture_identity ${keys}`,
      `SEARCH anchor USING AUTOMATIC COVERING INDEX ${keys}`,
    ])
      assert.equal(categoryAnchorIndex(detail), undefined, detail);
  });
});

describe('Fresh V2 API contract', () => {
  let database: DataSource;
  const status: FreshStatus = {
    status: 'ready',
    refreshing: false,
    backfillComplete: true,
    itemCount: 0,
    pendingWork: 0,
  };
  let configured: FreshSettings;
  let referenceNow: number;
  let presentation: typeof resolveFreshPagePresentation;
  let permanentlyUnavailable: Set<string>;
  const currentSettings = () => configured;
  const app = (typedPresentation?: typeof resolveFreshPresentationOutcomes) => {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      const role = req.header('x-test-role');
      if (role)
        req.user = {
          id: 1,
          hasPermission: (permission: Permission) =>
            role === 'admin' || permission === 0,
        } as Express.Request['user'];
      next();
    });
    server.use(
      OpenApiValidator.middleware({
        apiSpec: path.join(process.cwd(), 'seerr-api.yml'),
        validateRequests: true,
        validateResponses: true,
        validateSecurity: false,
        ignoreUndocumented: true,
      })
    );
    // Match Seerr's own Date-to-JSON adapter installed after the validator.
    server.use((_req, res, next) => {
      const json = res.json;
      res.json = function serialize(value) {
        return json.call(this, JSON.parse(JSON.stringify(value)));
      };
      next();
    });
    server.use(
      '/api/v1/fresh',
      isAuthenticated(),
      createFreshRoutes({
        database,
        settings: currentSettings,
        status: async () => status,
        presentation:
          typedPresentation ??
          (async (rows, locale) => ({
            presentations: await presentation(rows, locale),
            permanentlyUnavailable,
          })),
        related: async (_user, identities, options) => {
          assert.equal(options?.includeActiveRequest, true);
          return identities
            .filter(
              (identity) =>
                identity.tmdbId === 1 && identity.mediaType === 'movie'
            )
            .map(
              () =>
                new Media({
                  id: 9,
                  tmdbId: 1,
                  mediaType: MediaType.MOVIE,
                  status: MediaStatus.AVAILABLE,
                  status4k: MediaStatus.UNKNOWN,
                  requests: [],
                  issues: [],
                  seasons: [],
                  createdAt: new Date(referenceNow),
                  updatedAt: new Date(referenceNow),
                })
            );
        },
      })
    );
    server.use(
      '/api/v1/settings/fresh',
      isAuthenticated(Permission.ADMIN),
      createFreshSettingsRoutes(database)
    );
    server.use(
      (
        error: { status?: number; message?: string },
        _req: express.Request,
        res: express.Response,
        next: express.NextFunction
      ) => {
        void next;
        return res.status(error.status ?? 500).json({ message: error.message });
      }
    );
    return server;
  };
  const add = (
    tmdbId: number,
    mediaType: 'movie' | 'tv' = 'movie',
    ageDays = 1,
    eventKey = mediaType === 'movie' ? 'movie' : 'series'
  ) =>
    database.getRepository(FreshDiscovery).save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(fixtureSettings),
        mediaType,
        tmdbId,
        eventKey,
        title: mediaType === 'movie' ? 'Movie ' + tmdbId : 'Series ' + tmdbId,
        discoveredAt: new Date(referenceNow - ageDays * 86400000),
        visibleUntil: new Date(referenceNow + (7 - ageDays) * 86400000),
      })
    );
  // Model completed background query-fact persistence independently of page
  // reads. The supplied resolver is a controlled fixture, never a live provider.
  const seedQueryFacts = async (
    resolver = async (
      rows: { mediaType: 'movie' | 'tv'; tmdbId: number }[]
    ) => ({
      presentations: await presentation(rows, 'en'),
      permanentlyUnavailable,
    })
  ) => {
    const repository = database.getRepository(FreshDiscovery);
    const anchors = (await repository.find()).filter(
      (row) => row.eventKey === (row.mediaType === 'movie' ? 'movie' : 'series')
    );
    const fingerprint = freshContentFilterFingerprint(configured);
    for (let offset = 0; offset < anchors.length; offset += 20) {
      const batch = anchors.slice(offset, offset + 20);
      const outcome = await resolver(batch);
      for (const row of batch) {
        const key = freshPresentationKey(row);
        const detail = outcome.presentations.get(key);
        const facts = {
          genreIds: detail?.genres?.map((genre) => genre.id) ?? null,
          originalLanguage: detail?.original_language ?? null,
          voteAverage:
            typeof detail?.vote_average === 'number' &&
            Number.isFinite(detail.vote_average) &&
            detail.vote_average >= 0 &&
            detail.vote_average <= 10
              ? detail.vote_average
              : null,
          voteCount:
            Number.isSafeInteger(detail?.vote_count) && detail!.vote_count >= 0
              ? detail!.vote_count
              : null,
        };
        await repository.update(row.id, {
          ...facts,
          contentFilterFingerprint: fingerprint,
          matchesContentFilters: evaluateFreshContentFilters(facts, configured),
          metadataUnavailableAt: outcome.permanentlyUnavailable.has(key)
            ? new Date(referenceNow)
            : null,
        });
      }
    }
  };
  beforeEach(async () => {
    database = await createFixtureDatabase();
    // The isolated Fresh fixture omits unrelated entity graphs. Match the
    // production Blocklist's typed unique index without Media enrichment.
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar, UNIQUE ("tmdbId", "mediaType"))'
    );
    referenceNow = Date.now();
    configured = { ...fixtureSettings };
    presentation = async () => new Map();
    permanentlyUnavailable = new Set();
  });
  afterEach(async () => {
    mock.restoreAll();
    await database.destroy();
  });

  it('enforces authentication and admin settings authorization', async () => {
    const unauthenticated = await request(app()).get('/api/v1/fresh');
    assert.equal(
      unauthenticated.status,
      403,
      JSON.stringify(unauthenticated.body)
    );
    const unauthorized = await request(app())
      .get('/api/v1/settings/fresh')
      .set('x-test-role', 'user');
    assert.equal(unauthorized.status, 403, JSON.stringify(unauthorized.body));
    for (const [method, path] of [
      ['put', '/api/v1/settings/fresh'],
      ['get', '/api/v1/settings/fresh/status'],
      ['post', '/api/v1/settings/fresh/filters'],
    ] as const) {
      const response = await request(app())
        [method](path)
        .set('x-test-role', 'user')
        .send({ ...fixtureSettings, excludeGenreIds: [16], filterId: 99 });
      assert.equal(response.status, 403, `${method} ${path}`);
    }
  });

  it('allows authenticated users all visibility views and rejects ambiguous values', async () => {
    const server = app();
    for (const value of ['excluded', 'unknown', 'all']) {
      for (const role of ['user', 'admin']) {
        const allowed = await request(server)
          .get(`/api/v1/fresh?visibility=${value}`)
          .set('x-test-role', role);
        assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
        assert.match(allowed.headers['cache-control'], /no-store/);
      }
    }
    for (const query of ['', '?visibility=included']) {
      const response = await request(server)
        .get(`/api/v1/fresh${query}`)
        .set('x-test-role', 'user');
      assert.equal(response.status, 200);
    }
    for (const query of [
      'visibility=invalid',
      'visibility=',
      'visibility=all&visibility=included',
      'visibility[]=all',
    ]) {
      const response = await request(server)
        .get(`/api/v1/fresh?${query}`)
        .set('x-test-role', 'admin');
      assert.equal(response.status, 400, query);
    }
  });

  it('partitions current, stale and unknown facts without bypassing typed blocklists or active windows', async () => {
    configured = { ...fixtureSettings, excludeGenreIds: [35] };
    const repository = database.getRepository(FreshDiscovery);
    const included = await add(1);
    const excluded = await add(2);
    const unknown = await add(3);
    const stale = await add(4);
    const blocked = await add(5);
    await add(6, 'movie', 400);
    const oldSeries = await add(1, 'tv', 400);
    await add(1, 'tv', 1, 'season:1');
    await add(1, 'tv', 1, 'season:2');
    const fp = freshContentFilterFingerprint(configured);
    for (const row of [included, oldSeries, blocked])
      await repository.update(row.id, {
        contentFilterFingerprint: fp,
        matchesContentFilters: true,
      });
    await repository.update(excluded.id, {
      contentFilterFingerprint: fp,
      matchesContentFilters: false,
      isAnimation: true,
    });
    await repository.update(unknown.id, {
      contentFilterFingerprint: fp,
      matchesContentFilters: null,
      metadataUnavailableAt: new Date(referenceNow),
    });
    await repository.update(stale.id, {
      contentFilterFingerprint: 'stale',
      matchesContentFilters: false,
    });
    await database.query(`INSERT INTO blocklist VALUES (5, 'movie')`);
    const batches: number[] = [];
    presentation = async (rows) => {
      batches.push(rows.length);
      return new Map();
    };
    const server = app();
    const get = (query: string) =>
      request(server).get(`/api/v1/fresh?${query}`).set('x-test-role', 'admin');
    for (const [view, count] of [
      ['included', 2],
      ['excluded', 1],
      ['unknown', 2],
      ['all', 5],
    ] as const) {
      const response = await get(`visibility=${view}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.status.itemCount, count, view);
      assert.equal(response.body.totalResults, count, view);
    }
    const animation = await get('visibility=excluded&category=animation');
    assert.equal(animation.body.status.itemCount, 1);
    assert.equal(animation.body.totalResults, 1);
    const tv = await get('visibility=all&mediaType=tv');
    assert.equal(tv.body.status.itemCount, 5);
    assert.equal(tv.body.totalResults, 1);
    assert.ok(batches.every((size) => size <= 20));
    configured = { ...fixtureSettings };
    assert.equal((await get('visibility=included')).body.totalResults, 5);
    assert.equal((await get('visibility=excluded')).body.totalResults, 0);
    assert.equal((await get('visibility=unknown')).body.totalResults, 0);
    assert.equal((await get('visibility=all')).body.totalResults, 5);
  });

  it('filters persisted Animation and Documentary anchors before pages and preserves old Series anchors, typed IDs and existing restrictions', async () => {
    const repository = database.getRepository(FreshDiscovery);
    for (let id = 1; id <= 45; id++) {
      const row = await add(id);
      await repository.update(row.id, {
        isAnimation: true,
        isDocumentary: id === 2,
      });
    }
    const oldSeries = await add(1, 'tv', 100);
    await repository.update(oldSeries.id, {
      isAnimation: true,
      isDocumentary: true,
    });
    await add(1, 'tv', 0.5, 'season:2');
    const nonAnimation = await add(90);
    await repository.update(nonAnimation.id, {
      isAnimation: false,
      isDocumentary: false,
    });
    await add(91); // Historical unknown remains visible in All.
    const documentary = await add(92);
    await repository.update(documentary.id, {
      isAnimation: false,
      isDocumentary: true,
    });
    await database.query(`INSERT INTO blocklist VALUES (3, 'movie')`);
    let largestBatch = 0;
    presentation = async (rows) => {
      largestBatch = Math.max(largestBatch, rows.length);
      return new Map(
        rows.map((row) => [
          freshPresentationKey(row),
          {
            id: row.tmdbId,
            genres: [{ id: 16, name: 'Animation' }],
            original_language: 'en',
            vote_average: row.tmdbId % 2 === 0 ? 9 : 7,
            vote_count: row.tmdbId,
          } as FreshProviderPresentation,
        ])
      );
    };
    const server = app();
    const get = (query: string) =>
      request(server)
        .get('/api/v1/fresh?' + query)
        .set('x-test-role', 'user');
    const sql: { query: string; parameters?: unknown[] }[] = [];
    mock.method(
      database.logger,
      'logQuery',
      (query: string, parameters?: unknown[]) => {
        sql.push({ query, parameters });
      }
    );
    const first = await get('category=animation');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.totalResults, 45);
    assert.equal(first.body.totalPages, 3);
    assert.equal(first.body.results[0].mediaType, 'tv');
    const selection = sql.find(
      (entry) =>
        entry.query.includes('LEFT JOIN "fresh_discovery" "anchor"') &&
        entry.query.includes('LIMIT 20')
    );
    assert.ok(selection, 'category query must retain native SQL LIMIT');
    const plan = await database.query(
      'EXPLAIN QUERY PLAN ' + selection.query,
      selection.parameters
    );
    const anchorSearch = plan.find((row: { detail: string }) =>
      categoryAnchorIndex(row.detail)
    );
    assert.ok(anchorSearch, JSON.stringify(plan));
    assert.deepEqual(
      await database.query(
        'SELECT name FROM pragma_index_info(?) ORDER BY seqno',
        [categoryAnchorIndex(anchorSearch.detail)]
      ),
      ['sourceKey', 'mediaType', 'tmdbId', 'eventKey'].map((name) => ({ name }))
    );
    const second = await get('category=animation&page=2');
    const third = await get('category=animation&page=3');
    const all = [
      ...first.body.results,
      ...second.body.results,
      ...third.body.results,
    ];
    assert.equal(all.length, 45);
    assert.equal(
      new Set(all.map((row) => `${row.mediaType}:${row.id}`)).size,
      45
    );
    assert.ok(!all.some((row) => row.id === 3));
    assert.equal(
      largestBatch,
      20,
      'plain category reads hydrate only the selected SQL page'
    );
    assert.equal((await get('category=documentary')).body.totalResults, 3);
    assert.equal(
      (await get('category=animation&mediaType=tv')).body.totalResults,
      1
    );
    assert.equal(
      (await get('category=documentary&mediaType=movie')).body.totalResults,
      2
    );
    assert.equal(
      (await get('mediaType=movie')).body.totalResults,
      47,
      'Movies still includes classified and unknown titles'
    );
    for (const sort of ['freshest', 'oldest', 'vote_average', 'vote_count']) {
      const response = await get(`category=animation&sort=${sort}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.totalResults, 45);
    }
    configured.minimumTmdbScore = 8;
    await seedQueryFacts();
    assert.equal((await get('category=animation')).body.totalResults, 22);
    configured.excludeGenreIds = [16];
    await seedQueryFacts();
    assert.equal((await get('category=animation')).body.totalResults, 0);
    assert.equal(
      (
        await repository.findOneByOrFail({ id: oldSeries.id })
      ).discoveredAt.getTime(),
      oldSeries.discoveredAt.getTime()
    );
  });

  it('rejects unsupported and repeated category values with HTTP 400', async () => {
    for (const query of [
      'category=other',
      'category=',
      'category=animation&category=documentary',
      'category[]=animation',
    ]) {
      const response = await request(app())
        .get('/api/v1/fresh?' + query)
        .set('x-test-role', 'user');
      assert.equal(response.status, 400, query);
    }
  });
  it('retains administrator-only read-only status retrieval and truthful unavailable responses', async () => {
    const statusRead = mock.method(freshService, 'status', async () => status);
    mock.method(freshService, 'sync', () =>
      assert.fail('status must not synchronize')
    );
    mock.method(freshService, 'filters', () =>
      assert.fail('status must not refresh connection/filter data')
    );
    mock.method(freshService, 'configure', () =>
      assert.fail('status must not change configuration')
    );
    const server = app();
    for (const role of [undefined, 'user']) {
      const call = request(server).get('/api/v1/settings/fresh/status');
      if (role) call.set('x-test-role', role);
      assert.equal((await call).status, 403);
    }
    assert.equal(statusRead.mock.calls.length, 0);
    const response = await request(server)
      .get('/api/v1/settings/fresh/status')
      .set('x-test-role', 'admin');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, status);
    assert.equal(statusRead.mock.calls.length, 1);
    statusRead.mock.mockImplementation(async () => {
      throw new Error('fixture database unavailable');
    });
    const failed = await request(server)
      .get('/api/v1/settings/fresh/status')
      .set('x-test-role', 'admin');
    assert.equal(failed.status, 503);
    assert.equal(failed.body.message, 'Fresh status temporarily unavailable.');
  });
  it('returns native typed media, availability and fallback titles through OpenAPI response validation', async () => {
    await add(1);
    const response = await request(app())
      .get('/api/v1/fresh')
      .set('x-test-role', 'user');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.totalResults, 1);
    assert.equal(response.body.results[0].title, 'Movie 1');
    assert.equal(
      response.body.results[0].mediaInfo.status,
      MediaStatus.AVAILABLE
    );
    assert.ok(response.body.results[0].freshFirstSeenAt);
  });
  it('deduplicates Series events before totals and pagination and preserves deterministic directions', async () => {
    await add(201, 'tv', 5);
    await add(201, 'tv', 1, 'season:2');
    for (let id = 1; id <= 21; id++) await add(id, 'movie', 2);
    await add(99, 'movie', 30);
    const first = await request(app())
      .get('/api/v1/fresh?page=1')
      .set('x-test-role', 'user');
    const second = await request(app())
      .get('/api/v1/fresh?page=2')
      .set('x-test-role', 'user');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.totalResults, 22);
    assert.equal(first.body.results[0].id, 201);
    assert.equal(first.body.results.length, 20);
    assert.equal(second.body.results.length, 2);
    assert.equal(
      new Set(
        [...first.body.results, ...second.body.results].map(
          (item: { id: number; mediaType: string }) =>
            item.mediaType + ':' + item.id
        )
      ).size,
      22
    );
    const oldest = await request(app())
      .get('/api/v1/fresh?sort=oldest&mediaType=tv')
      .set('x-test-role', 'user');
    assert.equal(oldest.body.totalResults, 1);
    assert.equal(oldest.body.results[0].id, 201);
  });
  it('does not expose the token or legacy administration and rejects obsolete settings', async () => {
    const response = await request(app())
      .get('/api/v1/settings/fresh')
      .set('x-test-role', 'admin');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.apiToken, undefined);
    assert.equal(response.body.mediaEligibilityDays, undefined);
    assert.throws(() =>
      mergeFreshSettingsUpdate(fixtureSettings, {
        ...fixtureSettings,
        mediaEligibilityDays: 90,
      })
    );
    const { apiToken, ...withoutToken } = fixtureSettings;
    assert.equal(apiToken, 'fixture-token');
    assert.equal(
      mergeFreshSettingsUpdate(fixtureSettings, {
        ...fixtureSettings,
        apiToken: '',
      }).apiToken,
      'fixture-token'
    );
    assert.equal(
      mergeFreshSettingsUpdate(fixtureSettings, withoutToken).apiToken,
      'fixture-token'
    );
    for (const route of ['candidates', 'diagnostics', 'rebuild', 'refresh']) {
      const res = await request(app())
        .get('/api/v1/settings/fresh/' + route)
        .set('x-test-role', 'admin');
      assert.equal(res.status, 404);
    }
  });
  it('excludes global typed Blocklist membership before totals, pages and metadata snapshots for every role', async () => {
    for (let id = 1; id <= 42; id++) await add(id);
    await add(1, 'tv');
    await add(1, 'tv', 2, 'season:2');
    await database.query(
      'INSERT INTO blocklist VALUES (1, ?), (2, ?), (3, ?)',
      ['movie', 'movie', 'movie']
    );
    let history = await database.getRepository(FreshDiscovery).find();
    const inspected = new Set<string>();
    presentation = async (rows) =>
      new Map(
        rows.map((row) => {
          inspected.add(freshPresentationKey(row));
          return [
            freshPresentationKey(row),
            {
              id: row.tmdbId,
              genres: [{ id: 18, name: 'Drama' }],
              original_language: 'en',
              vote_average: 8,
              vote_count: 100,
            } as FreshProviderPresentation,
          ];
        })
      );
    const server = app();
    for (const minimumTmdbScore of [0, 7]) {
      configured = { ...configured, minimumTmdbScore, minimumTmdbVotes: 100 };
      await seedQueryFacts();
      inspected.clear();
      history = await database.getRepository(FreshDiscovery).find();
      for (const role of ['admin', 'user']) {
        const get = (page: number) =>
          request(server)
            .get(`/api/v1/fresh?page=${page}&sort=vote_average`)
            .set('x-test-role', role);
        const first = await get(1);
        const second = await get(2);
        const beyond = await get(3);
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.equal(first.body.totalResults, 40);
        assert.equal(first.body.totalPages, 2);
        assert.equal(first.body.results.length, 20);
        assert.equal(second.body.results.length, 20);
        assert.equal(beyond.body.results.length, 0);
        assert.equal(beyond.body.totalResults, 40);
        const identities = new Set(
          [...first.body.results, ...second.body.results].map(
            (row) => `${row.mediaType}:${row.id}`
          )
        );
        assert.equal(identities.size, 40);
        assert.ok(identities.has('tv:1'));
        for (const id of [1, 2, 3]) {
          assert.ok(!identities.has(`movie:${id}`));
          assert.ok(!inspected.has(`movie:${id}`));
        }
      }
    }
    assert.deepEqual(
      await database.getRepository(FreshDiscovery).find(),
      history
    );
    assert.deepEqual(await database.query('SELECT * FROM fresh_work'), []);
    assert.deepEqual(
      await database.query('SELECT * FROM fresh_source_state'),
      []
    );
    // No optional Media row is needed, and ordinary subsequent reads see a
    // changed membership population even while a previous snapshot is cached.
    await database.query('INSERT INTO blocklist VALUES (1, ?)', ['tv']);
    const changed = await request(server)
      .get('/api/v1/fresh?sort=vote_average')
      .set('x-test-role', 'user');
    assert.equal(changed.body.totalResults, 39);
    const empty = await request(server)
      .get('/api/v1/fresh?mediaType=tv')
      .set('x-test-role', 'admin');
    assert.equal(empty.body.totalResults, 0);
    assert.equal(empty.body.totalPages, 0);
    assert.deepEqual(empty.body.results, []);
  });
  it('accepts 90, 91 and 365 days, rejects 366, and restores retained discoveries without changing history', async () => {
    for (const days of [90, 91, 365]) {
      const saved = mergeFreshSettingsUpdate(fixtureSettings, {
        ...fixtureSettings,
        freshVisibilityDays: days,
      });
      assert.equal(saved.freshVisibilityDays, days);
    }
    for (const days of [0, 366, 1.5])
      assert.throws(() =>
        mergeFreshSettingsUpdate(fixtureSettings, {
          ...fixtureSettings,
          freshVisibilityDays: days,
        })
      );
    await add(1, 'movie', 90.5);
    await add(2, 'movie', 364.999);
    await add(3, 'movie', 365.001);
    const history = await database.getRepository(FreshDiscovery).find();
    const server = app();
    for (const [days, count] of [
      [90, 0],
      [91, 1],
      [365, 2],
    ]) {
      configured.freshVisibilityDays = days;
      const response = await request(server)
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.totalResults, count);
    }
    assert.deepEqual(
      await database.getRepository(FreshDiscovery).find(),
      history
    );
  });
  it('filters the full Movie/Series population before totals and pagination without writing discoveries or clocks', async () => {
    for (let id = 1; id <= 45; id++) await add(id, 'movie', id <= 5 ? 1 : 2);
    await add(1, 'tv', 3);
    await add(1, 'tv', 4, 'season:2');
    await add(99, 'movie', 80);
    let before = await database
      .getRepository(FreshDiscovery)
      .find({ order: { id: 'ASC' } });
    let metadataCalls = 0;
    presentation = async (rows) => {
      metadataCalls++;
      assert.ok(rows.length <= 20);
      return new Map(
        rows.map((row) => [
          freshPresentationKey(row),
          {
            id: row.tmdbId,
            genres: [
              {
                id: row.tmdbId <= 5 && row.mediaType === 'movie' ? 16 : 18,
                name: 'Genre',
              },
            ],
            original_language: row.tmdbId === 6 ? 'hi' : 'en',
            vote_average: 7,
            vote_count: row.tmdbId === 7 ? 99 : 100,
          } as FreshProviderPresentation,
        ])
      );
    };
    configured = {
      ...configured,
      excludeGenreIds: [16],
      excludeOriginalLanguages: ['hi'],
      minimumTmdbScore: 7,
      minimumTmdbVotes: 100,
    };
    await seedQueryFacts();
    metadataCalls = 0;
    before = await database
      .getRepository(FreshDiscovery)
      .find({ order: { id: 'ASC' } });
    const server = app();
    const get = (query = '') =>
      request(server)
        .get('/api/v1/fresh' + query)
        .set('x-test-role', 'user');
    const first = await get();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.totalResults, 39);
    assert.equal(first.body.totalPages, 2);
    assert.equal(first.body.results.length, 20);
    assert.equal(first.body.results[0].id, 8);
    const second = await get('?page=2');
    assert.equal(second.body.results.length, 19);
    assert.equal(second.body.results.at(-1).mediaType, 'tv');
    assert.equal(metadataCalls, 2, 'only selected pages require presentation');
    assert.equal(
      new Set(
        [...first.body.results, ...second.body.results].map(
          (row) => row.mediaType + ':' + row.id
        )
      ).size,
      39
    );
    const oldest = await get('?sort=oldest');
    assert.equal(oldest.body.results[0].mediaType, 'tv');
    const tv = await get('?mediaType=tv');
    assert.equal(tv.body.totalResults, 1);
    assert.equal(tv.body.results[0].id, 1);
    configured = { ...fixtureSettings, minimumTmdbScore: 7 };
    await seedQueryFacts();
    before = await database
      .getRepository(FreshDiscovery)
      .find({ order: { id: 'ASC' } });
    const relaxed = await get();
    assert.equal(relaxed.body.totalResults, 46);
    assert.equal(
      relaxed.body.results[0].mediaInfo.status,
      MediaStatus.AVAILABLE
    );
    configured.freshVisibilityDays = 90;
    assert.equal(
      (await get()).body.totalResults,
      47,
      'expired discoveries can reappear without backfill'
    );
    assert.deepEqual(
      await database
        .getRepository(FreshDiscovery)
        .find({ order: { id: 'ASC' } }),
      before
    );
    assert.deepEqual(await database.query('SELECT * FROM fresh_work'), []);
    assert.deepEqual(
      await database.query('SELECT * FROM fresh_source_state'),
      []
    );
  });
  it('reports an entirely uninitialized feed while running and withholds unknowns after the job', async () => {
    await add(1);
    configured.minimumTmdbScore = 7;
    status.refreshing = true;
    const response = await request(app())
      .get('/api/v1/fresh')
      .set('x-test-role', 'user');
    assert.equal(response.status, 503);
    assert.equal(response.body.totalResults, undefined);
    assert.equal(response.headers['x-fresh-incomplete'], undefined);
    status.refreshing = false;
    const incomplete = await request(app())
      .get('/api/v1/fresh')
      .set('x-test-role', 'user');
    assert.equal(incomplete.status, 200);
    assert.equal(incomplete.body.totalResults, 0);
    assert.equal(incomplete.headers['x-fresh-incomplete'], undefined);
  });
  it('excludes confirmed off-page absence without losing stable totals, pages or typed identities', async () => {
    const suspect = 1828781;
    for (let index = 1; index <= 25; index++)
      await add(index === 22 ? suspect : index, 'movie', index / 100);
    await add(suspect, 'tv', 0.26);
    configured.minimumTmdbScore = 7;
    permanentlyUnavailable.add(`movie:${suspect}`);
    presentation = async (rows) =>
      new Map(
        rows
          .filter(
            (row) => !(row.mediaType === 'movie' && row.tmdbId === suspect)
          )
          .map((row) => [
            freshPresentationKey(row),
            {
              id: row.tmdbId,
              vote_average: 8,
              vote_count: 100,
            } as FreshProviderPresentation,
          ])
      );
    await seedQueryFacts();
    const server = app();
    const get = (query = '') =>
      request(server)
        .get('/api/v1/fresh' + query)
        .set('x-test-role', 'user');
    const first = await get('?mediaType=movie');
    const second = await get('?mediaType=movie&page=2');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.totalResults, 24);
    assert.equal(first.body.totalPages, 2);
    assert.equal(first.body.results.length, 20);
    assert.equal(second.body.totalResults, 24);
    assert.equal(second.body.results.length, 4);
    const ids = [...first.body.results, ...second.body.results].map(
      (row) => row.id
    );
    assert.equal(new Set(ids).size, 24);
    assert.ok(!ids.includes(suspect));
    const sorted = await get('?mediaType=movie&sort=vote_count');
    assert.equal(sorted.status, 200);
    assert.equal(sorted.body.totalResults, 24);
    assert.deepEqual(
      sorted.body.results.map((row: { id: number }) => row.id),
      ids.slice(0, 20)
    );
    const series = await get('?mediaType=tv');
    assert.equal(series.status, 200);
    assert.equal(series.body.totalResults, 1);
    assert.equal(series.body.results[0].id, suspect);
    configured.minimumTmdbScore = 9;
    await seedQueryFacts();
    const empty = await get('?mediaType=movie');
    assert.equal(empty.status, 200);
    assert.equal(empty.body.totalResults, 0);
    assert.equal(empty.body.totalPages, 0);
    configured = { ...fixtureSettings };
    const unfiltered = await get('?mediaType=movie');
    assert.equal(unfiltered.status, 200);
    assert.equal(unfiltered.body.totalResults, 25);
  });
  it('uses the real outcome resolver to exclude only a confirmed TMDb detail 404', async () => {
    for (let index = 1; index <= 25; index++)
      await add(index === 22 ? 1828781 : index, 'movie', index / 100);
    configured.minimumTmdbScore = 7;
    let lookups = 0;
    const provider = {
      getMovie: async ({ movieId }: { movieId: number }) => {
        lookups++;
        if (movieId === 1828781) {
          const config = {
            url: '/movie/1828781',
            headers: {},
          } as InternalAxiosRequestConfig;
          const response = {
            status: 404,
            statusText: 'Not Found',
            data: { success: false, status_code: 34 },
            headers: {},
            config,
          } as AxiosResponse;
          throw new Error('TMDb movie detail failed', {
            cause: new AxiosError(
              'not found',
              undefined,
              config,
              undefined,
              response
            ),
          });
        }
        return { id: movieId, vote_average: 8 } as never;
      },
      getTvShow: async () => {
        throw new Error('unexpected TV lookup');
      },
    };
    const negatives = new FreshPermanentAbsenceCache();
    await seedQueryFacts((rows) =>
      resolveFreshPresentationOutcomes(rows, 'en', provider, negatives)
    );
    assert.equal(
      lookups,
      25,
      'the isolated backfill resolved all fixture identities'
    );
    const server = app((rows, locale) =>
      resolveFreshPresentationOutcomes(rows, locale, provider, negatives)
    );
    const get = (query = '') =>
      request(server)
        .get('/api/v1/fresh' + query)
        .set('x-test-role', 'user');
    const first = await get('?mediaType=movie');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.totalResults, 24);
    assert.equal(first.body.totalPages, 2);
    assert.equal(lookups, 45, 'only the first selected page was enriched');
    const second = await get('?mediaType=movie&page=2');
    assert.equal(second.status, 200);
    assert.equal(second.body.results.length, 4);
    assert.equal(lookups, 49, 'the second selected page was enriched');
  });
  it('sorts complete metadata by rating/votes, known values first, with First Seen and typed identity ties', async () => {
    const metrics = new Map<string, Partial<FreshProviderPresentation>>([
      ['movie:1', { vote_average: 8, vote_count: 100 }],
      ['movie:2', { vote_average: 8, vote_count: 100 }],
      ['movie:3', { vote_average: 8, vote_count: 100 }],
      ['tv:2', { vote_average: 8, vote_count: 100 }],
      ['movie:4', { vote_average: 9, vote_count: 10 }],
      ['movie:5', { vote_average: 7, vote_count: 1000 }],
      ['movie:6', { vote_average: 0, vote_count: 0 }],
      ['movie:7', {}],
      ['movie:8', { vote_average: -1, vote_count: -1 }],
      ['movie:9', { vote_average: 11, vote_count: 1.5 }],
    ]);
    await add(1, 'movie', 3);
    for (let id = 2; id <= 9; id++)
      await add(id, 'movie', id === 4 || id === 5 ? 2 : 1);
    await add(2, 'tv', 1);
    let before = await database
      .getRepository(FreshDiscovery)
      .find({ order: { id: 'ASC' } });
    let calls = 0;
    presentation = async (rows) => {
      calls++;
      return new Map(
        rows.map((row) => [
          freshPresentationKey(row),
          {
            id: row.tmdbId,
            genres: [{ id: row.tmdbId === 4 ? 16 : 18, name: 'Genre' }],
            original_language: row.tmdbId === 5 ? 'hi' : 'en',
            ...metrics.get(freshPresentationKey(row)),
          } as FreshProviderPresentation,
        ])
      );
    };
    await seedQueryFacts();
    calls = 0;
    before = await database
      .getRepository(FreshDiscovery)
      .find({ order: { id: 'ASC' } });
    const server = app();
    const get = async (sort: string) => {
      const response = await request(server)
        .get('/api/v1/fresh?sort=' + sort)
        .set('x-test-role', 'user');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    const ids = (body: { results: { mediaType: string; id: number }[] }) =>
      body.results.map((row) => `${row.mediaType}:${row.id}`);
    assert.deepEqual(ids(await get('vote_average')), [
      'movie:4',
      'movie:2',
      'movie:3',
      'tv:2',
      'movie:1',
      'movie:5',
      'movie:6',
      'movie:7',
      'movie:8',
      'movie:9',
    ]);
    assert.deepEqual(ids(await get('vote_count')), [
      'movie:5',
      'movie:2',
      'movie:3',
      'tv:2',
      'movie:1',
      'movie:4',
      'movie:6',
      'movie:7',
      'movie:8',
      'movie:9',
    ]);
    assert.equal(calls, 2, 'each selected page is enriched independently');
    configured = {
      ...configured,
      excludeGenreIds: [16],
      excludeOriginalLanguages: ['hi'],
      minimumTmdbScore: 7,
    };
    await seedQueryFacts();
    const incomplete = await request(server)
      .get('/api/v1/fresh?sort=vote_average')
      .set('x-test-role', 'user');
    assert.equal(incomplete.status, 200);
    assert.equal(incomplete.headers['x-fresh-incomplete'], undefined);
    assert.equal(incomplete.body.totalResults, 4);
    for (const id of [7, 8, 9])
      metrics.set(`movie:${id}`, { vote_average: 1, vote_count: 1 });
    await seedQueryFacts();
    calls = 0;
    before = await database
      .getRepository(FreshDiscovery)
      .find({ order: { id: 'ASC' } });
    for (const sort of ['vote_average', 'vote_count']) {
      const filtered = await get(sort);
      assert.equal(filtered.totalResults, 4);
      assert.deepEqual(ids(filtered), [
        'movie:2',
        'movie:3',
        'tv:2',
        'movie:1',
      ]);
    }
    assert.equal(
      calls,
      2,
      'each filtered selected page is enriched independently'
    );
    assert.deepEqual(
      await database
        .getRepository(FreshDiscovery)
        .find({ order: { id: 'ASC' } }),
      before
    );
    await add(10, 'movie', 1);
    metrics.set('movie:10', { vote_average: 10, vote_count: 9999 });
    await seedQueryFacts();
    calls = 0;
    assert.equal((await get('vote_count')).results[0].id, 10);
    assert.equal(
      calls,
      1,
      'new eligible discovery appears in the selected page'
    );
  });
  it('filters and metric-sorts before pagination with accurate totals, unique pages and Movie/Series selection', async () => {
    for (let id = 1; id <= 45; id++) await add(id);
    await add(101, 'tv', 2);
    await add(101, 'tv', 3, 'season:2');
    await add(999, 'movie', 80);
    configured.excludeGenreIds = [16];
    let calls = 0;
    presentation = async (rows) => {
      calls++;
      assert.ok(rows.length <= 20);
      return new Map(
        rows.map((row) => [
          freshPresentationKey(row),
          {
            id: row.tmdbId,
            genres: [{ id: row.tmdbId <= 5 ? 16 : 18, name: 'Genre' }],
            original_language: 'en',
            vote_average:
              row.mediaType === 'tv'
                ? 8
                : row.tmdbId > 40
                  ? 9
                  : row.tmdbId > 20
                    ? 5
                    : 1,
            vote_count: row.tmdbId * 100,
          } as FreshProviderPresentation,
        ])
      );
    };
    await seedQueryFacts();
    calls = 0;
    const before = await database
      .getRepository(FreshDiscovery)
      .find({ order: { id: 'ASC' } });
    const server = app();
    const get = async (query: string) => {
      const response = await request(server)
        .get('/api/v1/fresh?' + query)
        .set('x-test-role', 'user');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    for (const sort of ['vote_average', 'vote_count']) {
      const pages = [];
      for (let page = 1; page <= 3; page++) {
        const body = await get(`sort=${sort}&page=${page}`);
        assert.equal(body.totalResults, 41);
        assert.equal(body.totalPages, 3);
        assert.equal(body.results.length, page === 3 ? 1 : 20);
        pages.push(...body.results);
      }
      assert.equal(
        new Set(pages.map((row) => `${row.mediaType}:${row.id}`)).size,
        41
      );
      const expected =
        sort === 'vote_average'
          ? [
              41,
              42,
              43,
              44,
              45,
              101,
              ...Array.from({ length: 20 }, (_, i) => i + 21),
              ...Array.from({ length: 15 }, (_, i) => i + 6),
            ]
          : [101, ...Array.from({ length: 40 }, (_, i) => 45 - i)];
      assert.deepEqual(
        pages.map((row) => row.id),
        expected
      );
    }
    assert.equal(calls, 6, 'each selected page is enriched independently');
    const defaults = await get('');
    assert.deepEqual(
      defaults.results.map((row: { id: number }) => row.id),
      Array.from({ length: 20 }, (_, i) => i + 6)
    );
    assert.equal(calls, 7, 'First Seen enriches only its selected page');
    const movie = await get('sort=vote_count&mediaType=movie');
    assert.equal(movie.totalResults, 40);
    assert.equal(movie.results[0].id, 45);
    const tv = await get('sort=vote_average&mediaType=tv');
    assert.equal(tv.totalResults, 1);
    assert.equal(tv.results[0].id, 101);
    assert.deepEqual(
      await database
        .getRepository(FreshDiscovery)
        .find({ order: { id: 'ASC' } }),
      before
    );
    assert.deepEqual(await database.query('SELECT * FROM fresh_work'), []);
    assert.deepEqual(
      await database.query('SELECT * FROM fresh_source_state'),
      []
    );
  });
  it('keeps eligible rows visible when optional presentation is unavailable', async () => {
    await add(1);
    await add(2, 'tv', 2);
    let calls = 0;
    presentation = async () => {
      calls++;
      return new Map();
    };
    const server = app();
    const get = (sort = '') =>
      request(server)
        .get('/api/v1/fresh' + (sort ? '?sort=' + sort : ''))
        .set('x-test-role', 'user');
    const defaults = await get();
    const explicit = await get('freshest');
    assert.equal(defaults.status, 200);
    assert.deepEqual(defaults.body, explicit.body);
    for (const sort of ['vote_average', 'vote_count']) {
      assert.equal((await get(sort)).status, 200);
      presentation = async () => {
        calls++;
        throw new Error('fixture provider unavailable');
      };
      const failed = await get(sort);
      assert.equal(failed.status, 200);
      assert.equal(failed.body.totalResults, 2);
      presentation = async () => {
        calls++;
        return new Map();
      };
    }
    assert.ok(calls >= 6);
    const invalid = await get('popularity');
    assert.equal(
      invalid.status,
      400,
      'OpenAPI validates the exact new sort contract'
    );
  });
  it('supports metric sorts above the former snapshot limit without a metadata sweep', async () => {
    let calls = 0;
    presentation = async () => {
      calls++;
      return new Map();
    };
    for (let offset = 0; offset < 5001; offset += 250) {
      await database.getRepository(FreshDiscovery).insert(
        Array.from({ length: Math.min(250, 5001 - offset) }, (_, i) => ({
          sourceKey: freshSourceKey(fixtureSettings),
          mediaType: 'movie' as const,
          tmdbId: offset + i + 1,
          eventKey: 'movie',
          title: 'Fixture',
          discoveredAt: new Date(referenceNow - 86400000),
          visibleUntil: new Date(referenceNow + 86400000),
        }))
      );
    }
    const server = app();
    for (const sort of ['vote_average', 'vote_count']) {
      const response = await request(server)
        .get('/api/v1/fresh?sort=' + sort)
        .set('x-test-role', 'user');
      assert.equal(response.status, 200);
      assert.equal(response.body.totalResults, 5001);
      assert.equal(response.body.results.length, 20);
    }
    assert.equal(
      calls,
      2,
      'each selected page is enriched rather than the whole population'
    );
  });
  it('does not expose a false empty feed or false absence during a filter transition', async () => {
    await add(1);
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    const hold = new Promise<void>((resolve) => (release = resolve));
    const transition = runFreshFilterTransition(async (guardReads) => {
      guardReads();
      started();
      await hold;
    });
    await entered;
    try {
      const feed = await request(app())
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(feed.status, 503);
      const membership = await getFreshMembership(
        [{ mediaType: 'movie', tmdbId: 1 }],
        'en',
        { database, settings: configured }
      );
      assert.deepEqual([...membership.values()], ['unknown']);
      configured = { ...configured, enabled: false };
      const disabledFeed = await request(app())
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(disabledFeed.status, 200);
      const disabledMembership = await getFreshMembership(
        [{ mediaType: 'movie', tmdbId: 1 }],
        'en',
        { database, settings: configured }
      );
      assert.deepEqual([...disabledMembership.values()], ['absent']);
    } finally {
      release();
      await transition;
    }
  });
  it('keeps Fresh readable during an unrelated settings save', async () => {
    const applicationSettings = getSettings();
    const previous = applicationSettings.fresh;
    applicationSettings.fresh = { ...fixtureSettings };
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    const hold = new Promise<void>((resolve) => (release = resolve));
    mock.method(applicationSettings, 'save', async () => {
      started();
      await hold;
    });
    mock.method(freshService, 'configure', () => undefined);
    try {
      await add(1);
      const server = app();
      const save = request(server)
        .put('/api/v1/settings/fresh')
        .set('x-test-role', 'admin')
        .send({ ...fixtureSettings, cachedFilterName: 'Updated name' })
        .then((response) => response);
      await entered;
      const feed = await request(server)
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(feed.status, 200);
      assert.equal(feed.body.totalResults, 1);
      release();
      assert.equal((await save).status, 200);
    } finally {
      release();
      applicationSettings.fresh = previous;
    }
  });
  it('guards reads while an administrator changes the active source', async () => {
    const applicationSettings = getSettings();
    const previous = applicationSettings.fresh;
    applicationSettings.fresh = { ...fixtureSettings };
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    const hold = new Promise<void>((resolve) => (release = resolve));
    mock.method(applicationSettings, 'save', async () => {
      started();
      await hold;
    });
    mock.method(freshService, 'configure', () => undefined);
    try {
      const server = app();
      const save = request(server)
        .put('/api/v1/settings/fresh')
        .set('x-test-role', 'admin')
        .send({ ...fixtureSettings, filterId: 8 })
        .then((response) => response);
      await entered;
      const feed = await request(server)
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(feed.status, 503);
      release();
      assert.equal((await save).status, 200);
      assert.equal(applicationSettings.fresh.filterId, 8);
    } finally {
      release();
      applicationSettings.fresh = previous;
    }
  });
  it('immediately reclassifies the feed after an admin changes and restores a filter', async () => {
    const applicationSettings = getSettings();
    const previous = applicationSettings.fresh;
    applicationSettings.fresh = { ...fixtureSettings };
    mock.method(applicationSettings, 'save', async () => undefined);
    mock.method(freshService, 'configure', () => undefined);
    try {
      const first = await add(1);
      const second = await add(2);
      await database.getRepository(FreshDiscovery).update(first.id, {
        genreIds: [16],
        originalLanguage: 'en',
        voteAverage: 4,
        voteCount: 50,
      });
      await database.getRepository(FreshDiscovery).update(second.id, {
        genreIds: [35],
        originalLanguage: 'fr',
        voteAverage: 8,
        voteCount: 200,
      });
      const server = app();
      for (const [filters, expected] of [
        [{ excludeGenreIds: [16] }, 1],
        [{ excludeGenreIds: [] }, 2],
        [{ excludeOriginalLanguages: ['fr'] }, 1],
        [{ minimumTmdbScore: 6 }, 1],
        [{ minimumTmdbScore: 9 }, 0],
        [{ minimumTmdbVotes: 100 }, 1],
        [{ minimumTmdbVotes: 0 }, 2],
        [{ excludeGenreIds: [16], excludeOriginalLanguages: ['fr'] }, 0],
      ] as const) {
        const response = await request(server)
          .put('/api/v1/settings/fresh')
          .set('x-test-role', 'admin')
          .send(
            Object.assign(
              {},
              fixtureSettings,
              {
                excludeGenreIds: [],
                excludeOriginalLanguages: [],
                minimumTmdbScore: 0,
                minimumTmdbVotes: 0,
              },
              filters
            )
          );
        assert.equal(response.status, 200, JSON.stringify(response.body));
        configured = applicationSettings.fresh;
        const feed = await request(server)
          .get('/api/v1/fresh')
          .set('x-test-role', 'user');
        assert.equal(feed.status, 200);
        assert.equal(feed.body.totalResults, expected);
        const includedView = await request(server)
          .get('/api/v1/fresh?visibility=included')
          .set('x-test-role', 'admin');
        const excludedView = await request(server)
          .get('/api/v1/fresh?visibility=excluded')
          .set('x-test-role', 'admin');
        const unknownView = await request(server)
          .get('/api/v1/fresh?visibility=unknown')
          .set('x-test-role', 'admin');
        const allView = await request(server)
          .get('/api/v1/fresh?visibility=all')
          .set('x-test-role', 'admin');
        assert.equal(includedView.body.totalResults, expected);
        assert.equal(excludedView.body.totalResults, 2 - expected);
        assert.equal(unknownView.body.totalResults, 0);
        assert.equal(allView.body.totalResults, 2);
        assert.deepEqual(
          [...includedView.body.results, ...excludedView.body.results]
            .map((item: { id: number }) => item.id)
            .sort(),
          [1, 2]
        );
        const membership = await getFreshMembership(
          [
            { mediaType: 'movie', tmdbId: 1 },
            { mediaType: 'movie', tmdbId: 2 },
          ],
          'en',
          { database, settings: configured }
        );
        assert.equal(
          [...membership.values()].filter((value) => value === 'member').length,
          expected
        );
      }
    } finally {
      applicationSettings.fresh = previous;
    }
  });
  it('reports an incomplete saved transition and recovers through the existing worker', async () => {
    const applicationSettings = getSettings();
    const previous = applicationSettings.fresh;
    applicationSettings.fresh = { ...fixtureSettings };
    mock.method(applicationSettings, 'save', async () => undefined);
    mock.method(freshService, 'configure', () => undefined);
    const next = { ...fixtureSettings, excludeGenreIds: [16] };
    const identity = `${freshSourceKey(next)}:${freshContentFilterFingerprint(next)}`;
    try {
      const row = await add(1);
      await database.getRepository(FreshDiscovery).update(row.id, {
        genreIds: [],
        metadataUpdatedAt: new Date(),
      });
      const server = app();
      const failure = mock.method(database, 'getRepository', () => {
        throw new Error('injected database failure');
      });
      const response = await request(server)
        .put('/api/v1/settings/fresh')
        .set('x-test-role', 'admin')
        .send(next);
      failure.mock.restore();
      assert.equal(response.status, 503);
      assert.deepEqual(applicationSettings.fresh.excludeGenreIds, [16]);
      configured = applicationSettings.fresh;
      assert.equal(
        (await request(server).get('/api/v1/fresh').set('x-test-role', 'user'))
          .status,
        503
      );
      let providerCalls = 0;
      const service = new FreshService(
        {
          run: async (settings) => {
            await refreshFreshQueryFacts({
              database,
              settings,
              now: new Date(),
              provider: {
                getMediaSummary: async () => {
                  providerCalls++;
                  throw new Error('unexpected provider call');
                },
              },
            });
            return {
              sourceFailed: false,
              backfillComplete: true,
              cancelled: false,
            } as never;
          },
          cancel: () => undefined,
        },
        database
      );
      service.configure(next);
      await service.sync();
      assert.equal(providerCalls, 0);
      const feed = await request(server)
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(feed.status, 200);
      assert.equal(feed.body.totalResults, 1);
    } finally {
      clearFreshFilterIncomplete(identity);
      applicationSettings.fresh = previous;
    }
  });
  it('serializes overlapping administrative filter saves without losing the later configuration', async () => {
    const applicationSettings = getSettings();
    const previous = applicationSettings.fresh;
    applicationSettings.fresh = { ...fixtureSettings };
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    const hold = new Promise<void>((resolve) => (release = resolve));
    let saves = 0;
    mock.method(applicationSettings, 'save', async () => {
      if (++saves === 1) {
        started();
        await hold;
      }
    });
    mock.method(freshService, 'configure', () => undefined);
    try {
      const row = await add(1);
      await database
        .getRepository(FreshDiscovery)
        .update(row.id, { genreIds: [35] });
      const server = app();
      const first = request(server)
        .put('/api/v1/settings/fresh')
        .set('x-test-role', 'admin')
        .send({ ...fixtureSettings, excludeGenreIds: [16] })
        .then((response) => response);
      await entered;
      const second = request(server)
        .put('/api/v1/settings/fresh')
        .set('x-test-role', 'admin')
        .send({ ...fixtureSettings, excludeGenreIds: [35] })
        .then((response) => response);
      release();
      const results = await Promise.all([first, second]);
      assert.deepEqual(
        results.map((response) => response.status),
        [200, 200]
      );
      assert.deepEqual(applicationSettings.fresh.excludeGenreIds, [35]);
      configured = applicationSettings.fresh;
      const feed = await request(server)
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(feed.status, 200);
      assert.equal(feed.body.totalResults, 0);
    } finally {
      release();
      applicationSettings.fresh = previous;
    }
  });
  it('immediately reclassifies a production-shaped active catalog using local facts', async () => {
    const applicationSettings = getSettings();
    const previous = applicationSettings.fresh;
    applicationSettings.fresh = { ...fixtureSettings };
    mock.method(applicationSettings, 'save', async () => undefined);
    mock.method(freshService, 'configure', () => undefined);
    let synchronizationCalls = 0;
    mock.method(freshService, 'sync', async () => {
      synchronizationCalls++;
    });
    try {
      const now = new Date(referenceNow);
      const anchors = Array.from({ length: 834 }, (_, index) => {
        const movie = index < 634;
        return {
          sourceKey: freshSourceKey(fixtureSettings),
          mediaType: movie ? ('movie' as const) : ('tv' as const),
          tmdbId: movie ? index + 1 : index - 633,
          eventKey: movie ? 'movie' : 'series',
          title: 'Synthetic fixture',
          discoveredAt: now,
          visibleUntil: now,
          genreIds: index === 833 ? null : index >= 728 ? [16] : [],
        };
      });
      const seasons = Array.from({ length: 233 }, (_, index) => ({
        sourceKey: freshSourceKey(fixtureSettings),
        mediaType: 'tv' as const,
        tmdbId: (index % 200) + 1,
        eventKey: `season:${Math.floor(index / 200) + 1}`,
        title: 'Synthetic season',
        discoveredAt: now,
        visibleUntil: now,
      }));
      const rows = [...anchors, ...seasons];
      for (let offset = 0; offset < rows.length; offset += 200)
        await database
          .getRepository(FreshDiscovery)
          .insert(rows.slice(offset, offset + 200));
      const server = app();
      const start = performance.now();
      const response = await request(server)
        .put('/api/v1/settings/fresh')
        .set('x-test-role', 'admin')
        .send({ ...fixtureSettings, excludeGenreIds: [16] });
      const elapsedMs = performance.now() - start;
      assert.equal(response.status, 200, JSON.stringify(response.body));
      configured = applicationSettings.fresh;
      const feed = await request(server)
        .get('/api/v1/fresh')
        .set('x-test-role', 'user');
      assert.equal(feed.status, 200);
      assert.equal(feed.body.totalResults, 728);
      for (const [visibility, expected] of [
        ['included', 728],
        ['excluded', 105],
        ['unknown', 1],
        ['all', 834],
      ] as const) {
        const view = await request(server)
          .get(`/api/v1/fresh?visibility=${visibility}`)
          .set('x-test-role', 'admin');
        assert.equal(view.status, 200, JSON.stringify(view.body));
        assert.equal(view.body.status.itemCount, expected, visibility);
        assert.equal(view.body.totalResults, expected, visibility);
        assert.equal(view.body.results.length, Math.min(20, expected));
      }
      assert.equal(synchronizationCalls, 0);
      process.stdout.write(
        JSON.stringify({
          fixture: 'settings-save-834',
          elapsedMs,
          synchronizationCalls,
        }) + '\n'
      );
    } finally {
      applicationSettings.fresh = previous;
    }
  });
  it('validates content settings through the HTTP contract without configuring synchronization', async () => {
    for (const invalid of [
      { minimumTmdbScore: -1 },
      { minimumTmdbScore: 11 },
      { minimumTmdbVotes: 1.5 },
      { minimumTmdbVotes: -1 },
      { excludeOriginalLanguages: ['Hindi'] },
      { excludeGenreIds: [-1] },
      { freshVisibilityDays: 366 },
    ]) {
      const response = await request(app())
        .put('/api/v1/settings/fresh')
        .set('x-test-role', 'admin')
        .send({ ...fixtureSettings, ...invalid });
      assert.equal(response.status, 400, JSON.stringify(response.body));
    }
    const saved = {
      ...fixtureSettings,
      excludeGenreIds: [16],
      excludeOriginalLanguages: ['hi'],
      minimumTmdbScore: 7,
      minimumTmdbVotes: 0,
    };
    assert.deepEqual(mergeFreshSettingsUpdate(saved, fixtureSettings), saved);
  });
  it('restores in-memory settings when persistence fails without enabling the service', async () => {
    const settings = getSettings();
    const previous = { ...settings.fresh };
    mock.method(settings, 'save', async () => {
      throw new Error('fixture persistence failure');
    });
    const response = await request(app())
      .put('/api/v1/settings/fresh')
      .set('x-test-role', 'admin')
      .send(fixtureSettings);
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.deepEqual(settings.fresh, previous);
  });
});
