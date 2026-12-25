import TheMovieDb from '@server/api/themoviedb';
import {
  FreshPermanentAbsenceCache,
  freshPresentationKey,
  isFreshPermanentlyUnavailable,
  type FreshPresentationOutcome,
  type FreshProviderPresentation,
} from '@server/lib/fresh/presentation';
import {
  enrichCatalogPage,
  type CatalogMetadata,
  type CatalogSummaryProvider,
} from '@server/lib/mediaEnrichment';
import logger from '@server/logger';

type Row = {
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  title: string;
  genreIds: string | null;
  originalLanguage: string | null;
  voteAverage: number | null;
  voteCount: string | number | null;
};

const absentPresentations = new FreshPermanentAbsenceCache();

/** Enrichment happens only after the database has selected the page. */
export const resolveFreshCatalogPresentation = async (
  rows: Row[],
  locale: string,
  fixtureProvider?: CatalogSummaryProvider
): Promise<FreshPresentationOutcome> => {
  const presentations = new Map<string, FreshProviderPresentation>();
  if (!rows.length) return { presentations, permanentlyUnavailable: new Set() };
  let provider: CatalogSummaryProvider;
  try {
    provider = fixtureProvider ?? new TheMovieDb();
  } catch {
    return { presentations, permanentlyUnavailable: new Set() };
  }
  const inputs = rows.map((row) => {
    let genreIds: number[] | null = null;
    try {
      if (row.genreIds !== null) {
        const parsed: unknown = JSON.parse(row.genreIds);
        if (
          Array.isArray(parsed) &&
          parsed.every((id) => Number.isSafeInteger(id) && id > 0)
        )
          genreIds = parsed;
      }
    } catch {
      /* Leave unknown. */
    }
    const identity = { mediaType: row.mediaType, tmdbId: Number(row.tmdbId) };
    const metadata: CatalogMetadata = {
      identity,
      provider: 'tmdb',
      locale,
      title: row.title,
      originalTitle: null,
      overview: null,
      date: null,
      originalLanguage: row.originalLanguage,
      genreIds,
      genreNames: null,
      voteAverage: row.voteAverage === null ? null : Number(row.voteAverage),
      voteCount: row.voteCount === null ? null : Number(row.voteCount),
      popularity: null,
      posterPath: null,
      backdropPath: null,
      originCountries: null,
      adult: null,
      video: null,
    };
    return { identity, metadata };
  });
  let failures = 0;
  const cachedProvider: CatalogSummaryProvider = {
    getMediaSummary: (type, id, signal, language) =>
      absentPresentations.has(`${language}:${type}:${id}`)
        ? Promise.resolve(undefined)
        : provider.getMediaSummary(type, id, signal, language),
  };
  const values = await enrichCatalogPage(inputs, cachedProvider, {
    locale,
    required: ['overview', 'posterPath', 'backdropPath', 'date'],
    timeoutMs: 12000,
    onFailure: (identity, error) => {
      if (isFreshPermanentlyUnavailable(error, identity))
        absentPresentations.add(`${locale}:${freshPresentationKey(identity)}`);
      failures++;
    },
  });
  if (failures)
    logger.warn('Fresh optional page enrichment unavailable', {
      label: 'Fresh',
      failures,
    });
  rows.forEach((row, index) => {
    const value = values[index];
    if (!value) return;
    const presentation = {
      id: row.tmdbId,
      ...(value.genreIds !== null
        ? {
            genre_ids: value.genreIds,
            genres: value.genreIds.map((id) => ({ id, name: '' })),
          }
        : {}),
      ...(value.originalLanguage !== null
        ? { original_language: value.originalLanguage }
        : {}),
      ...(value.overview !== null ? { overview: value.overview } : {}),
      ...(value.popularity !== null ? { popularity: value.popularity } : {}),
      ...(value.posterPath !== null ? { poster_path: value.posterPath } : {}),
      ...(value.backdropPath !== null
        ? { backdrop_path: value.backdropPath }
        : {}),
      ...(value.voteAverage !== null
        ? { vote_average: value.voteAverage }
        : {}),
      ...(value.voteCount !== null ? { vote_count: value.voteCount } : {}),
      ...(value.originCountries !== null
        ? { origin_country: value.originCountries }
        : {}),
      ...(value.adult !== null ? { adult: value.adult } : {}),
      ...(value.video !== null ? { video: value.video } : {}),
      ...(row.mediaType === 'movie'
        ? {
            ...(value.title ? { title: value.title } : {}),
            ...(value.originalTitle
              ? { original_title: value.originalTitle }
              : {}),
            ...(value.date ? { release_date: value.date } : {}),
          }
        : {
            ...(value.title ? { name: value.title } : {}),
            ...(value.originalTitle
              ? { original_name: value.originalTitle }
              : {}),
            ...(value.date ? { first_air_date: value.date } : {}),
          }),
    } as unknown as FreshProviderPresentation;
    presentations.set(freshPresentationKey(row), presentation);
  });
  return { presentations, permanentlyUnavailable: new Set() };
};
