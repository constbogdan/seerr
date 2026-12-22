import ExternalAPI from '@server/api/externalapi';
import type { TvShowProvider } from '@server/api/provider';
import { BoundedRequestCoordinator } from '@server/lib/boundedRequestCoordinator';
import type { CacheStore } from '@server/lib/cache';
import cacheManager from '@server/lib/cache';
import { getSettings } from '@server/lib/settings';
import { sortBy } from 'lodash';
import type {
  TmdbCollection,
  TmdbCompanySearchResponse,
  TmdbExternalIdResponse,
  TmdbGenre,
  TmdbGenresResult,
  TmdbKeyword,
  TmdbKeywordSearchResponse,
  TmdbLanguage,
  TmdbMediaSummary,
  TmdbMovieDetails,
  TmdbMovieResult,
  TmdbNetwork,
  TmdbPersonCombinedCredits,
  TmdbPersonDetails,
  TmdbProductionCompany,
  TmdbRegion,
  TmdbSearchMovieResponse,
  TmdbSearchMultiResponse,
  TmdbSearchTvResponse,
  TmdbSeasonWithEpisodes,
  TmdbTvDetails,
  TmdbTvScanDetails,
  TmdbUpcomingMoviesResponse,
  TmdbWatchProviderDetails,
  TmdbWatchProviderRegion,
} from './interfaces';

interface SearchOptions {
  query: string;
  page?: number;
  includeAdult?: boolean;
  language?: string;
}

interface SingleSearchOptions extends SearchOptions {
  year?: number;
  /** Broader Movie release-year evidence; does not change primary-year callers. */
  releaseYear?: number;
}

const CommonSortOptionsIterable = [
  'popularity.desc',
  'popularity.asc',
  'vote_average.desc',
  'vote_average.asc',
  'vote_count.desc',
  'vote_count.asc',
] as const;

export const MovieSortOptionsIterable = [
  ...CommonSortOptionsIterable,
  'release_date.desc',
  'release_date.asc',
  'revenue.desc',
  'revenue.asc',
  'primary_release_date.desc',
  'primary_release_date.asc',
  'original_title.desc',
  'original_title.asc',
] as const;

export const TvSortOptionsIterable = [
  ...CommonSortOptionsIterable,
  'first_air_date.desc',
  'first_air_date.asc',
  'original_name.desc',
  'original_name.asc',
] as const;

export type MovieSortOptions = (typeof MovieSortOptionsIterable)[number];
export type TvSortOptions = (typeof TvSortOptionsIterable)[number];
export type SortOptions = MovieSortOptions | TvSortOptions;

export interface TmdbCertificationResponse {
  certifications: {
    [country: string]: {
      certification: string;
      meaning?: string;
      order?: number;
    }[];
  };
}

interface DiscoverMovieOptions {
  page?: number;
  includeAdult?: boolean;
  includeVideo?: boolean;
  language?: string;
  primaryReleaseDateGte?: string;
  primaryReleaseDateLte?: string;
  withRuntimeGte?: string;
  withRuntimeLte?: string;
  voteAverageGte?: string;
  voteAverageLte?: string;
  voteCountGte?: string;
  voteCountLte?: string;
  originalLanguage?: string;
  genre?: string;
  studio?: string;
  keywords?: string;
  excludeKeywords?: string;
  sortBy?: MovieSortOptions;
  watchRegion?: string;
  watchProviders?: string;
  certification?: string;
  certificationGte?: string;
  certificationLte?: string;
  certificationCountry?: string;
}

interface DiscoverTvOptions {
  page?: number;
  language?: string;
  firstAirDateGte?: string;
  firstAirDateLte?: string;
  withRuntimeGte?: string;
  withRuntimeLte?: string;
  voteAverageGte?: string;
  voteAverageLte?: string;
  voteCountGte?: string;
  voteCountLte?: string;
  includeEmptyReleaseDate?: boolean;
  originalLanguage?: string;
  genre?: string;
  network?: number;
  keywords?: string;
  excludeKeywords?: string;
  sortBy?: TvSortOptions;
  watchRegion?: string;
  watchProviders?: string;
  withStatus?: string; // Returning Series: 0 Planned: 1 In Production: 2 Ended: 3 Cancelled: 4 Pilot: 5
  certification?: string;
  certificationGte?: string;
  certificationLte?: string;
  certificationCountry?: string;
}

const TV_DETAILS_TTL = 43200;
const DEFAULT_TMDB_TIMEOUT_MS = 10_000;
const TMDB_MAX_CONCURRENCY = 4;
const TMDB_MAX_PENDING_REQUESTS = 200;
const TMDB_MAX_REQUEST_STARTS_PER_SECOND = 50;

const tmdbInFlight = new Map<string, Promise<unknown>>();

export const tmdbRequestCoordinator = new BoundedRequestCoordinator({
  maxConcurrency: TMDB_MAX_CONCURRENCY,
  maxPending: TMDB_MAX_PENDING_REQUESTS,
  maxStartsPerInterval: TMDB_MAX_REQUEST_STARTS_PER_SECOND,
  intervalMs: 1000,
});

// Scan lookups read an entry once and never again.
const SCAN_TTL = 900;

const TV_DETAILS_APPEND_TO_RESPONSE =
  'aggregate_credits,credits,external_ids,keywords,videos,content_ratings,watch/providers';

const TV_SCAN_APPEND_TO_RESPONSE = 'keywords,external_ids';

type ExternalIdLookup =
  | {
      externalId: string;
      type: 'imdb';
      language?: string;
    }
  | {
      externalId: number;
      type: 'tvdb';
      language?: string;
    };

// Nothing anywhere reads aggregate_credits.crew or credits.cast.
const stripUnreadTvCredits = <T>(data: T): T => {
  const show = data as {
    aggregate_credits?: { crew?: unknown };
    credits?: { cast?: unknown };
  };

  delete show.aggregate_credits?.crew;
  delete show.credits?.cast;

  return data;
};

class TheMovieDb extends ExternalAPI implements TvShowProvider {
  private scanCache = cacheManager.getCache('tmdbscan').data;
  private locale: string;
  private discoverRegion?: string;
  private originalLanguage?: string;
  constructor({
    discoverRegion,
    originalLanguage,
  }: { discoverRegion?: string; originalLanguage?: string } = {}) {
    const configuredTimeout = getSettings().network.apiRequestTimeout;
    const timeout =
      Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : DEFAULT_TMDB_TIMEOUT_MS;
    super(
      'https://api.themoviedb.org/3',
      {
        api_key: '431a8708161bcd1f1fbe7536137e61ed',
      },
      {
        nodeCache: cacheManager.getCache('tmdb').data,
        timeout,
        rateLimit: {
          maxRequests: 20,
          maxRPS: 50,
        },
        inFlight: tmdbInFlight,
        requestCoordinator: tmdbRequestCoordinator,
      }
    );
    this.locale = getSettings().main?.locale || 'en';
    this.discoverRegion = discoverRegion;
    this.originalLanguage = originalLanguage;
  }

  public searchMulti = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
  }: SearchOptions): Promise<TmdbSearchMultiResponse> => {
    try {
      const data = await this.get<TmdbSearchMultiResponse>('/search/multi', {
        params: { query, page, include_adult: includeAdult, language },
      });

      return data;
    } catch {
      return {
        page: 1,
        results: [],
        total_pages: 1,
        total_results: 0,
      };
    }
  };

  public searchMovies = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
    year,
  }: SingleSearchOptions): Promise<TmdbSearchMovieResponse> => {
    try {
      const data = await this.get<TmdbSearchMovieResponse>('/search/movie', {
        params: {
          query,
          page,
          include_adult: includeAdult,
          language,
          primary_release_year: year,
        },
      });

      return data;
    } catch {
      return {
        page: 1,
        results: [],
        total_pages: 1,
        total_results: 0,
      };
    }
  };

  /** Fresh identity resolution must distinguish an empty result from an
   * unavailable provider, so this intentionally preserves provider errors. */
  public searchMoviesStrict = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
    year,
    releaseYear,
  }: SingleSearchOptions): Promise<TmdbSearchMovieResponse> =>
    this.get<TmdbSearchMovieResponse>('/search/movie', {
      params: {
        query,
        page,
        include_adult: includeAdult,
        language,
        primary_release_year: year,
        year: releaseYear,
      },
    });

  public searchTvShows = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
    year,
  }: SingleSearchOptions): Promise<TmdbSearchTvResponse> => {
    try {
      const data = await this.get<TmdbSearchTvResponse>('/search/tv', {
        params: {
          query,
          page,
          include_adult: includeAdult,
          language,
          first_air_date_year: year,
        },
      });

      return data;
    } catch {
      return {
        page: 1,
        results: [],
        total_pages: 1,
        total_results: 0,
      };
    }
  };

  /** Error-preserving counterpart used by the durable Fresh resolver. */
  public searchTvShowsStrict = async ({
    query,
    page = 1,
    includeAdult = false,
    language = this.locale,
    year,
  }: SingleSearchOptions): Promise<TmdbSearchTvResponse> =>
    this.get<TmdbSearchTvResponse>('/search/tv', {
      params: {
        query,
        page,
        include_adult: includeAdult,
        language,
        first_air_date_year: year,
      },
    });

  /** Cached, error-preserving alias evidence for automatic discovery. */
  public getDiscoveryAliases = async (
    mediaType: 'movie' | 'tv',
    id: number
  ): Promise<string[]> => {
    const response = await this.get<{
      id: number;
      titles?: { title: string }[];
      results?: { title: string }[];
    }>(`/${mediaType}/${id}/alternative_titles`);
    const titles = response.titles ?? response.results;
    if (
      response.id !== id ||
      !Array.isArray(titles) ||
      titles.some((value) => typeof value.title !== 'string')
    )
      throw new Error('Invalid TMDB alias response');
    return titles.map((value) => value.title);
  };

  public getPerson = async ({
    personId,
    language = this.locale,
  }: {
    personId: number;
    language?: string;
  }): Promise<TmdbPersonDetails> => {
    try {
      const data = await this.get<TmdbPersonDetails>(`/person/${personId}`, {
        params: { language },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch person details: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getPersonCombinedCredits = async ({
    personId,
    language = this.locale,
  }: {
    personId: number;
    language?: string;
  }): Promise<TmdbPersonCombinedCredits> => {
    try {
      const data = await this.get<TmdbPersonCombinedCredits>(
        `/person/${personId}/combined_credits`,
        {
          params: { language },
        }
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch person combined credits: ${e.message}`,
        { cause: e }
      );
    }
  };

  // Public base metadata only. The shared transport is deliberately not tied
  // to a single caller's signal: an identical request may serve another caller.
  // Queued work is removed only after its last shared consumer detaches.
  public getMediaSummary = (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    signal?: AbortSignal,
    language: string = this.locale,
    onObservation?: (observedAt: number | undefined) => void
  ): Promise<TmdbMediaSummary> => {
    if (
      !Number.isSafeInteger(tmdbId) ||
      tmdbId <= 0 ||
      !['movie', 'tv'].includes(mediaType)
    ) {
      return Promise.reject(new Error('Invalid catalog identity'));
    }
    if (signal?.aborted)
      return Promise.reject(new Error('Catalog request cancelled'));
    const validate = (data: TmdbMediaSummary) => {
      if (
        !data ||
        data.id !== tmdbId ||
        ('media_type' in data && data.media_type !== mediaType)
      ) {
        throw new Error('Invalid catalog response identity');
      }
      return data;
    };
    const request = this.get<TmdbMediaSummary>(
      `/${mediaType}/${tmdbId}`,
      { params: { language } },
      43200,
      { transform: validate, signal, onObservation }
    ).then(validate);
    return request;
  };

  /** Optional images request for selected headers, never implicit in summary retrieval. */
  public getMediaImages = (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    language: string,
    signal?: AbortSignal
  ): Promise<unknown> => {
    if (
      !Number.isSafeInteger(tmdbId) ||
      tmdbId <= 0 ||
      !['movie', 'tv'].includes(mediaType)
    ) {
      return Promise.reject(new Error('Invalid catalog identity'));
    }
    if (signal?.aborted)
      return Promise.reject(new Error('Catalog request cancelled'));
    const baseLanguage = language.split('-')[0].toLowerCase();
    const languages = [...new Set([baseLanguage, 'en', 'null'])].join(',');
    return this.get<{ id: number }>(
      `/${mediaType}/${tmdbId}/images`,
      {
        params: { language: baseLanguage, include_image_language: languages },
      },
      43200,
      {
        signal,
        transform: (data) => {
          if (!data || data.id !== tmdbId)
            throw new Error('Invalid catalog image identity');
          return data;
        },
      }
    );
  };

  // Compatibility wrapper for existing Watchlist callers.
  public getWatchlistArtwork = (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    signal: AbortSignal
  ) => this.getMediaSummary(mediaType, tmdbId, signal);

  public getMovie = async ({
    movieId,
    language = this.locale,
    onObservation,
  }: {
    movieId: number;
    language?: string;
    onObservation?: (observedAt: number | undefined) => void;
  }): Promise<TmdbMovieDetails> => {
    try {
      const data = await this.get<TmdbMovieDetails>(
        `/movie/${movieId}`,
        {
          params: {
            language,
            append_to_response:
              'credits,external_ids,videos,keywords,release_dates,watch/providers',
            include_video_language: language,
          },
        },
        43200,
        { onObservation }
      );

      if (
        (!language || !language.startsWith('en')) &&
        !data.videos?.results?.some((video) => video.type === 'Trailer')
      ) {
        try {
          const fallback = await this.get<TmdbMovieDetails>(
            `/movie/${movieId}`,
            {
              params: {
                language,
                append_to_response: 'videos',
                include_video_language: 'en',
              },
            },
            43200
          );

          const localizedVideos = data.videos?.results ?? [];
          const localizedVideoKeys = new Set(
            localizedVideos.map((video) => video.key)
          );
          const englishFallbackTrailers =
            fallback.videos?.results?.filter(
              (video) =>
                video.type === 'Trailer' && !localizedVideoKeys.has(video.key)
            ) ?? [];

          if (englishFallbackTrailers.length > 0) {
            data.videos = {
              ...(data.videos ?? { results: [] }),
              results: [...localizedVideos, ...englishFallbackTrailers],
            };
          }
        } catch {
          // Ignore trailer fallback failures; return the original data.
        }
      }

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch movie details: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getMovieForScan = async ({
    movieId,
    language = this.locale,
  }: {
    movieId: number;
    language?: string;
  }): Promise<TmdbMovieResult> => {
    try {
      return await this.get<TmdbMovieResult>(
        `/movie/${movieId}`,
        { params: { language } },
        SCAN_TTL,
        { cache: this.scanCache }
      );
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch movie scan details: ${e.message}`,
        { cause: e }
      );
    }
  };

  // Collection recovery needs a new observation, not a re-timestamped display
  // or scan cache hit. Keep the shared timeout/rate/concurrency controls, but
  // neither read nor populate those caches, and request no appended metadata.
  public async getMovieCollectionMembership(movieId: number): Promise<{
    id: number;
    belongs_to_collection?: unknown;
  }> {
    try {
      const response = await tmdbRequestCoordinator.schedule(() =>
        this.axios.get<{ id: number; belongs_to_collection?: unknown }>(
          `/movie/${movieId}`,
          { params: { language: 'en' } }
        )
      );
      return response.data;
    } catch (error) {
      throw new Error('Failed to fetch fresh Movie collection membership', {
        cause: error,
      });
    }
  }

  // The append list is part of the cache key, so full and narrow entries differ.
  private getTvShowDetails = async <T>({
    tvId,
    language,
    appendToResponse,
    includeVideoLanguage,
    ttl,
    cache,
    onObservation,
  }: {
    tvId: number;
    language?: string;
    appendToResponse: string;
    includeVideoLanguage?: string;
    ttl: number;
    cache?: CacheStore;
    onObservation?: (observedAt: number | undefined) => void;
  }): Promise<T> =>
    this.get<T>(
      `/tv/${tvId}`,
      {
        params: {
          language,
          append_to_response: appendToResponse,
          ...(includeVideoLanguage
            ? { include_video_language: includeVideoLanguage }
            : {}),
        },
      },
      ttl,
      { cache, transform: stripUnreadTvCredits, onObservation }
    );

  public getTvShow = async ({
    tvId,
    language = this.locale,
    onObservation,
  }: {
    tvId: number;
    language?: string;
    onObservation?: (observedAt: number | undefined) => void;
  }): Promise<TmdbTvDetails> => {
    try {
      const data = await this.getTvShowDetails<TmdbTvDetails>({
        tvId,
        language,
        appendToResponse: TV_DETAILS_APPEND_TO_RESPONSE,
        includeVideoLanguage: language,
        ttl: TV_DETAILS_TTL,
        onObservation,
      });

      if (
        (!language || !language.startsWith('en')) &&
        !data.videos?.results?.some((video) => video.type === 'Trailer')
      ) {
        try {
          const fallback = await this.getTvShowDetails<TmdbTvDetails>({
            tvId,
            language,
            appendToResponse: 'videos',
            includeVideoLanguage: 'en',
            ttl: TV_DETAILS_TTL,
          });

          const localizedVideos = data.videos?.results ?? [];
          const localizedVideoKeys = new Set(
            localizedVideos.map((video) => video.key)
          );
          const englishFallbackTrailers =
            fallback.videos?.results?.filter(
              (video) =>
                video.type === 'Trailer' && !localizedVideoKeys.has(video.key)
            ) ?? [];

          if (englishFallbackTrailers.length > 0) {
            data.videos = {
              ...(data.videos ?? { results: [] }),
              results: [...localizedVideos, ...englishFallbackTrailers],
            };
          }
        } catch {
          // Ignore trailer fallback failures; return the original data.
        }
      }

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV show details: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getTvShowForScan = async ({
    tvId,
    language = this.locale,
  }: {
    tvId: number;
    language?: string;
  }): Promise<TmdbTvScanDetails> => {
    try {
      return await this.getTvShowDetails<TmdbTvScanDetails>({
        tvId,
        language,
        appendToResponse: TV_SCAN_APPEND_TO_RESPONSE,
        ttl: SCAN_TTL,
        cache: this.scanCache,
      });
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV show scan details: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getTvSeason = async ({
    tvId,
    seasonNumber,
    language,
  }: {
    tvId: number;
    seasonNumber: number;
    language?: string;
  }): Promise<TmdbSeasonWithEpisodes> => {
    try {
      const data = await this.get<TmdbSeasonWithEpisodes>(
        `/tv/${tvId}/season/${seasonNumber}`,
        {
          params: {
            language,
            append_to_response: 'external_ids',
          },
        }
      );

      data.episodes = data.episodes.map((episode) => {
        if (episode.still_path) {
          episode.still_path = `https://image.tmdb.org/t/p/original/${episode.still_path}`;
        }
        return episode;
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV show details: ${e.message}`, {
        cause: e,
      });
    }
  };

  public async getMovieRecommendations({
    movieId,
    page = 1,
    language = this.locale,
  }: {
    movieId: number;
    page?: number;
    language?: string;
  }): Promise<TmdbSearchMovieResponse> {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/movie/${movieId}/recommendations`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover movies: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getMovieSimilar({
    movieId,
    page = 1,
    language = this.locale,
  }: {
    movieId: number;
    page?: number;
    language?: string;
  }): Promise<TmdbSearchMovieResponse> {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/movie/${movieId}/similar`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover movies: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getMoviesByKeyword({
    keywordId,
    page = 1,
    language = this.locale,
  }: {
    keywordId: number;
    page?: number;
    language?: string;
  }): Promise<TmdbSearchMovieResponse> {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/keyword/${keywordId}/movies`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch movies by keyword: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getTvRecommendations({
    tvId,
    page = 1,
    language = this.locale,
  }: {
    tvId: number;
    page?: number;
    language?: string;
  }): Promise<TmdbSearchTvResponse> {
    try {
      const data = await this.get<TmdbSearchTvResponse>(
        `/tv/${tvId}/recommendations`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV recommendations: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getTvSimilar({
    tvId,
    page = 1,
    language = this.locale,
  }: {
    tvId: number;
    page?: number;
    language?: string;
  }): Promise<TmdbSearchTvResponse> {
    try {
      const data = await this.get<TmdbSearchTvResponse>(`/tv/${tvId}/similar`, {
        params: {
          page,
          language,
        },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV similar: ${e.message}`, {
        cause: e,
      });
    }
  }

  public getDiscoverMovies = async ({
    sortBy = 'popularity.desc',
    page = 1,
    includeAdult = false,
    includeVideo = true,
    language = this.locale,
    primaryReleaseDateGte,
    primaryReleaseDateLte,
    originalLanguage,
    genre,
    studio,
    keywords,
    excludeKeywords,
    withRuntimeGte,
    withRuntimeLte,
    voteAverageGte,
    voteAverageLte,
    voteCountGte,
    voteCountLte,
    watchProviders,
    watchRegion,
    certification,
    certificationGte,
    certificationLte,
    certificationCountry,
  }: DiscoverMovieOptions = {}): Promise<TmdbSearchMovieResponse> => {
    try {
      const defaultFutureDate = new Date(
        Date.now() + 1000 * 60 * 60 * 24 * (365 * 1.5)
      )
        .toISOString()
        .split('T')[0];

      const defaultPastDate = new Date('1900-01-01')
        .toISOString()
        .split('T')[0];

      const data = await this.get<TmdbSearchMovieResponse>('/discover/movie', {
        params: {
          sort_by: sortBy,
          page,
          include_adult: includeAdult,
          include_video: includeVideo,
          language,
          region: this.discoverRegion || '',
          with_original_language:
            originalLanguage && originalLanguage !== 'all'
              ? originalLanguage
              : originalLanguage === 'all'
                ? undefined
                : this.originalLanguage,
          // Set our release date values, but check if one is set and not the other,
          // so we can force a past date or a future date. TMDB Requires both values if one is set!
          'primary_release_date.gte':
            !primaryReleaseDateGte && primaryReleaseDateLte
              ? defaultPastDate
              : primaryReleaseDateGte,
          'primary_release_date.lte':
            !primaryReleaseDateLte && primaryReleaseDateGte
              ? defaultFutureDate
              : primaryReleaseDateLte,
          with_genres: genre,
          with_companies: studio,
          with_keywords: keywords,
          without_keywords: excludeKeywords,
          'with_runtime.gte': withRuntimeGte,
          'with_runtime.lte': withRuntimeLte,
          'vote_average.gte': voteAverageGte,
          'vote_average.lte': voteAverageLte,
          'vote_count.gte': voteCountGte,
          'vote_count.lte': voteCountLte,
          watch_region: watchRegion,
          with_watch_providers: watchProviders,
          certification: certification,
          'certification.gte': certificationGte,
          'certification.lte': certificationLte,
          certification_country: certificationCountry,
        },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover movies: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getDiscoverTv = async ({
    sortBy = 'popularity.desc',
    page = 1,
    language = this.locale,
    firstAirDateGte,
    firstAirDateLte,
    includeEmptyReleaseDate = false,
    originalLanguage,
    genre,
    network,
    keywords,
    excludeKeywords,
    withRuntimeGte,
    withRuntimeLte,
    voteAverageGte,
    voteAverageLte,
    voteCountGte,
    voteCountLte,
    watchProviders,
    watchRegion,
    withStatus,
    certification,
    certificationGte,
    certificationLte,
    certificationCountry,
  }: DiscoverTvOptions = {}): Promise<TmdbSearchTvResponse> => {
    try {
      const defaultFutureDate = new Date(
        Date.now() + 1000 * 60 * 60 * 24 * (365 * 1.5)
      )
        .toISOString()
        .split('T')[0];

      const defaultPastDate = new Date('1900-01-01')
        .toISOString()
        .split('T')[0];

      const data = await this.get<TmdbSearchTvResponse>('/discover/tv', {
        params: {
          sort_by: sortBy,
          page,
          language,
          region: this.discoverRegion || '',
          // Set our release date values, but check if one is set and not the other,
          // so we can force a past date or a future date. TMDB Requires both values if one is set!
          'first_air_date.gte':
            !firstAirDateGte && firstAirDateLte
              ? defaultPastDate
              : firstAirDateGte,
          'first_air_date.lte':
            !firstAirDateLte && firstAirDateGte
              ? defaultFutureDate
              : firstAirDateLte,
          with_original_language:
            originalLanguage && originalLanguage !== 'all'
              ? originalLanguage
              : originalLanguage === 'all'
                ? undefined
                : this.originalLanguage,
          include_null_first_air_dates: includeEmptyReleaseDate,
          with_genres: genre,
          with_networks: network,
          with_keywords: keywords,
          without_keywords: excludeKeywords,
          'with_runtime.gte': withRuntimeGte,
          'with_runtime.lte': withRuntimeLte,
          'vote_average.gte': voteAverageGte,
          'vote_average.lte': voteAverageLte,
          'vote_count.gte': voteCountGte,
          'vote_count.lte': voteCountLte,
          with_watch_providers: watchProviders,
          watch_region: watchRegion,
          with_status: withStatus,
          certification: certification,
          'certification.gte': certificationGte,
          'certification.lte': certificationLte,
          certification_country: certificationCountry,
        },
      });

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch discover TV: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getUpcomingMovies = async ({
    page = 1,
    language = this.locale,
  }: {
    page: number;
    language: string;
  }): Promise<TmdbUpcomingMoviesResponse> => {
    try {
      const data = await this.get<TmdbUpcomingMoviesResponse>(
        '/movie/upcoming',
        {
          params: {
            page,
            language,
            region: this.discoverRegion,
            originalLanguage: this.originalLanguage,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch upcoming movies: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getAllTrending = async ({
    page = 1,
    timeWindow = 'day',
    language = this.locale,
  }: {
    page?: number;
    timeWindow?: 'day' | 'week';
    language?: string;
  } = {}): Promise<TmdbSearchMultiResponse> => {
    try {
      const data = await this.get<TmdbSearchMultiResponse>(
        `/trending/all/${timeWindow}`,
        {
          params: {
            page,
            language,
            region: this.discoverRegion,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch all trending: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getMovieTrending = async ({
    page = 1,
    timeWindow = 'day',
    language = this.locale,
  }: {
    page?: number;
    timeWindow?: 'day' | 'week';
    language?: string;
  } = {}): Promise<TmdbSearchMovieResponse> => {
    try {
      const data = await this.get<TmdbSearchMovieResponse>(
        `/trending/movie/${timeWindow}`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch all trending: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getTvTrending = async ({
    page = 1,
    timeWindow = 'day',
    language = this.locale,
  }: {
    page?: number;
    timeWindow?: 'day' | 'week';
    language?: string;
  } = {}): Promise<TmdbSearchTvResponse> => {
    try {
      const data = await this.get<TmdbSearchTvResponse>(
        `/trending/tv/${timeWindow}`,
        {
          params: {
            page,
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch all trending: ${e.message}`, {
        cause: e,
      });
    }
  };

  public async getByExternalId(
    lookup: ExternalIdLookup
  ): Promise<TmdbExternalIdResponse> {
    return this.findByExternalId(lookup);
  }

  public async getByExternalIdForScan(
    lookup: ExternalIdLookup
  ): Promise<TmdbExternalIdResponse> {
    return this.findByExternalId(lookup, this.scanCache, SCAN_TTL);
  }

  // Omitting ttl here silently falls back to DEFAULT_TTL, regardless of tier.
  private async findByExternalId(
    { externalId, type, language = this.locale }: ExternalIdLookup,
    cache?: CacheStore,
    ttl?: number
  ): Promise<TmdbExternalIdResponse> {
    try {
      return await this.get<TmdbExternalIdResponse>(
        `/find/${externalId}`,
        {
          params: {
            external_source: type === 'imdb' ? 'imdb_id' : 'tvdb_id',
            language,
          },
        },
        ttl,
        { cache }
      );
    } catch (e) {
      throw new Error(`[TMDB] Failed to find by external ID: ${e.message}`, {
        cause: e,
      });
    }
  }

  // A /find hit can be stale, so confirm the matched id still exists.
  public async resolveImdbIdForScan({
    imdbId,
  }: {
    imdbId: string;
  }): Promise<number> {
    try {
      const extResponse = await this.findByExternalId(
        { externalId: imdbId, type: 'imdb' },
        this.scanCache,
        SCAN_TTL
      );

      if (extResponse.movie_results[0]) {
        return await this.assertMovieExistsForScan(
          extResponse.movie_results[0].id
        );
      }

      if (extResponse.tv_results[0]) {
        const tvShow = await this.getTvShowForScan({
          tvId: extResponse.tv_results[0].id,
        });

        return tvShow.id;
      }

      throw new Error(`No movie or show returned from API for ID ${imdbId}`);
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to find media using external IMDb ID: ${e.message}`,
        { cause: e }
      );
    }
  }

  private async assertMovieExistsForScan(movieId: number): Promise<number> {
    const data = await this.get<{ id: number }>(
      `/movie/${movieId}`,
      {},
      SCAN_TTL,
      { cache: this.scanCache }
    );

    return data.id;
  }

  private async resolveTvdbId(
    tvdbId: number,
    cache?: CacheStore,
    ttl?: number
  ): Promise<number> {
    const extResponse = await this.findByExternalId(
      { externalId: tvdbId, type: 'tvdb' },
      cache,
      ttl
    );

    if (!extResponse.tv_results[0]) {
      throw new Error(`No show returned from API for ID ${tvdbId}`);
    }

    return extResponse.tv_results[0].id;
  }

  public async getShowByTvdbId({
    tvdbId,
    language = this.locale,
  }: {
    tvdbId: number;
    language?: string;
  }): Promise<TmdbTvDetails> {
    try {
      return await this.getTvShow({
        tvId: await this.resolveTvdbId(tvdbId),
        language,
      });
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to get TV show using the external TVDB ID: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getShowByTvdbIdForScan({
    tvdbId,
    language = this.locale,
  }: {
    tvdbId: number;
    language?: string;
  }): Promise<TmdbTvScanDetails> {
    try {
      return await this.getTvShowForScan({
        tvId: await this.resolveTvdbId(tvdbId, this.scanCache, SCAN_TTL),
        language,
      });
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to get TV show using the external TVDB ID: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getCollection({
    collectionId,
    language = this.locale,
  }: {
    collectionId: number;
    language?: string;
  }): Promise<TmdbCollection> {
    try {
      const data = await this.get<TmdbCollection>(
        `/collection/${collectionId}`,
        {
          params: {
            language,
          },
        }
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch collection: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getRegions(): Promise<TmdbRegion[]> {
    try {
      const data = await this.get<TmdbRegion[]>(
        '/configuration/countries',
        {},
        86400 // 24 hours
      );

      const regions = sortBy(data, 'english_name');

      return regions;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch countries: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getLanguages(): Promise<TmdbLanguage[]> {
    try {
      const data = await this.get<TmdbLanguage[]>(
        '/configuration/languages',
        {},
        86400 // 24 hours
      );

      const languages = sortBy(data, 'english_name');

      return languages;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch langauges: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getStudio(studioId: number): Promise<TmdbProductionCompany> {
    try {
      const data = await this.get<TmdbProductionCompany>(
        `/company/${studioId}`
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch movie studio: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getNetwork(networkId: number): Promise<TmdbNetwork> {
    try {
      const data = await this.get<TmdbNetwork>(`/network/${networkId}`);

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV network: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getMovieGenres({
    language = this.locale,
  }: {
    language?: string;
  } = {}): Promise<TmdbGenre[]> {
    try {
      const data = await this.get<TmdbGenresResult>(
        '/genre/movie/list',
        {
          params: {
            language,
          },
        },
        86400 // 24 hours
      );

      if (
        !language.startsWith('en') &&
        data.genres.some((genre) => !genre.name)
      ) {
        const englishData = await this.get<TmdbGenresResult>(
          '/genre/movie/list',
          {
            params: {
              language: 'en',
            },
          },
          86400 // 24 hours
        );

        data.genres
          .filter((genre) => !genre.name)
          .forEach((genre) => {
            genre.name =
              englishData.genres.find(
                (englishGenre) => englishGenre.id === genre.id
              )?.name ?? '';
          });
      }

      const movieGenres = sortBy(
        data.genres.filter((genre) => genre.name),
        'name'
      );

      return movieGenres;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch movie genres: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getTvGenres({
    language = this.locale,
  }: {
    language?: string;
  } = {}): Promise<TmdbGenre[]> {
    try {
      const data = await this.get<TmdbGenresResult>(
        '/genre/tv/list',
        {
          params: {
            language,
          },
        },
        86400 // 24 hours
      );

      if (
        !language.startsWith('en') &&
        data.genres.some((genre) => !genre.name)
      ) {
        const englishData = await this.get<TmdbGenresResult>(
          '/genre/tv/list',
          {
            params: {
              language: 'en',
            },
          },
          86400 // 24 hours
        );

        data.genres
          .filter((genre) => !genre.name)
          .forEach((genre) => {
            genre.name =
              englishData.genres.find(
                (englishGenre) => englishGenre.id === genre.id
              )?.name ?? '';
          });
      }

      const tvGenres = sortBy(
        data.genres.filter((genre) => genre.name),
        'name'
      );

      return tvGenres;
    } catch (e) {
      throw new Error(`[TMDB] Failed to fetch TV genres: ${e.message}`, {
        cause: e,
      });
    }
  }

  public getMovieCertifications =
    async (): Promise<TmdbCertificationResponse> => {
      try {
        const data = await this.get<TmdbCertificationResponse>(
          '/certification/movie/list',
          {},
          604800 // 7 days
        );

        return data;
      } catch (e) {
        throw new Error(`[TMDB] Failed to fetch movie certifications: ${e}`, {
          cause: e,
        });
      }
    };

  public getTvCertifications = async (): Promise<TmdbCertificationResponse> => {
    try {
      const data = await this.get<TmdbCertificationResponse>(
        '/certification/tv/list',
        {},
        604800 // 7 days
      );

      return data;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV certifications: ${e.message}`,
        { cause: e }
      );
    }
  };

  public async getKeywordDetails({
    keywordId,
  }: {
    keywordId: number;
  }): Promise<TmdbKeyword | null> {
    try {
      const data = await this.get<TmdbKeyword>(
        `/keyword/${keywordId}`,
        undefined,
        604800 // 7 days
      );

      return data;
    } catch (e) {
      if (e.response?.status === 404) {
        return null;
      }
      throw new Error(`[TMDB] Failed to fetch keyword: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async searchKeyword({
    query,
    page = 1,
  }: {
    query: string;
    page?: number;
  }): Promise<TmdbKeywordSearchResponse> {
    try {
      const data = await this.get<TmdbKeywordSearchResponse>(
        '/search/keyword',
        {
          params: {
            query,
            page,
          },
        },
        86400 // 24 hours
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to search keyword: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async searchCompany({
    query,
    page = 1,
  }: {
    query: string;
    page?: number;
  }): Promise<TmdbCompanySearchResponse> {
    try {
      const data = await this.get<TmdbCompanySearchResponse>(
        '/search/company',
        {
          params: {
            query,
            page,
          },
        },
        86400 // 24 hours
      );

      return data;
    } catch (e) {
      throw new Error(`[TMDB] Failed to search companies: ${e.message}`, {
        cause: e,
      });
    }
  }

  public async getAvailableWatchProviderRegions({
    language,
  }: {
    language?: string;
  }) {
    try {
      const data = await this.get<{ results: TmdbWatchProviderRegion[] }>(
        '/watch/providers/regions',
        {
          params: {
            language: language ?? this.originalLanguage,
          },
        },
        86400 // 24 hours
      );

      return data.results;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch available watch regions: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getMovieWatchProviders({
    language,
    watchRegion,
  }: {
    language?: string;
    watchRegion: string;
  }) {
    try {
      const data = await this.get<{ results: TmdbWatchProviderDetails[] }>(
        '/watch/providers/movie',
        {
          params: {
            language: language ?? this.originalLanguage,
            watch_region: watchRegion,
          },
        },
        86400 // 24 hours
      );

      return data.results;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch movie watch providers: ${e.message}`,
        { cause: e }
      );
    }
  }

  public async getTvWatchProviders({
    language,
    watchRegion,
  }: {
    language?: string;
    watchRegion: string;
  }) {
    try {
      const data = await this.get<{ results: TmdbWatchProviderDetails[] }>(
        '/watch/providers/tv',
        {
          params: {
            language: language ?? this.originalLanguage,
            watch_region: watchRegion,
          },
        },
        86400 // 24 hours
      );

      return data.results;
    } catch (e) {
      throw new Error(
        `[TMDB] Failed to fetch TV watch providers: ${e.message}`,
        { cause: e }
      );
    }
  }
}

export default TheMovieDb;
