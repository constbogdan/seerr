import FreshDiscovery from '@server/entity/FreshDiscovery';
import FreshSourceState from '@server/entity/FreshSourceState';
import FreshWork from '@server/entity/FreshWork';
import { SynchronizationPolicy } from '@server/job/synchronizationPolicy';
import backgroundDatabaseWriteCoordinator from '@server/lib/backgroundDatabaseWriteCoordinator';
import { freshSourceKey } from '@server/lib/fresh/engine';
import {
  FreshService,
  normalizeFreshSettings,
} from '@server/lib/fresh/service';
import Settings, { getSettings } from '@server/lib/settings';
import {
  createFixtureDatabase,
  fixtureSettings,
} from '@server/test/freshFixtures';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

describe('Fresh V2 coordination and containment', () => {
  it('does not overwrite a concurrent administrative settings save during recovery', async () => {
    const database = await createFixtureDatabase();
    const shared = getSettings();
    const previous = shared.fresh;
    shared.fresh = { ...fixtureSettings, reclassificationPending: true };
    let writes = 0;
    const save = mock.method(shared, 'save', async () => {
      writes++;
    });
    let changed = false;
    const logger = mock.method(database.logger, 'logQuery', (query: string) => {
      if (!changed && query.includes('"stale"')) {
        changed = true;
        shared.fresh = { ...shared.fresh, cachedFilterName: 'Concurrent save' };
      }
    });
    try {
      const service = new FreshService(
        {
          run: async () => ({ cancelled: false }) as never,
          cancel: () => undefined,
        },
        database,
        new SynchronizationPolicy('normal')
      );
      service.configure(fixtureSettings);
      await service.sync();
      assert.equal(changed, true);
      assert.equal(shared.fresh.cachedFilterName, 'Concurrent save');
      assert.equal(shared.fresh.reclassificationPending, true);
      assert.equal(writes, 0);
    } finally {
      logger.mock.restore();
      save.mock.restore();
      shared.fresh = previous;
      await database.destroy();
    }
  });
  it('preserves the 7-day default and saved visibility while accepting the extended range', () => {
    assert.equal(new Settings().fresh.freshVisibilityDays, 7);
    for (const days of [7, 90, 91, 365])
      assert.equal(
        normalizeFreshSettings({
          ...fixtureSettings,
          freshVisibilityDays: days,
        }).freshVisibilityDays,
        days
      );
    for (const days of [0, 366, 1.5])
      assert.throws(() =>
        normalizeFreshSettings({
          ...fixtureSettings,
          freshVisibilityDays: days,
        })
      );
  });
  it('reads current health without provider calls, database writes or checkpoint advancement', async () => {
    const database = await createFixtureDatabase();
    const sourceKey = freshSourceKey(fixtureSettings);
    const now = Date.now();
    const service = new FreshService(
      {
        run: async () => assert.fail('status must not run the engine'),
        cancel: () => assert.fail('status must not cancel work'),
      },
      database,
      new SynchronizationPolicy('contained')
    );
    try {
      await database.getRepository(FreshSourceState).save(
        new FreshSourceState({
          sourceKey,
          backfillComplete: true,
          checkpoint: '50',
          lastIngestedAt: new Date(now - 3600000),
        })
      );
      await database.getRepository(FreshDiscovery).save([
        new FreshDiscovery({
          sourceKey,
          mediaType: 'movie',
          tmdbId: 1,
          eventKey: 'movie',
          title: 'Movie',
          discoveredAt: new Date(now - 86400000),
          visibleUntil: new Date(now + 86400000),
        }),
        new FreshDiscovery({
          sourceKey,
          mediaType: 'tv',
          tmdbId: 2,
          eventKey: 'season:1',
          title: 'Series',
          discoveredAt: new Date(now - 86400000),
          visibleUntil: new Date(now + 86400000),
        }),
        new FreshDiscovery({
          sourceKey,
          mediaType: 'tv',
          tmdbId: 2,
          eventKey: 'season:2',
          title: 'Series',
          discoveredAt: new Date(now - 86400000),
          visibleUntil: new Date(now + 86400000),
        }),
        new FreshDiscovery({
          sourceKey,
          mediaType: 'movie',
          tmdbId: 3,
          eventKey: 'movie',
          title: 'Expired',
          discoveredAt: new Date(now - 30 * 86400000),
          visibleUntil: new Date(now - 86400000),
        }),
      ]);
      await database.getRepository(FreshWork).save(
        ['pending', 'retry'].map(
          (outcome, i) =>
            new FreshWork({
              sourceKey,
              groupKey: 'fixture-' + i,
              mediaType: 'movie',
              title: 'Movie',
              sourceTitle: 'Movie.2026',
              outcome: outcome as 'pending' | 'retry',
              firstObservedAt: new Date(now - 86400000),
            })
        )
      );
      service.configure(fixtureSettings);
      const snapshot = async () =>
        Promise.all([
          database.getRepository(FreshSourceState).find(),
          database.getRepository(FreshDiscovery).find(),
          database.getRepository(FreshWork).find(),
        ]);
      const before = await snapshot();
      const queries = mock.method(database.logger, 'logQuery', () => undefined);
      try {
        const first = await service.status();
        const second = await service.status();
        assert.deepEqual(second, first);
        assert.equal(first.status, 'stale');
        assert.equal(first.itemCount, 2);
        assert.equal(first.pendingWork, 2);
        assert.equal(first.checkpoint, '50');
        assert.equal(first.refreshing, false);
        assert.equal(
          queries.mock.calls.length,
          8,
          'four database reads per enabled status evaluation, no status cache'
        );
        assert.ok(
          queries.mock.calls.every((call) =>
            /^\s*SELECT\b/i.test(call.arguments[0] ?? '')
          )
        );
        service.configure({ ...fixtureSettings, enabled: false });
        assert.equal((await service.status()).status, 'disabled');
        assert.equal(
          queries.mock.calls.length,
          8,
          'disabled status performs no database reads'
        );
      } finally {
        queries.mock.restore();
      }
      assert.deepEqual(await snapshot(), before);
    } finally {
      await database.destroy();
    }
  });
  it('persists content filters across settings reload without changing connection or visibility', async () => {
    const first = new Settings();
    first.fresh = {
      ...fixtureSettings,
      freshVisibilityDays: 90,
      excludeGenreIds: [16, 10762, 10766],
      excludeOriginalLanguages: ['hi'],
      minimumTmdbScore: 7,
      minimumTmdbVotes: 0,
    };
    await first.save();
    const restarted = new Settings();
    // This new fixture has no legacy migration ledger; exercise disk reload and
    // current normalization without invoking unrelated historical migrations.
    await restarted.load(undefined, true);
    assert.deepEqual(restarted.fresh, first.fresh);
    assert.equal(restarted.fresh.freshVisibilityDays, 90);
  });
  it('cannot bypass commissioning order by passing the completion flag', async () => {
    const database = await createFixtureDatabase();
    const service = new FreshService(
      {
        cancel: () => undefined,
        run: async () => {
          throw new Error('must not run');
        },
      },
      database,
      new SynchronizationPolicy('commissioning')
    );
    try {
      service.configure(fixtureSettings);
      assert.throws(() => service.sync(), /contained/);
      assert.throws(() => service.sync(true), /contained/);
    } finally {
      await database.destroy();
    }
  });
  it('joins concurrent sync callers and releases single-flight after completion', async () => {
    const database = await createFixtureDatabase();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const engine = {
      cancel: () => undefined,
      run: async () => {
        calls++;
        await gate;
        return {
          ingested: 0,
          examined: 0,
          resolved: 0,
          skipped: 0,
          retried: 0,
          backfillComplete: true,
          sourceFailed: false,
          cancelled: false,
        };
      },
    };
    try {
      const service = new FreshService(
        engine,
        database,
        new SynchronizationPolicy('normal')
      );
      service.configure(fixtureSettings);
      const first = service.sync();
      const second = service.sync();
      assert.equal(first, second);
      assert.equal(service.running(), true);
      release();
      await first;
      assert.equal(calls, 1);
      assert.equal(service.running(), false);
      await service.sync();
      assert.equal(calls, 2);
    } finally {
      await database.destroy();
    }
  });
  it('suppresses direct and startup sync in contained mode', async () => {
    const database = await createFixtureDatabase();
    let calls = 0;
    const service = new FreshService(
      {
        cancel: () => undefined,
        run: async () => {
          calls++;
          throw new Error('must not execute');
        },
      },
      database,
      new SynchronizationPolicy('contained')
    );
    try {
      service.configure(fixtureSettings);
      assert.throws(() => service.sync(), /contained/);
      service.startCatchUp();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 0);
    } finally {
      await database.destroy();
    }
  });
  it('cancels a running sync for a semantic settings change but not reordered equivalent filters', async () => {
    const database = await createFixtureDatabase();
    let begin!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let cancels = 0;
    const engine = {
      cancel: () => {
        cancels++;
      },
      run: async () => {
        begin();
        await gate;
        return {
          ingested: 0,
          examined: 0,
          resolved: 0,
          skipped: 0,
          retried: 0,
          backfillComplete: true,
          sourceFailed: false,
          cancelled: true,
        };
      },
    };
    try {
      const service = new FreshService(
        engine,
        database,
        new SynchronizationPolicy('normal')
      );
      service.configure({ ...fixtureSettings, excludeGenreIds: [16, 99] });
      const running = service.sync();
      await started;
      service.configure({ ...fixtureSettings, excludeGenreIds: [99, 16, 99] });
      assert.equal(cancels, 0);
      service.configure({
        ...fixtureSettings,
        excludeGenreIds: [99],
        minimumTmdbVotes: 100,
      });
      assert.equal(cancels, 1);
      release();
      await running;
    } finally {
      release();
      await database.destroy();
    }
  });
  it('does not start a queued sync after its settings have been superseded', async () => {
    const database = await createFixtureDatabase();
    let release!: () => void;
    let begin!: () => void;
    const held = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = backgroundDatabaseWriteCoordinator.runExclusive(
      async () => {
        begin();
        await gate;
      }
    );
    let runs = 0;
    try {
      await held;
      const service = new FreshService(
        {
          cancel: () => undefined,
          run: async () => {
            runs++;
            throw new Error('superseded sync must not start');
          },
        },
        database,
        new SynchronizationPolicy('normal')
      );
      service.configure(fixtureSettings);
      const running = service.sync();
      service.configure({ ...fixtureSettings, filterId: 8 });
      release();
      await blocker;
      await running;
      assert.equal(runs, 0);
    } finally {
      release();
      await blocker;
      await database.destroy();
    }
  });
});
