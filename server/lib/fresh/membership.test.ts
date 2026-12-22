import FreshDiscovery from '@server/entity/FreshDiscovery';
import { getFreshMembership } from '@server/lib/fresh/membership';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import {
  createFixtureDatabase,
  fixtureSettings,
} from '@server/test/freshFixtures';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DataSource } from 'typeorm';

describe('targeted Fresh membership', () => {
  let database: DataSource;
  const now = new Date('2026-12-08T12:00:00Z');
  const movie = (tmdbId: number) => ({ mediaType: 'movie' as const, tmdbId });
  const tv = (tmdbId: number) => ({ mediaType: 'tv' as const, tmdbId });
  const add = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    ageDays = 1,
    sourceKey = freshSourceKey(fixtureSettings)
  ) =>
    database.getRepository(FreshDiscovery).save(
      new FreshDiscovery({
        sourceKey,
        mediaType,
        tmdbId,
        eventKey: mediaType === 'movie' ? 'movie' : 'series',
        title: `Fixture ${tmdbId}`,
        discoveredAt: new Date(now.getTime() - ageDays * 86400000),
        visibleUntil: new Date(now.getTime() + 86400000),
      })
    );

  beforeEach(async () => {
    database = await createFixtureDatabase();
    await database.query(
      'CREATE TABLE blocklist ("tmdbId" integer, "mediaType" varchar, UNIQUE ("tmdbId", "mediaType"))'
    );
  });
  afterEach(async () => database.destroy());

  it('uses the default feed source, cutoff and blocklist on typed requested keys without provider work', async () => {
    await add('movie', 1);
    await add('tv', 1);
    await add('movie', 2, 100);
    await add('movie', 3);
    await add('movie', 4, 1, 'other-source');
    await database.query(
      'INSERT INTO blocklist ("tmdbId", "mediaType") VALUES (3, ?)',
      ['movie']
    );
    let providerCalls = 0;
    let queries = 0;
    database.logger.logQuery = () => {
      queries++;
    };
    const result = await getFreshMembership(
      [movie(1), tv(1), movie(2), movie(3), movie(4)],
      'en',
      {
        database,
        settings: { ...fixtureSettings },
        now,
        present: async () => {
          providerCalls++;
          return {
            presentations: new Map(),
            permanentlyUnavailable: new Set(),
          };
        },
      }
    );
    assert.deepEqual(
      [...result.values()],
      ['member', 'member', 'absent', 'absent', 'absent']
    );
    assert.equal(providerCalls, 0);
    assert.equal(queries, 1);
  });

  it('reuses content-filter predicate and treats transient metadata gaps as unknown', async () => {
    for (const id of [1, 2, 3, 4]) await add('movie', id);
    const settings = { ...fixtureSettings, minimumTmdbScore: 7 };
    const fingerprint = freshContentFilterFingerprint(settings);
    const repository = database.getRepository(FreshDiscovery);
    await repository.update(
      { tmdbId: 1 },
      { matchesContentFilters: true, contentFilterFingerprint: fingerprint }
    );
    await repository.update(
      { tmdbId: 2 },
      { matchesContentFilters: false, contentFilterFingerprint: fingerprint }
    );
    await repository.update(
      { tmdbId: 3 },
      { matchesContentFilters: null, contentFilterFingerprint: fingerprint }
    );
    await repository.update(
      { tmdbId: 4 },
      {
        matchesContentFilters: null,
        contentFilterFingerprint: fingerprint,
        metadataUnavailableAt: now,
      }
    );
    let queries = 0;
    let providerBatches = 0;
    database.logger.logQuery = () => {
      queries++;
    };
    const result = await getFreshMembership(
      [movie(1), movie(2), movie(3), movie(4), movie(5)],
      'en',
      {
        database,
        settings,
        now,
        present: async () => {
          providerBatches++;
          return {
            presentations: new Map(),
            permanentlyUnavailable: new Set(),
          };
        },
      }
    );
    assert.equal(queries, 1);
    assert.equal(providerBatches, 0);
    assert.deepEqual(
      [...result.values()],
      ['member', 'absent', 'unknown', 'unknown', 'absent']
    );
  });

  it('returns no members when Fresh is disabled without querying candidates', async () => {
    await add('movie', 1);
    const result = await getFreshMembership([movie(1)], 'en', {
      database,
      settings: { ...fixtureSettings, enabled: false },
      now,
    });
    assert.equal(result.get('movie:1'), 'absent');
  });
});
