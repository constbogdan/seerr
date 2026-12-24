import FreshDiscovery from '@server/entity/FreshDiscovery';
import { getFreshMembership } from '@server/lib/fresh/membership';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { freshPresentationKey } from '@server/lib/fresh/presentation';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import { refreshFreshQueryFacts } from '@server/lib/fresh/queryFactsRefresh';
import { createFreshRoutes } from '@server/routes/fresh';
import {
  createFixtureDatabase,
  fixtureSettings,
} from '@server/test/freshFixtures';
import { FreshFilterSnapshots } from '@server/test/freshLegacySnapshot';
import express from 'express';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import request from 'supertest';

it('bounds selected-page presentation and 100-key membership for 700 active titles and handles more than 5000', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const fingerprint = freshContentFilterFingerprint(settings);
  const sourceKey = freshSourceKey(settings);
  let baselineCalls = 0;
  let pageCalls = 0;
  let membershipCalls = 0;
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar, UNIQUE ("tmdbId", "mediaType"))'
    );
    const repository = database.getRepository(FreshDiscovery);
    const add = async (start: number, end: number) => {
      for (let first = start; first <= end; first += 40) {
        const rows = Array.from(
          { length: Math.min(40, end - first + 1) },
          (_, offset) =>
            new FreshDiscovery({
              sourceKey,
              mediaType: 'movie',
              tmdbId: first + offset,
              eventKey: 'movie',
              title: `Fixture ${first + offset}`,
              discoveredAt: new Date(now.getTime() - 3600000),
              visibleUntil: now,
              genreIds: [],
              originalLanguage: 'en',
              voteAverage: 7,
              voteCount: 100,
              metadataUpdatedAt: now,
              matchesContentFilters: true,
              contentFilterFingerprint: fingerprint,
            })
        );
        await repository.insert(rows);
      }
    };
    await add(1, 700);
    const population = Array.from({ length: 700 }, (_, i) => ({
      mediaType: 'movie' as const,
      tmdbId: i + 1,
      discoveredAt: now,
    }));
    const startBaseline = performance.now();
    await new FreshFilterSnapshots().evaluate(
      population,
      settings,
      'en',
      async (rows) => {
        baselineCalls++;
        return {
          presentations: new Map(
            rows.map((row) => [
              freshPresentationKey(row),
              { id: row.tmdbId, vote_count: 100 } as never,
            ])
          ),
          permanentlyUnavailable: new Set(),
        };
      }
    );
    const baselineMs = performance.now() - startBaseline;
    const app = express();
    app.use((req, _res, next) => {
      req.user = {
        id: 1,
        hasPermission: () => true,
      } as unknown as Express.Request['user'];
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
          pendingWork: 0,
        }),
        presentation: async (rows) => {
          pageCalls++;
          assert.ok(rows.length <= 20);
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
    let queries = 0;
    const sqlStatements: { sql: string; parameters?: unknown[] }[] = [];
    database.logger.logQuery = (sql, parameters) => {
      queries++;
      sqlStatements.push({ sql, parameters });
    };
    const startPage = performance.now();
    const page = await request(app).get('/fresh?sort=vote_count');
    const pageMs = performance.now() - startPage;
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.totalResults, 700);
    assert.equal(page.body.results.length, 20);
    assert.equal(baselineCalls, 35);
    assert.equal(pageCalls, 1);
    const pageQueries = queries;
    const pageQuery = sqlStatements.find(
      ({ sql }) => sql.includes('LIMIT 20') && sql.includes('fresh_discovery')
    );
    assert.ok(pageQuery);
    const queryPlan = await database.query(
      'EXPLAIN QUERY PLAN ' + pageQuery.sql,
      pageQuery.parameters
    );
    assert.ok(
      queryPlan.some((row: { detail: string }) =>
        row.detail.includes('IDX_fresh_discovery_feed')
      ),
      JSON.stringify(queryPlan)
    );
    await repository.update(
      { tmdbId: 700 },
      { contentFilterFingerprint: null }
    );
    const partial = await request(app).get('/fresh?sort=vote_count');
    assert.equal(partial.status, 200);
    assert.equal(partial.body.totalResults, 699);
    assert.equal(partial.body.results.length, 20);
    assert.equal(partial.headers['x-fresh-incomplete'], undefined);
    await repository.update(
      { tmdbId: 700 },
      { contentFilterFingerprint: fingerprint }
    );
    queries = 0;
    const membership = await getFreshMembership(
      population.slice(0, 100),
      'en',
      {
        database,
        settings,
        now,
        present: async () => {
          membershipCalls++;
          return {
            presentations: new Map(),
            permanentlyUnavailable: new Set(),
          };
        },
      }
    );
    assert.equal(
      [...membership.values()].filter((value) => value === 'member').length,
      100
    );
    assert.equal(membershipCalls, 0);
    const membershipQueries = queries;
    let refreshCalls = 0;
    const refreshProvider = {
      getMediaSummary: async () => {
        refreshCalls++;
        throw new Error('unexpected provider call');
      },
    };
    queries = 0;
    const startedRecalculation = performance.now();
    const recalculation = await refreshFreshQueryFacts({
      database,
      settings: { ...settings, minimumTmdbVotes: 101 },
      provider: refreshProvider,
      now,
    });
    const recalculationMs = performance.now() - startedRecalculation;
    const recalculationQueries = queries;
    assert.equal(recalculation.recalculated, 700);
    assert.equal(refreshCalls, 0);
    await refreshFreshQueryFacts({
      database,
      settings,
      provider: refreshProvider,
      now,
    });
    await repository
      .createQueryBuilder()
      .update()
      .set({ metadataUpdatedAt: null })
      .where('tmdbId <= :last', { last: 20 })
      .execute();
    let backgroundCalls = 0;
    const backgroundStarted = performance.now();
    const background = await refreshFreshQueryFacts({
      database,
      settings,
      now,
      provider: {
        getMediaSummary: async (_type, id, _signal, _locale, onObservation) => {
          backgroundCalls++;
          onObservation?.(now.getTime());
          return {
            id,
            title: `Fixture ${id}`,
            genres: [],
            original_language: 'en',
            vote_average: 7,
            vote_count: 100,
          } as never;
        },
      },
    });
    const backgroundMs = performance.now() - backgroundStarted;
    assert.equal(background.refreshed, 20);
    assert.equal(backgroundCalls, 20);
    await add(701, 5001);
    const large = await request(app).get('/fresh?sort=vote_count');
    assert.equal(large.status, 200, JSON.stringify(large.body));
    assert.equal(large.body.totalResults, 5001);
    assert.equal(large.body.results.length, 20);
    const adminStarted = performance.now();
    const all = await request(app).get('/fresh?visibility=all&sort=vote_count');
    const adminAllMs = performance.now() - adminStarted;
    assert.equal(all.status, 200);
    assert.equal(all.body.totalResults, 5001);
    assert.equal(all.body.results.length, 20);
    const excluded = await request(app).get('/fresh?visibility=excluded');
    const unknown = await request(app).get('/fresh?visibility=unknown');
    assert.equal(excluded.body.totalResults, 0);
    assert.equal(unknown.body.totalResults, 0);
    process.stdout.write(
      JSON.stringify({
        baselineCandidates: 700,
        baselineBatches: baselineCalls,
        baselineMs,
        pageCandidates: 20,
        pageQueries,
        pageMs,
        membershipQueries,
        membershipProviderCalls: membershipCalls,
        recalculated: recalculation.recalculated,
        recalculationMs,
        recalculationQueries,
        recalculationProviderCalls: refreshCalls,
        backgroundCalls,
        backgroundMs,
        largePopulation: 5001,
        adminAllMs,
        queryPlan: queryPlan.map((row: { detail: string }) => row.detail),
      }) + '\n'
    );
  } finally {
    await database.destroy();
  }
});
