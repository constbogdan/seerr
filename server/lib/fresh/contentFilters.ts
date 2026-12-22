import type { FreshProviderPresentation } from '@server/lib/fresh/presentation';
import { evaluateFreshContentFilters } from '@server/lib/fresh/queryFacts';
import type { FreshSettings } from '@server/lib/settings';

export {
  freshContentFilterSchema,
  normalizeFreshContentFilters,
} from '@server/lib/fresh/filterSettings';

export const hasFreshContentFilters = (settings: FreshSettings) =>
  Boolean(
    settings.excludeGenreIds?.length ||
    settings.excludeOriginalLanguages?.length ||
    settings.minimumTmdbScore ||
    settings.minimumTmdbVotes
  );

/** Compatibility adapter for the existing snapshot path while migration is in progress. */
export const matchesFreshContentFilters = (
  metadata: Partial<FreshProviderPresentation>,
  settings: FreshSettings
): boolean =>
  evaluateFreshContentFilters(
    {
      genreIds:
        Array.isArray(metadata.genres) &&
        metadata.genres.every(
          (genre) => genre && Number.isSafeInteger(genre.id) && genre.id > 0
        )
          ? metadata.genres.map((genre) => genre.id)
          : null,
      originalLanguage:
        typeof metadata.original_language === 'string'
          ? metadata.original_language
          : null,
      voteAverage:
        typeof metadata.vote_average === 'number'
          ? metadata.vote_average
          : null,
      voteCount:
        typeof metadata.vote_count === 'number' ? metadata.vote_count : null,
    },
    settings
  ) === true;
