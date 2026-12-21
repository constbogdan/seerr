import TheMovieDb from '@server/api/themoviedb';
import type { WatchlistResponse } from '@server/interfaces/api/discoverInterfaces';
import { enrichCatalogPage } from '@server/lib/mediaEnrichment';
import { getSettings } from '@server/lib/settings';

export const WATCHLIST_ARTWORK_CONCURRENCY = 3;
export const WATCHLIST_ARTWORK_TIMEOUT_MS = 3_000;

/** Preserve the existing Watchlist projection while using neutral page enrichment. */
export const enrichWatchlistArtwork = async (
  page: WatchlistResponse,
  tmdb: Pick<TheMovieDb, 'getWatchlistArtwork'> = new TheMovieDb(),
  timeoutMs = WATCHLIST_ARTWORK_TIMEOUT_MS
): Promise<WatchlistResponse> => {
  const summaries = await enrichCatalogPage(
    page.results.map((item) => ({
      identity: { mediaType: item.mediaType, tmdbId: item.tmdbId },
    })),
    {
      getMediaSummary: (type, id, signal) =>
        tmdb.getWatchlistArtwork(type, id, signal!),
    },
    {
      locale: getSettings().main?.locale || 'en',
      required: [
        'posterPath',
        'backdropPath',
        'overview',
        'voteAverage',
        'voteCount',
        'genreIds',
        'date',
      ],
      timeoutMs,
      concurrency: WATCHLIST_ARTWORK_CONCURRENCY,
    }
  );
  return {
    ...page,
    results: page.results.map((item, index) => {
      const summary = summaries[index];
      return {
        ...item,
        ...(summary
          ? {
              overview: summary.overview,
              voteAverage: summary.voteAverage,
              voteCount: summary.voteCount,
              genreIds: item.genreIds ?? summary.genreIds,
            }
          : {}),
        artwork: summary
          ? {
              posterPath: summary.posterPath,
              backdropPath: summary.backdropPath,
              ...(item.mediaType === 'movie'
                ? { releaseDate: summary.date }
                : { firstAirDate: summary.date }),
            }
          : null,
      };
    }),
  };
};
