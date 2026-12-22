import FreshDiscovery from '@server/entity/FreshDiscovery';
import FreshSourceState from '@server/entity/FreshSourceState';
import FreshWork from '@server/entity/FreshWork';
import { FreshEngine } from '@server/lib/fresh/engine';
import logger from '@server/logger';
import {
  createFixtureDatabase,
  fixtureNow,
  fixturePage,
  fixtureProvider,
  fixtureRelease,
  fixtureSettings,
} from '@server/test/freshFixtures';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { DataSource } from 'typeorm';

describe('Fresh V2 durable sync', () => {
  let database: DataSource;
  let clock: Date;
  beforeEach(async () => {
    database = await createFixtureDatabase();
    clock = new Date(fixtureNow);
  });
  afterEach(async () => {
    mock.restoreAll();
    await database.destroy();
  });
  const engine = (
    releases: ReturnType<typeof fixtureRelease>[],
    extra: Partial<ConstructorParameters<typeof FreshEngine>[0]> = {}
  ) =>
    new FreshEngine({
      database,
      now: () => clock,
      pagesPerRun: 10,
      tmdb: fixtureProvider(),
      autobrr: () => ({
        filter: async () => ({ id: 7, name: 'Fresh', years: [2025, 2026] }),
        page: async (_filter, cursor) => fixturePage(releases, cursor),
      }),
      ...extra,
    });

  it('captures existing movie-detail membership without another lookup and keeps discovery successful on persistence failure', async () => {
    const tmdb = fixtureProvider();
    let detailCalls = 0;
    tmdb.getMovie = async ({ movieId }) => {
      detailCalls++;
      return {
        id: movieId,
        title: 'Movie ' + movieId,
        genres: [],
        belongs_to_collection: { id: 42 },
      } as never;
    };
    const observations: number[] = [];
    const result = await engine([fixtureRelease(1)], {
      tmdb,
      recordMovieCollectionMembership: async (id, observation) => {
        observations.push(observation.tmdbCollectionId ?? 0);
        assert.equal(id, 1);
        throw new Error('observation database unavailable');
      },
    }).run(fixtureSettings);
    assert.equal(result.resolved, 1);
    assert.equal(detailCalls, 1);
    assert.deepEqual(observations, [42]);
    assert.equal(await database.getRepository(FreshDiscovery).count(), 1);
  });

  it('persists verified query facts from the same matching observation without another provider call', async () => {
    const tmdb = fixtureProvider();
    let calls = 0;
    tmdb.getMovie = async ({ movieId, onObservation }) => {
      calls++;
      onObservation?.(fixtureNow.getTime());
      return {
        id: movieId,
        title: `Movie ${movieId}`,
        genres: [{ id: 16, name: 'Animation' }],
        original_language: 'en',
        vote_average: 0,
        vote_count: 0,
      } as never;
    };
    await engine([fixtureRelease(1)], { tmdb }).run({
      ...fixtureSettings,
      excludeGenreIds: [16],
    });
    const anchor = await database
      .getRepository(FreshDiscovery)
      .findOneByOrFail({ tmdbId: 1 });
    assert.equal(calls, 1);
    assert.deepEqual(anchor.genreIds, [16]);
    assert.equal(anchor.voteAverage, 0);
    assert.equal(anchor.voteCount, 0);
    assert.equal(anchor.matchesContentFilters, false);
    assert.equal(
      anchor.metadataUpdatedAt?.toISOString(),
      fixtureNow.toISOString()
    );
    assert.match(anchor.contentFilterFingerprint ?? '', /^[a-f0-9]{64}$/);
  });

  it('does not refetch the just-verified identity in the metadata worker', async () => {
    let summaries = 0;
    const tmdb = {
      ...fixtureProvider(),
      getMediaSummary: async () => {
        summaries++;
        throw new Error('duplicate summary lookup');
      },
    };
    let details = 0;
    tmdb.getMovie = async ({ movieId, onObservation }) => {
      details++;
      onObservation?.(fixtureNow.getTime());
      return {
        id: movieId,
        title: `Movie ${movieId}`,
        genres: [],
        original_language: 'en',
        vote_average: 7,
        vote_count: 100,
      } as never;
    };
    const result = await engine([fixtureRelease(1)], { tmdb }).run(
      fixtureSettings
    );
    assert.equal(result.resolved, 1);
    assert.equal(details, 1);
    assert.equal(summaries, 0);
    assert.equal(
      (
        await database
          .getRepository(FreshDiscovery)
          .findOneByOrFail({ tmdbId: 1 })
      ).voteCount,
      100
    );
  });

  it('uses sufficient partial matching facts without immediately refetching or fabricating freshness', async () => {
    let summaries = 0;
    const tmdb = {
      ...fixtureProvider(),
      getMediaSummary: async () => {
        summaries++;
        throw new Error('unexpected immediate lookup');
      },
    };
    tmdb.getMovie = async ({ movieId, onObservation }) => {
      onObservation?.(fixtureNow.getTime());
      return { id: movieId, title: `Movie ${movieId}`, genres: [] } as never;
    };
    const settings = { ...fixtureSettings, excludeGenreIds: [16] };
    await engine([fixtureRelease(1)], { tmdb }).run(settings);
    const anchor = await database
      .getRepository(FreshDiscovery)
      .findOneByOrFail({ tmdbId: 1 });
    assert.deepEqual(anchor.genreIds, []);
    assert.equal(anchor.matchesContentFilters, true);
    assert.equal(anchor.metadataUpdatedAt, null);
    assert.ok(anchor.metadataRetryAt && anchor.metadataRetryAt > fixtureNow);
    assert.equal(summaries, 0);
  });

  it('does not replace a newer persisted observation with older cached matching evidence', async () => {
    const sourceKey = (
      await import('@server/lib/fresh/normalize')
    ).freshSourceKey(fixtureSettings);
    await database.getRepository(FreshDiscovery).save(
      new FreshDiscovery({
        sourceKey,
        mediaType: 'movie',
        tmdbId: 1,
        eventKey: 'movie',
        title: 'Movie 1',
        discoveredAt: fixtureNow,
        visibleUntil: fixtureNow,
        genreIds: [18],
        originalLanguage: 'en',
        voteAverage: 8,
        voteCount: 200,
        metadataUpdatedAt: fixtureNow,
        isAnimation: false,
        isDocumentary: false,
      })
    );
    const tmdb = fixtureProvider();
    tmdb.getMovie = async ({ movieId, onObservation }) => {
      onObservation?.(fixtureNow.getTime() - 86400000);
      return {
        id: movieId,
        title: 'Movie 1',
        genres: [{ id: 16, name: 'Animation' }],
        original_language: 'en',
        vote_average: 3,
        vote_count: 10,
      } as never;
    };
    await engine([fixtureRelease(1)], { tmdb }).run(fixtureSettings);
    const anchor = await database
      .getRepository(FreshDiscovery)
      .findOneByOrFail({ tmdbId: 1 });
    assert.deepEqual(anchor.genreIds, [18]);
    assert.equal(anchor.voteCount, 200);
    assert.equal(anchor.isAnimation, false);
    assert.equal(
      anchor.metadataUpdatedAt?.toISOString(),
      fixtureNow.toISOString()
    );
  });

  it('traverses all history over multiple executions and restarts without early checkpoint completion', async () => {
    const releases = Array.from({ length: 8 }, (_, index) =>
      fixtureRelease(8 - index)
    );
    for (let run = 0; run < 4; run++) {
      const result = await engine(releases, { pagesPerRun: 1 }).run(
        fixtureSettings
      );
      assert.equal(result.sourceFailed, false);
      assert.equal(result.backfillComplete, false);
      assert.equal(
        (
          await database
            .getRepository(FreshSourceState)
            .findOneByOrFail({ id: 1 })
        ).checkpoint,
        null
      );
    }
    const result = await engine(releases, { pagesPerRun: 1 }).run(
      fixtureSettings
    );
    assert.equal(result.backfillComplete, true);
    assert.equal(await database.getRepository(FreshWork).count(), 8);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      '8'
    );
  });

  it('retains expired source evidence without routine identity requests or changing its original clock', async () => {
    const observedAt = Date.parse('2010-01-01T00:00:00Z');
    const tmdb = fixtureProvider();
    let lookups = 0;
    tmdb.getMovie = async () => {
      lookups++;
      throw new Error('must not fetch expired identity');
    };
    await engine([fixtureRelease(1, { observedAt, year: 1995 })], { tmdb }).run(
      fixtureSettings
    );
    const work = await database
      .getRepository(FreshWork)
      .findOneByOrFail({ title: 'Movie 1' });
    assert.equal(
      work.firstObservedAt.toISOString(),
      '2010-01-01T00:00:00.000Z'
    );
    assert.equal(lookups, 0);
    assert.equal(await database.getRepository(FreshDiscovery).count(), 0);
  });

  it('captures new arrivals after an interrupted frozen-head backfill', async () => {
    const releases = [
      fixtureRelease(4),
      fixtureRelease(3),
      fixtureRelease(2),
      fixtureRelease(1),
    ];
    await engine(releases, { pagesPerRun: 1 }).run(fixtureSettings);
    releases.unshift(fixtureRelease(5));
    await engine(releases).run(fixtureSettings);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      '4'
    );
    await engine(releases).run(fixtureSettings);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      '5'
    );
    assert.equal(await database.getRepository(FreshWork).count(), 5);
  });

  it('does zero TMDB lookups on unchanged runs and repeated release groups', async () => {
    let calls = 0;
    const tmdb = fixtureProvider();
    const search = tmdb.searchMoviesStrict;
    tmdb.searchMoviesStrict = async (options) => {
      calls++;
      return search(options);
    };
    const releases = [
      fixtureRelease(2, { title: 'Movie 1' }),
      fixtureRelease(1),
    ];
    await engine(releases, { tmdb }).run(fixtureSettings);
    assert.equal(calls, 1);
    const second = await engine(releases, { tmdb }).run(fixtureSettings);
    assert.equal(second.examined, 0);
    assert.equal(calls, 1);
    assert.equal(await database.getRepository(FreshWork).count(), 1);
    assert.equal(await database.getRepository(FreshDiscovery).count(), 1);
  });

  it('moves discovery earlier as older source evidence arrives, never later for upgrades', async () => {
    const releases = [
      fixtureRelease(3, { title: 'Movie 1' }),
      fixtureRelease(2, { title: 'Movie 1' }),
      fixtureRelease(1, { observedAt: fixtureNow.getTime() - 10 * 86400000 }),
    ];
    await engine(releases, { pagesPerRun: 1 }).run(fixtureSettings);
    await engine(releases).run(fixtureSettings);
    const original = await database
      .getRepository(FreshDiscovery)
      .findOneByOrFail({ tmdbId: 1 });
    releases.unshift(
      fixtureRelease(4, { title: 'Movie 1', observedAt: fixtureNow.getTime() })
    );
    await engine(releases).run(fixtureSettings);
    const later = await database
      .getRepository(FreshDiscovery)
      .findOneByOrFail({ tmdbId: 1 });
    assert.equal(later.discoveredAt.getTime(), original.discoveredAt.getTime());
    assert.equal(
      later.discoveredAt.getTime(),
      fixtureNow.getTime() - 10 * 86400000
    );
  });

  it('keeps continuation on source outage and resumes after bounded backoff', async () => {
    const releases = [
      fixtureRelease(4),
      fixtureRelease(3),
      fixtureRelease(2),
      fixtureRelease(1),
    ];
    await engine(releases, { pagesPerRun: 1 }).run(fixtureSettings);
    const broken = engine(releases, {
      autobrr: () => ({
        filter: async () => ({ id: 7, name: 'Fresh', years: [] }),
        page: async () => {
          throw new Error('secret source payload');
        },
      }),
    });
    const failed = await broken.run(fixtureSettings);
    assert.equal(failed.sourceFailed, true);
    const state = await database
      .getRepository(FreshSourceState)
      .findOneByOrFail({ id: 1 });
    assert.equal(state.scanCursor, '3');
    assert.equal(state.checkpoint, null);
    assert.equal(state.lastError, 'source_unavailable_or_invalid');
    clock = new Date(clock.getTime() + 60000);
    assert.equal(
      (await engine(releases).run(fixtureSettings)).backfillComplete,
      true
    );
    assert.equal(await database.getRepository(FreshWork).count(), 4);
  });

  it('recovers missing checkpoint and ID regression automatically using retained history', async () => {
    await engine([fixtureRelease(8)]).run(fixtureSettings);
    await engine([
      fixtureRelease(12),
      fixtureRelease(11),
      fixtureRelease(10),
    ]).run(fixtureSettings);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      '12'
    );
    await engine([fixtureRelease(3), fixtureRelease(2)]).run(fixtureSettings);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      '3'
    );
    assert.equal(await database.getRepository(FreshWork).count(), 6);
  });

  it('retries metadata failures without blocking durable ingestion or fabricating no-match', async () => {
    const tmdb = fixtureProvider();
    tmdb.searchMoviesStrict = async () => {
      throw new Error('authorization=secret');
    };
    const failed = await engine([fixtureRelease(1)], { tmdb }).run(
      fixtureSettings
    );
    assert.equal(failed.retried, 1);
    assert.equal(
      (await database.getRepository(FreshWork).findOneByOrFail({ id: 1 }))
        .outcome,
      'retry'
    );
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      '1'
    );
    assert.equal(
      (await engine([fixtureRelease(1)]).run(fixtureSettings)).examined,
      0
    );
    clock = new Date(clock.getTime() + 60000);
    assert.equal(
      (await engine([fixtureRelease(1)]).run(fixtureSettings)).resolved,
      1
    );
  });

  it('records one Series identity and separate regular Seasons without Season provider calls', async () => {
    const base = {
      mediaType: 'tv' as const,
      title: 'Long Running Series',
      year: 2026,
      explicitSeason: true,
    };
    const releases = [
      fixtureRelease(4, { ...base, seasonNumber: 2026 }),
      fixtureRelease(3, { ...base, seasonNumber: 2026 }),
      fixtureRelease(2, { ...base, seasonNumber: 2 }),
      fixtureRelease(1, { ...base, seasonNumber: 1 }),
    ];
    await engine(releases).run(fixtureSettings);
    const discoveries = await database.getRepository(FreshDiscovery).find();
    assert.deepEqual(discoveries.map((row) => row.eventKey).sort(), [
      'season:1',
      'season:2',
      'season:2026',
      'series',
    ]);
    assert.ok(discoveries.every((row) => row.tmdbId === 201));
    const before = discoveries.map((row) => [
      row.eventKey,
      row.discoveredAt.getTime(),
    ]);
    releases.unshift(
      fixtureRelease(5, {
        ...base,
        seasonNumber: 0,
        explicitSeason: false,
        explicitSpecial: true,
        episodeNumber: 7,
        observedAt: clock.getTime(),
      })
    );
    await engine(releases).run(fixtureSettings);
    assert.deepEqual(
      (await database.getRepository(FreshDiscovery).find()).map((row) => [
        row.eventKey,
        row.discoveredAt.getTime(),
      ]),
      before
    );
  });

  it('does not execute when disabled and cancels bounded work without losing saved continuation', async () => {
    const sync = engine([fixtureRelease(1)]);
    assert.equal(
      (await sync.run({ ...fixtureSettings, enabled: false })).examined,
      0
    );
    assert.equal(await database.getRepository(FreshSourceState).count(), 0);
  });
  it('does not persist a matched identity when cancellation occurs during its provider request', async () => {
    let begin!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tmdb = fixtureProvider();
    tmdb.getMovie = async ({ movieId }) => {
      begin();
      await gate;
      return { id: movieId, title: 'Movie 1' } as never;
    };
    const sync = engine([fixtureRelease(1)], { tmdb });
    const running = sync.run(fixtureSettings);
    await started;
    sync.cancel();
    release();
    const result = await running;
    assert.equal(result.cancelled, true);
    assert.equal(result.resolved, 0);
    assert.equal(await database.getRepository(FreshDiscovery).count(), 0);
    assert.equal(
      (await database.getRepository(FreshWork).findOneByOrFail({ id: 1 }))
        .outcome,
      'pending'
    );
  });
  it('bounds and sanitizes metadata warnings during an outage', async () => {
    const warnings: unknown[] = [];
    mock.method(logger, 'warn', (...args: unknown[]) => {
      warnings.push(args);
      return logger;
    });
    const tmdb = fixtureProvider();
    tmdb.searchMoviesStrict = async () => {
      throw new Error('Authorization: super-secret provider payload');
    };
    const releases = Array.from({ length: 8 }, (_, index) =>
      fixtureRelease(8 - index)
    );
    const result = await engine(releases, { tmdb }).run(fixtureSettings);
    assert.equal(result.retried, 8);
    assert.equal(warnings.length, 3);
    assert.match(JSON.stringify(warnings), /identity|workId/);
    assert.doesNotMatch(
      JSON.stringify(warnings),
      /Authorization|super-secret|payload|fixture-token/
    );
  });
  it('persists cancellation progress and resumes without skipping source pages', async () => {
    const releases = [
      fixtureRelease(4),
      fixtureRelease(3),
      fixtureRelease(2),
      fixtureRelease(1),
    ];
    const sync: FreshEngine = engine(releases, {
      autobrr: () => ({
        filter: async () => ({ id: 7, name: 'Fresh', years: [] }),
        page: async (_filter, cursor) => {
          const page = fixturePage(releases, cursor);
          sync.cancel();
          return page;
        },
      }),
    });
    assert.equal((await sync.run(fixtureSettings)).cancelled, true);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).scanCursor,
      '3'
    );
    await engine(releases).run(fixtureSettings);
    assert.equal(await database.getRepository(FreshWork).count(), 4);
  });
  it('does not commit an old source page when settings are superseded during its fetch', async () => {
    const releases = [fixtureRelease(2), fixtureRelease(1)];
    const sync: FreshEngine = engine(releases, {
      autobrr: () => ({
        filter: async () => ({ id: 7, name: 'Fresh', years: [] }),
        page: async (_filter, cursor) => {
          const page = fixturePage(releases, cursor);
          sync.invalidateSettings();
          return page;
        },
      }),
    });
    const result = await sync.run(fixtureSettings);
    assert.equal(result.cancelled, true);
    assert.equal(await database.getRepository(FreshWork).count(), 0);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      null
    );
    await engine(releases).run(fixtureSettings);
    assert.equal(await database.getRepository(FreshWork).count(), 2);
  });
  it('does not advance a checkpoint after invalid page ordering', async () => {
    const release = fixtureRelease(1);
    const result = await engine([release], {
      autobrr: () => ({
        filter: async () => ({ id: 7, name: 'Fresh', years: [] }),
        page: async () => ({
          ...fixturePage([release]),
          releaseIds: ['1', '1'],
        }),
      }),
    }).run(fixtureSettings);
    assert.equal(result.sourceFailed, true);
    assert.equal(
      (
        await database
          .getRepository(FreshSourceState)
          .findOneByOrFail({ id: 1 })
      ).checkpoint,
      null
    );
    assert.equal(await database.getRepository(FreshWork).count(), 0);
  });
  it('automatically captures late approvals beyond the head page with bounded historical probing', async () => {
    const releases = Array.from({ length: 10 }, (_, index) =>
      fixtureRelease(10 - index)
    );
    let approved = false;
    let pageCalls = 0;
    const source = () => ({
      filter: async () => ({ id: 7, name: 'Fresh', years: [] }),
      page: async (_filter: { id: number }, cursor = 0) => {
        pageCalls++;
        const page = fixturePage(releases, cursor);
        return {
          ...page,
          releases: page.releases.filter(
            (release) => approved || release.releaseId !== '3'
          ),
        };
      },
    });
    await engine(releases, { autobrr: source }).run(fixtureSettings);
    assert.equal(await database.getRepository(FreshWork).count(), 9);
    approved = true;
    for (let tick = 0; tick < 4; tick++) {
      pageCalls = 0;
      await engine(releases, { autobrr: source }).run(fixtureSettings);
      assert.ok(pageCalls <= 2);
    }
    assert.equal(await database.getRepository(FreshWork).count(), 10);
    assert.equal(
      await database.getRepository(FreshDiscovery).countBy({ tmdbId: 3 }),
      1
    );
  });
});
