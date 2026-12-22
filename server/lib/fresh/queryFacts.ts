import type { FreshSettings } from '@server/lib/settings';
import { createHash } from 'crypto';
import { normalizeFreshContentFilters } from './filterSettings';

/** Facts describe provider evidence, not API presentation defaults. */
export interface FreshQueryFacts {
  genreIds: number[] | null;
  originalLanguage: string | null;
  voteAverage: number | null;
  voteCount: number | null;
}

/** Stable across selection order and duplicates; changes when semantics change. */
export const freshContentFilterFingerprint = (
  settings: FreshSettings
): string => {
  const filters = normalizeFreshContentFilters(settings);
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        ...filters,
        excludeGenreIds: filters.excludeGenreIds.sort((a, b) => a - b),
        excludeOriginalLanguages: filters.excludeOriginalLanguages.sort(),
      })
    )
    .digest('hex');
};

/** False requires conclusive evidence; missing or invalid required facts are unknown. */
export const evaluateFreshContentFilters = (
  facts: FreshQueryFacts,
  settings: FreshSettings
): boolean | null => {
  const filters = normalizeFreshContentFilters(settings);
  let unknown = false;
  if (filters.excludeGenreIds.length) {
    if (
      !Array.isArray(facts.genreIds) ||
      !facts.genreIds.every((id) => Number.isSafeInteger(id) && id > 0)
    )
      unknown = true;
    else if (facts.genreIds.some((id) => filters.excludeGenreIds.includes(id)))
      return false;
  }
  if (filters.excludeOriginalLanguages.length) {
    if (
      typeof facts.originalLanguage !== 'string' ||
      !/^[a-z]{2}$/.test(facts.originalLanguage)
    )
      unknown = true;
    else if (filters.excludeOriginalLanguages.includes(facts.originalLanguage))
      return false;
  }
  if (filters.minimumTmdbScore > 0) {
    if (
      typeof facts.voteAverage !== 'number' ||
      !Number.isFinite(facts.voteAverage) ||
      facts.voteAverage < 0 ||
      facts.voteAverage > 10
    )
      unknown = true;
    else if (facts.voteAverage < filters.minimumTmdbScore) return false;
  }
  if (filters.minimumTmdbVotes > 0) {
    if (!Number.isSafeInteger(facts.voteCount) || facts.voteCount! < 0)
      unknown = true;
    else if (facts.voteCount! < filters.minimumTmdbVotes) return false;
  }
  return unknown ? null : true;
};
