import FreshDiscovery from '@server/entity/FreshDiscovery';
import { getFreshMembership } from '@server/lib/fresh/membership';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import {
  reclassifyFreshQueryFacts,
  refreshFreshQueryFacts,
} from '@server/lib/fresh/queryFactsRefresh';
import {
  createFixtureDatabase,
  fixtureSettings,
} from '@server/test/freshFixtures';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import assert from 'node:assert/strict';
import { it } from 'node:test';

it('reclassifies more than one bounded batch from local facts without changing observations', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, excludeGenreIds: [16] };
  const repository = database.getRepository(FreshDiscovery);
  try {
    for (let offset = 0; offset < 1002; offset += 200) {
      await repository.insert(
        Array.from({ length: Math.min(200, 1002 - offset) }, (_, index) => ({
          sourceKey: freshSourceKey(settings),
          mediaType: 'movie' as const,
          tmdbId: offset + index + 1,
          eventKey: 'movie',
          title: 'Fixture',
          discoveredAt: now,
          visibleUntil: now,
          genreIds: index % 2 ? [16] : [],
          metadataUpdatedAt: now,
        }))
      );
    }
    const first = await reclassifyFreshQueryFacts({ database, settings, now });
    const second = await reclassifyFreshQueryFacts({ database, settings, now });
    const third = await reclassifyFreshQueryFacts({ database, settings, now });
    assert.deepEqual(
      [first.recalculated, second.recalculated, third.examined],
      [1000, 2, 0]
    );
    assert.equal(
      await repository.countBy({ matchesContentFilters: true }),
      501
    );
    const row = await repository.findOneByOrFail({ tmdbId: 1 });
    assert.equal(row.metadataUpdatedAt?.getTime(), now.getTime());
    assert.equal(row.metadataAttempts, null);
  } finally {
    await database.destroy();
  }
});

it('measures bounded local reclassification at representative active sizes', async () => {
  for (const size of [100, 834, 2000, 5000]) {
    const database = await createFixtureDatabase();
    const now = new Date();
    const settings = { ...fixtureSettings, excludeGenreIds: [16] };
    try {
      for (let offset = 0; offset < size; offset += 200)
        await database.getRepository(FreshDiscovery).insert(
          Array.from({ length: Math.min(200, size - offset) }, (_, index) => ({
            sourceKey: freshSourceKey(settings),
            mediaType: 'movie' as const,
            tmdbId: offset + index + 1,
            eventKey: 'movie',
            title: 'Synthetic fixture',
            discoveredAt: now,
            visibleUntil: now,
            genreIds: index % 2 ? [16] : [],
          }))
        );
      let total = 0;
      const start = performance.now();
      for (;;) {
        const batch = await reclassifyFreshQueryFacts({
          database,
          settings,
          now,
        });
        total += batch.recalculated;
        if (!batch.examined) break;
      }
      const elapsedMs = performance.now() - start;
      assert.equal(total, size);
      process.stdout.write(
        JSON.stringify({ fixture: 'local-reclassification', size, elapsedMs }) +
          '\n'
      );
    } finally {
      await database.destroy();
    }
  }
});

it('evaluates relevant partial facts without overwriting prior evidence or fabricating freshness', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, excludeGenreIds: [16] };
  const repository = database.getRepository(FreshDiscovery);
  try {
    await repository.save(
      [1, 2].map(
        (id) =>
          new FreshDiscovery({
            sourceKey: freshSourceKey(settings),
            mediaType: 'movie',
            tmdbId: id,
            eventKey: 'movie',
            title: `Fixture ${id}`,
            discoveredAt: now,
            visibleUntil: now,
            ...(id === 2 ? { voteCount: 34 } : { isAnimation: true }),
          })
      )
    );
    const result = await refreshFreshQueryFacts({
      database,
      settings,
      now,
      provider: {
        getMediaSummary: async (_type, id, _signal, _locale, observed) => {
          observed?.(now.getTime());
          return {
            id,
            genres: id === 1 ? [] : [{ id: 16 }],
            ...(id === 1 ? { vote_count: 0 } : {}),
          } as never;
        },
      },
    });
    assert.equal(result.failed, 2, 'partial metadata remains retryable');
    const [eligible, excluded] = await repository.find({
      order: { tmdbId: 'ASC' },
    });
    assert.equal(eligible.matchesContentFilters, true);
    assert.equal(eligible.voteCount, 0);
    assert.equal(eligible.isAnimation, false);
    assert.equal(eligible.originalLanguage, null);
    assert.equal(eligible.metadataUpdatedAt, null);
    assert.equal(eligible.metadataPartialObservedAt?.getTime(), now.getTime());
    assert.equal(excluded.matchesContentFilters, false);
    assert.equal(excluded.isAnimation, true);
    assert.equal(excluded.voteCount, 34, 'last known good is not overwritten');
    assert.equal(excluded.metadataUpdatedAt, null);
    assert.equal(excluded.metadataAttempts, 1);
  } finally {
    await database.destroy();
  }
});

it('rejects older partial and complete cache replays after newer partial evidence', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const repository = database.getRepository(FreshDiscovery);
  try {
    await repository.save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(settings),
        mediaType: 'movie',
        tmdbId: 7,
        eventKey: 'movie',
        title: 'Fixture',
        discoveredAt: now,
        visibleUntil: now,
        voteCount: 150,
        metadataPartialObservedAt: now,
      })
    );
    for (const complete of [false, true]) {
      let calls = 0;
      const provider = {
        getMediaSummary: async (_type, id, _signal, _locale, observed) => {
          calls++;
          observed?.(now.getTime() - 60000);
          return {
            id,
            vote_count: 1,
            ...(complete
              ? { genres: [], original_language: 'en', vote_average: 2 }
              : {}),
          } as never;
        },
      } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
      const result = await refreshFreshQueryFacts({
        database,
        settings,
        now,
        provider,
      });
      assert.equal(result.failed, 1);
      const saved = await repository.findOneByOrFail({ tmdbId: 7 });
      assert.equal(saved.voteCount, 150);
      assert.equal(saved.metadataPartialObservedAt?.getTime(), now.getTime());
      assert.equal(saved.metadataUpdatedAt, null);
      assert.ok(saved.metadataRetryAt && saved.metadataRetryAt > now);
      const deferred = await refreshFreshQueryFacts({
        database,
        settings,
        now,
        provider,
      });
      assert.equal(deferred.examined, 0);
      assert.equal(calls, 1);
      await repository.update(saved.id, { metadataRetryAt: null });
    }
  } finally {
    await database.destroy();
  }
});

it('allows later relevant partial evidence to recover eligibility without claiming complete freshness', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const repository = database.getRepository(FreshDiscovery);
  try {
    await repository.save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(settings),
        mediaType: 'movie',
        tmdbId: 7,
        eventKey: 'movie',
        title: 'Fixture',
        discoveredAt: now,
        visibleUntil: now,
        metadataPartialObservedAt: new Date(now.getTime() - 60000),
      })
    );
    await refreshFreshQueryFacts({
      database,
      settings,
      now,
      provider: {
        getMediaSummary: async (_type, id, _signal, _locale, observed) => {
          observed?.(now.getTime());
          return { id, vote_count: 150 } as never;
        },
      },
    });
    const saved = await repository.findOneByOrFail({ tmdbId: 7 });
    assert.equal(saved.voteCount, 150);
    assert.equal(saved.matchesContentFilters, true);
    assert.equal(saved.metadataUpdatedAt, null);
    assert.equal(saved.metadataPartialObservedAt?.getTime(), now.getTime());
  } finally {
    await database.destroy();
  }
});

it('uses a bounded initial batch and returns to the ordinary steady-state cap', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const repository = database.getRepository(FreshDiscovery);
  try {
    await repository.save(
      Array.from(
        { length: 130 },
        (_, index) =>
          new FreshDiscovery({
            sourceKey: freshSourceKey(fixtureSettings),
            mediaType: 'movie',
            tmdbId: index + 1,
            eventKey: 'movie',
            title: 'Fixture',
            discoveredAt: now,
            visibleUntil: now,
          })
      )
    );
    let active = 0,
      peak = 0,
      calls = 0;
    const provider = {
      getMediaSummary: async (_type, id, _signal, _locale, observed) => {
        active++;
        peak = Math.max(peak, active);
        calls++;
        observed?.(now.getTime());
        active--;
        return {
          id,
          genres: [],
          original_language: 'en',
          vote_average: 0,
          vote_count: 0,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    const first = await refreshFreshQueryFacts({
      database,
      settings: fixtureSettings,
      now,
      provider,
      backfillLimit: 100,
    });
    const second = await refreshFreshQueryFacts({
      database,
      settings: fixtureSettings,
      now,
      provider,
      backfillLimit: 100,
    });
    assert.equal(first.refreshed, 100);
    assert.equal(second.refreshed, 30);
    assert.equal(calls, 130);
    assert.equal(peak, 1);
    await repository
      .createQueryBuilder()
      .update()
      .set({ metadataUpdatedAt: new Date(now.getTime() - 2 * 86400000) })
      .execute();
    const steady = await refreshFreshQueryFacts({
      database,
      settings: fixtureSettings,
      now,
      provider,
      backfillLimit: 100,
    });
    assert.equal(steady.examined, 20);
  } finally {
    await database.destroy();
  }
});

it('refreshes only active identities, including an old series with a recent season, and recalculates filters locally', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const sourceKey = freshSourceKey(fixtureSettings);
  const repository = database.getRepository(FreshDiscovery);
  const row = (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    eventKey: string,
    age: number
  ) =>
    new FreshDiscovery({
      sourceKey,
      mediaType,
      tmdbId,
      eventKey,
      title: 'Fixture',
      discoveredAt: new Date(now.getTime() - age * 86400000),
      visibleUntil: now,
    });
  try {
    await repository.save([
      row('movie', 1, 'movie', 20),
      row('tv', 2, 'series', 20),
      row('tv', 2, 'season:2', 1),
    ]);
    const calls: number[] = [];
    const queries: { sql: string; parameters?: unknown[] }[] = [];
    database.logger.logQuery = (sql, parameters) => {
      queries.push({ sql, parameters });
    };
    const provider = {
      getMediaSummary: async (_type, id, _signal, _language, onObservation) => {
        calls.push(id);
        onObservation?.(now.getTime() - 1000);
        return {
          id,
          name: 'Fixture',
          genres: [{ id: 16 }],
          original_language: 'en',
          vote_average: 7,
          vote_count: 101,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    const first = await refreshFreshQueryFacts({
      database,
      settings: { ...fixtureSettings, minimumTmdbVotes: 100 },
      provider,
      now,
    });
    assert.deepEqual(calls, [2]);
    assert.equal(first.refreshed, 1);
    const activeQuery = queries.find(
      ({ sql }) => sql.includes('INNER JOIN (SELECT') && sql.includes('LIMIT')
    );
    assert.ok(activeQuery, 'active event selection is bounded in SQL');
    const plan = await database.query(
      'EXPLAIN QUERY PLAN ' + activeQuery.sql,
      activeQuery.parameters
    );
    assert.ok(
      plan.some((entry: { detail: string }) =>
        entry.detail.includes('IDX_fresh_discovery_feed')
      ),
      JSON.stringify(plan)
    );
    const active = await repository.findOneByOrFail({
      mediaType: 'tv',
      tmdbId: 2,
      eventKey: 'series',
    });
    assert.equal(active.matchesContentFilters, true);
    assert.equal(active.voteCount, 101);
    assert.equal(
      (await repository.findOneByOrFail({ mediaType: 'movie', tmdbId: 1 }))
        .metadataUpdatedAt,
      null
    );
    const second = await refreshFreshQueryFacts({
      database,
      settings: { ...fixtureSettings, minimumTmdbVotes: 102 },
      provider,
      now,
    });
    assert.equal(second.recalculated, 1);
    assert.deepEqual(calls, [2]);
    assert.equal(
      (await repository.findOneByOrFail({ id: active.id }))
        .matchesContentFilters,
      false
    );
  } finally {
    await database.destroy();
  }
});

it('never treats an old settings fingerprint as current after an in-flight settings change', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const repository = database.getRepository(FreshDiscovery);
  const oldSettings = { ...fixtureSettings, minimumTmdbVotes: 10 };
  const newSettings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    await repository.save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(oldSettings),
        mediaType: 'movie',
        tmdbId: 7,
        eventKey: 'movie',
        title: 'Fixture',
        discoveredAt: now,
        visibleUntil: now,
      })
    );
    const provider = {
      getMediaSummary: async (_type, id, _signal, _locale, onObservation) => {
        started();
        await gate;
        onObservation?.(Date.now());
        return {
          id,
          title: 'Fixture',
          genres: [],
          original_language: 'en',
          vote_average: 7,
          vote_count: 50,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    const pending = refreshFreshQueryFacts({
      database,
      settings: oldSettings,
      provider,
      now,
    });
    await began;
    release();
    await pending;
    const identity = [{ mediaType: 'movie' as const, tmdbId: 7 }];
    assert.equal(
      (
        await getFreshMembership(identity, 'en', {
          database,
          settings: newSettings,
          now,
        })
      ).get('movie:7'),
      'unknown'
    );
    await refreshFreshQueryFacts({
      database,
      settings: newSettings,
      provider,
      now: new Date(),
    });
    assert.equal(
      (
        await getFreshMembership(identity, 'en', {
          database,
          settings: newSettings,
          now: new Date(),
        })
      ).get('movie:7'),
      'absent'
    );
  } finally {
    release();
    await database.destroy();
  }
});

it('preserves last-known-good facts on transient failure and retries with a bounded delay', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const repository = database.getRepository(FreshDiscovery);
  try {
    const saved = await repository.save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(settings),
        mediaType: 'movie',
        tmdbId: 7,
        eventKey: 'movie',
        title: 'Fixture',
        discoveredAt: new Date(now.getTime() - 86400000),
        visibleUntil: now,
        genreIds: [],
        originalLanguage: 'en',
        voteAverage: 7,
        voteCount: 101,
        metadataUpdatedAt: new Date(now.getTime() - 2 * 86400000),
      })
    );
    let calls = 0;
    const provider = {
      getMediaSummary: async () => {
        calls++;
        throw new Error('offline');
      },
    };
    const result = await refreshFreshQueryFacts({
      database,
      settings,
      provider,
      now,
    });
    assert.equal(result.failed, 1);
    let updated = await repository.findOneByOrFail({ id: saved.id });
    assert.equal(updated.voteCount, 101);
    assert.equal(updated.matchesContentFilters, true);
    assert.equal(
      updated.metadataUpdatedAt?.getTime(),
      saved.metadataUpdatedAt?.getTime()
    );
    assert.equal(updated.metadataUnavailableAt, null);
    assert.ok(updated.metadataRetryAt && updated.metadataRetryAt > now);
    await refreshFreshQueryFacts({ database, settings, provider, now });
    assert.equal(calls, 1);
    updated = await repository.findOneByOrFail({ id: saved.id });
    assert.equal(updated.metadataAttempts, 1);
  } finally {
    await database.destroy();
  }
});

it('distinguishes an exact TMDb not-found from a generic provider failure', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 10 };
  const repository = database.getRepository(FreshDiscovery);
  try {
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar)'
    );
    await repository.save(
      [1, 2].map(
        (id) =>
          new FreshDiscovery({
            sourceKey: freshSourceKey(settings),
            mediaType: 'movie',
            tmdbId: id,
            eventKey: 'movie',
            title: `Fixture ${id}`,
            discoveredAt: now,
            visibleUntil: now,
          })
      )
    );
    const provider = {
      getMediaSummary: async (_type, id) => {
        const config = {
          url: `/movie/${id}`,
          headers: {},
        } as InternalAxiosRequestConfig;
        throw new AxiosError('missing', undefined, config, undefined, {
          status: 404,
          statusText: 'Not Found',
          headers: {},
          config,
          data: id === 1 ? { status_code: 34 } : {},
        });
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    const result = await refreshFreshQueryFacts({
      database,
      settings,
      provider,
      now,
    });
    assert.equal(result.failed, 2);
    assert.ok(
      (await repository.findOneByOrFail({ tmdbId: 1 })).metadataUnavailableAt
    );
    assert.equal(
      (await repository.findOneByOrFail({ tmdbId: 2 })).metadataUnavailableAt,
      null
    );
    const membership = await getFreshMembership(
      [
        { mediaType: 'movie', tmdbId: 1 },
        { mediaType: 'movie', tmdbId: 2 },
      ],
      'en',
      { database, settings, now }
    );
    assert.deepEqual([...membership.values()], ['unknown', 'unknown']);
  } finally {
    await database.destroy();
  }
});

it('revisits active excluded titles and tracks vote threshold crossings in both directions', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const settings = { ...fixtureSettings, minimumTmdbVotes: 100 };
  const repository = database.getRepository(FreshDiscovery);
  try {
    const row = await repository.save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(settings),
        mediaType: 'movie',
        tmdbId: 7,
        eventKey: 'movie',
        title: 'Fixture',
        discoveredAt: new Date(now.getTime() - 86400000),
        visibleUntil: now,
        genreIds: [],
        originalLanguage: 'en',
        voteAverage: 7,
        voteCount: 99,
        metadataUpdatedAt: new Date(now.getTime() - 2 * 86400000),
        matchesContentFilters: false,
      })
    );
    let votes = 105;
    const provider = {
      getMediaSummary: async (_type, id, _signal, _locale, onObservation) => {
        onObservation?.(Date.now());
        return {
          id,
          title: 'Fixture',
          genres: [],
          original_language: 'en',
          vote_average: 7,
          vote_count: votes,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    await refreshFreshQueryFacts({ database, settings, provider, now });
    assert.equal(
      (await repository.findOneByOrFail({ id: row.id })).matchesContentFilters,
      true
    );
    await repository.update(row.id, {
      metadataUpdatedAt: new Date(now.getTime() - 2 * 86400000),
    });
    votes = 99;
    await refreshFreshQueryFacts({ database, settings, provider, now });
    assert.equal(
      (await repository.findOneByOrFail({ id: row.id })).matchesContentFilters,
      false
    );
  } finally {
    await database.destroy();
  }
});

it('does not record a provider failure or advance facts when the refresh is cancelled', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const controller = new AbortController();
  const repository = database.getRepository(FreshDiscovery);
  let started!: () => void;
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  try {
    const row = await repository.save(
      new FreshDiscovery({
        sourceKey: freshSourceKey(fixtureSettings),
        mediaType: 'movie',
        tmdbId: 7,
        eventKey: 'movie',
        title: 'Fixture',
        discoveredAt: now,
        visibleUntil: now,
      })
    );
    const provider = {
      getMediaSummary: async (_type, _id, signal) => {
        started();
        await new Promise<void>((_resolve, reject) =>
          signal?.addEventListener(
            'abort',
            () => reject(new Error('cancelled')),
            { once: true }
          )
        );
        throw new Error('unreachable');
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    const running = refreshFreshQueryFacts({
      database,
      settings: fixtureSettings,
      provider,
      now,
      signal: controller.signal,
    });
    await began;
    controller.abort();
    const result = await running;
    const saved = await repository.findOneByOrFail({ id: row.id });
    assert.equal(result.failed, 0);
    assert.equal(saved.metadataUpdatedAt, null);
    assert.equal(saved.metadataAttempts, null);
    assert.equal(saved.metadataRetryAt, null);
  } finally {
    controller.abort();
    await database.destroy();
  }
});

it('resumes bounded backfill across runs, defers retries and never requests expired anchors', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const repository = database.getRepository(FreshDiscovery);
  try {
    await repository.save(
      Array.from(
        { length: 26 },
        (_, index) =>
          new FreshDiscovery({
            sourceKey: freshSourceKey(fixtureSettings),
            mediaType: 'movie',
            tmdbId: index + 1,
            eventKey: 'movie',
            title: 'Fixture',
            discoveredAt: new Date(
              now.getTime() - (index === 25 ? 30 : 1) * 86400000
            ),
            visibleUntil: now,
          })
      )
    );
    const calls: number[] = [];
    const provider = {
      getMediaSummary: async (_type, id, _signal, _locale, onObservation) => {
        calls.push(id);
        if (id === 1 && calls.filter((value) => value === 1).length === 1)
          throw new Error('temporary');
        onObservation?.(Date.now());
        return {
          id,
          title: 'Fixture',
          genres: [],
          original_language: 'en',
          vote_average: 7,
          vote_count: 100,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    for (let run = 0; run < 3; run++) {
      const result = await refreshFreshQueryFacts({
        database,
        settings: fixtureSettings,
        provider,
        now,
        limit: 10,
      });
      assert.ok(result.examined <= 10);
    }
    assert.equal(calls.length, 25);
    assert.ok(!calls.includes(26));
    assert.equal(
      (await repository.findOneByOrFail({ tmdbId: 1 })).metadataUpdatedAt,
      null
    );
    await refreshFreshQueryFacts({
      database,
      settings: fixtureSettings,
      provider,
      now: new Date(now.getTime() + 6 * 60000),
      limit: 10,
    });
    assert.equal(calls.filter((id) => id === 1).length, 2);
    assert.ok(
      (await repository.findOneByOrFail({ tmdbId: 1 })).metadataUpdatedAt
    );
    assert.equal(
      (await repository.findOneByOrFail({ tmdbId: 26 })).metadataUpdatedAt,
      null
    );
  } finally {
    await database.destroy();
  }
});

it('reserves refresh capacity for stale observed titles amid a new-title backlog', async () => {
  const database = await createFixtureDatabase();
  const now = new Date();
  const repository = database.getRepository(FreshDiscovery);
  try {
    await repository.save(
      Array.from(
        { length: 5 },
        (_, i) =>
          new FreshDiscovery({
            sourceKey: freshSourceKey(fixtureSettings),
            mediaType: 'movie',
            tmdbId: i + 1,
            eventKey: 'movie',
            title: 'Fixture',
            discoveredAt: new Date(now.getTime() - 86400000),
            visibleUntil: now,
            ...(i === 4
              ? { metadataUpdatedAt: new Date(now.getTime() - 2 * 86400000) }
              : {}),
          })
      )
    );
    const calls: number[] = [];
    const provider = {
      getMediaSummary: async (_type, id, _signal, _locale, onObservation) => {
        calls.push(id);
        onObservation?.(Date.now());
        return {
          id,
          title: 'Fixture',
          genres: [],
          original_language: 'en',
          vote_average: 7,
          vote_count: 100,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    await refreshFreshQueryFacts({
      database,
      settings: fixtureSettings,
      provider,
      now,
      limit: 2,
    });
    assert.deepEqual(calls, [1, 5]);
  } finally {
    await database.destroy();
  }
});

it('honors a one-item bound even when both new and stale titles are due', async () => {
  const database = await createFixtureDatabase();
  const now = new Date(Math.floor(Date.now() / 600000) * 600000);
  const repository = database.getRepository(FreshDiscovery);
  try {
    await repository.save(
      [1, 2, 3].map(
        (id) =>
          new FreshDiscovery({
            sourceKey: freshSourceKey(fixtureSettings),
            mediaType: 'movie',
            tmdbId: id,
            eventKey: 'movie',
            title: 'Fixture',
            discoveredAt: new Date(now.getTime() - 86400000),
            visibleUntil: now,
            ...(id > 1
              ? { metadataUpdatedAt: new Date(now.getTime() - 2 * 86400000) }
              : {}),
          })
      )
    );
    let calls = 0;
    const provider = {
      getMediaSummary: async (_type, id, _signal, _locale, onObservation) => {
        calls++;
        onObservation?.(Date.now());
        return {
          id,
          title: 'Fixture',
          genres: [],
          original_language: 'en',
          vote_average: 7,
          vote_count: 100,
        } as never;
      },
    } satisfies Parameters<typeof refreshFreshQueryFacts>[0]['provider'];
    const result = await refreshFreshQueryFacts({
      database,
      settings: fixtureSettings,
      provider,
      now,
      limit: 1,
    });
    assert.equal(result.examined, 1);
    assert.equal(calls, 1);
  } finally {
    await database.destroy();
  }
});
