import {
  evaluateFreshContentFilters,
  freshContentFilterFingerprint,
} from '@server/lib/fresh/queryFacts';
import { fixtureSettings } from '@server/test/freshFixtures';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('Fresh persisted query facts', () => {
  const missing = {
    genreIds: null,
    originalLanguage: null,
    voteAverage: null,
    voteCount: null,
  };
  it('distinguishes no active filters, unknown and conclusive exclusion', () => {
    assert.equal(evaluateFreshContentFilters(missing, fixtureSettings), true);
    const settings = {
      ...fixtureSettings,
      excludeGenreIds: [16],
      minimumTmdbVotes: 100,
    };
    assert.equal(evaluateFreshContentFilters(missing, settings), null);
    assert.equal(
      evaluateFreshContentFilters({ ...missing, genreIds: [16] }, settings),
      false
    );
    assert.equal(
      evaluateFreshContentFilters(
        { ...missing, genreIds: [], voteCount: 0 },
        settings
      ),
      false
    );
    assert.equal(
      evaluateFreshContentFilters(
        { ...missing, genreIds: [], voteCount: 100 },
        settings
      ),
      true
    );
  });
  it('treats malformed values as unknown rather than fabricated exclusions', () => {
    assert.equal(
      evaluateFreshContentFilters(
        { ...missing, voteAverage: NaN },
        { ...fixtureSettings, minimumTmdbScore: 5 }
      ),
      null
    );
    assert.equal(
      evaluateFreshContentFilters(
        { ...missing, voteAverage: 0 },
        { ...fixtureSettings, minimumTmdbScore: 5 }
      ),
      false
    );
    assert.equal(
      evaluateFreshContentFilters(
        { ...missing, genreIds: [] },
        { ...fixtureSettings, excludeGenreIds: [16] }
      ),
      true
    );
  });
  it('normalizes equivalent filter configurations without including visibility', () => {
    const first = {
      ...fixtureSettings,
      excludeGenreIds: [99, 16, 99],
      excludeOriginalLanguages: ['fr', 'en'],
    };
    const second = {
      ...fixtureSettings,
      freshVisibilityDays: 99,
      excludeGenreIds: [16, 99],
      excludeOriginalLanguages: ['en', 'fr'],
    };
    assert.equal(
      freshContentFilterFingerprint(first),
      freshContentFilterFingerprint(second)
    );
    assert.notEqual(
      freshContentFilterFingerprint(first),
      freshContentFilterFingerprint({ ...second, minimumTmdbVotes: 1 })
    );
  });
});
