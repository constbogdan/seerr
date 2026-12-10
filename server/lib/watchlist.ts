import PlexTvAPI from '@server/api/plextv';
import { MediaType } from '@server/constants/media';
import {
  watchlistCategories,
  watchlistLibraryStatusFilters,
  watchlistSorts,
  watchlistWatchedFilters,
  type WatchState,
  type WatchlistCategory,
  type WatchlistLibraryStatusFilter,
  type WatchlistSort,
  type WatchlistWatchedFilter,
} from '@server/constants/watchlist';
import { getRepository } from '@server/datasource';
import type { User } from '@server/entity/User';
import { UserMediaState } from '@server/entity/UserMediaState';
import { Watchlist } from '@server/entity/Watchlist';
import type { WatchlistResponse } from '@server/interfaces/api/discoverInterfaces';
import { enrichWatchlistArtwork } from '@server/lib/watchlistArtwork';
import { applyWatchlistLibraryStatusFilter } from '@server/lib/watchlistLibraryStatus';
import type { SelectQueryBuilder } from 'typeorm';

export const WATCHLIST_PAGE_SIZE = 20;
export const WATCHLIST_ANIMATION_GENRE_ID = 16;
export const WATCHLIST_DOCUMENTARY_GENRE_ID = 99;
const MAX_WATCHLIST_GENRES = 32;

export class InvalidWatchlistFilterError extends Error {
  readonly status = 400;
}

export interface WatchlistIdentity {
  mediaType: MediaType;
  tmdbId: number;
}

const getAggregatedWatchlistIdentitiesForStatus = async (
  mediaType: MediaType,
  libraryStatus: WatchlistLibraryStatusFilter
): Promise<WatchlistIdentity[]> => {
  const query = getRepository(Watchlist)
    .createQueryBuilder('watchlist')
    .innerJoin('watchlist.requestedBy', 'requestedBy')
    .select('watchlist.mediaType', 'mediaType')
    .addSelect('watchlist.tmdbId', 'tmdbId')
    .where('requestedBy.includeInUserMetrics = :included', { included: true })
    .andWhere('watchlist.mediaType = :mediaType', { mediaType })
    .andWhere('watchlist.tmdbId > 0')
    .distinct(true);
  applyWatchlistLibraryStatusFilter(query, libraryStatus);
  const rows = await query.getRawMany<{
    mediaType: MediaType;
    tmdbId: number | string;
  }>();

  return rows
    .map((row) => ({
      mediaType: row.mediaType,
      tmdbId: Number(row.tmdbId),
    }))
    .filter(
      (row) =>
        [MediaType.MOVIE, MediaType.TV].includes(row.mediaType) &&
        Number.isSafeInteger(row.tmdbId) &&
        row.tmdbId > 0
    );
};

export const getAggregatedWatchlistIdentities = (
  mediaType: MediaType
): Promise<WatchlistIdentity[]> =>
  getAggregatedWatchlistIdentitiesForStatus(mediaType, 'any');

export const getAggregatedAbsentWatchlistIdentities = (
  mediaType: MediaType
): Promise<WatchlistIdentity[]> =>
  getAggregatedWatchlistIdentitiesForStatus(mediaType, 'absent');

export interface WatchlistQuery {
  page: number;
  category: WatchlistCategory;
  sort: WatchlistSort;
  watched?: WatchlistWatchedFilter;
  libraryStatus?: WatchlistLibraryStatusFilter;
  includeArtwork?: boolean;
  mediaType?: MediaType;
  genreIds?: number[];
}

export const parseWatchlistQuery = (query: {
  page?: unknown;
  category?: unknown;
  sort?: unknown;
  watched?: unknown;
  libraryStatus?: unknown;
  includeArtwork?: unknown;
  mediaType?: unknown;
  genre?: unknown;
}): WatchlistQuery => {
  if (
    query.mediaType !== undefined &&
    query.mediaType !== MediaType.MOVIE &&
    query.mediaType !== MediaType.TV
  ) {
    throw new InvalidWatchlistFilterError('Invalid Watchlist media type.');
  }
  let genreIds: number[] | undefined;
  if (query.genre !== undefined) {
    if (
      typeof query.genre !== 'string' ||
      !/^[1-9]\d*(,[1-9]\d*)*$/.test(query.genre)
    ) {
      throw new InvalidWatchlistFilterError('Invalid Watchlist genres.');
    }
    const parts = query.genre.split(',');
    if (parts.length > MAX_WATCHLIST_GENRES) {
      throw new InvalidWatchlistFilterError('Too many Watchlist genres.');
    }
    const ids = parts.map(Number);
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      throw new InvalidWatchlistFilterError('Invalid Watchlist genres.');
    }
    genreIds = [...new Set(ids)].sort((a, b) => a - b);
  }
  const parsedPage = Number(query.page ?? 1);
  const page =
    Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const category = watchlistCategories.includes(
    query.category as WatchlistCategory
  )
    ? (query.category as WatchlistCategory)
    : 'all';
  const sort = watchlistSorts.includes(query.sort as WatchlistSort)
    ? (query.sort as WatchlistSort)
    : 'added_desc';
  const watched = watchlistWatchedFilters.includes(
    query.watched as WatchlistWatchedFilter
  )
    ? (query.watched as WatchlistWatchedFilter)
    : 'not_watched';
  const libraryStatus = watchlistLibraryStatusFilters.includes(
    query.libraryStatus as WatchlistLibraryStatusFilter
  )
    ? (query.libraryStatus as WatchlistLibraryStatusFilter)
    : 'absent';

  return {
    page,
    category,
    sort,
    watched,
    libraryStatus,
    ...(query.mediaType !== undefined && {
      mediaType: query.mediaType as MediaType,
    }),
    ...(genreIds !== undefined && { genreIds }),
    ...((query.includeArtwork === true || query.includeArtwork === 'true') && {
      includeArtwork: true,
    }),
  };
};

export const toWatchState = (played?: boolean | null): WatchState =>
  played === true ? 'watched' : played === false ? 'not_watched' : 'unknown';

export const hasUsablePlexWatchlistIdentity = (
  user: Pick<User, 'plexToken'>
): boolean => Boolean(user.plexToken?.trim());

const addGenrePredicate = (
  queryBuilder: SelectQueryBuilder<Watchlist>,
  genreId: number,
  parameterName: string,
  negate = false
) => {
  const predicate = `(watchlist.genreIds = :${parameterName}Only
    OR watchlist.genreIds LIKE :${parameterName}First
    OR watchlist.genreIds LIKE :${parameterName}Middle
    OR watchlist.genreIds LIKE :${parameterName}Last)`;

  queryBuilder.andWhere(negate ? `NOT ${predicate}` : predicate, {
    [`${parameterName}Only`]: `[${genreId}]`,
    [`${parameterName}First`]: `[${genreId},%`,
    [`${parameterName}Middle`]: `%,${genreId},%`,
    [`${parameterName}Last`]: `%,${genreId}]`,
  });
};

export const getLocalWatchlist = async ({
  userId,
  allUsers = false,
  query,
}: {
  userId?: number;
  allUsers?: boolean;
  query: WatchlistQuery;
}): Promise<WatchlistResponse> => {
  const queryBuilder = getRepository(Watchlist)
    .createQueryBuilder('watchlist')
    .leftJoinAndSelect('watchlist.requestedBy', 'requestedBy')
    .leftJoinAndSelect('watchlist.media', 'media')
    .leftJoinAndMapOne(
      'watchlist.userMediaState',
      UserMediaState,
      'userMediaState',
      `userMediaState.userId = watchlist.requestedById
        AND userMediaState.mediaType = watchlist.mediaType
        AND userMediaState.tmdbId = watchlist.tmdbId`
    )
    .addSelect('LOWER(watchlist.title)', 'watchlist_sort_title');

  if (allUsers) {
    queryBuilder.where('requestedBy.includeInUserMetrics = :included', {
      included: true,
    });
  } else {
    queryBuilder.where('watchlist.requestedById = :userId', { userId });
  }

  applyWatchlistLibraryStatusFilter(
    queryBuilder,
    query.libraryStatus ?? 'absent'
  );

  if (query.watched === 'watched') {
    queryBuilder.andWhere('userMediaState.jellyfinPlayed = :played', {
      played: true,
    });
  } else if (query.watched === 'not_watched') {
    queryBuilder.andWhere(
      '(userMediaState.jellyfinPlayed IS NULL OR userMediaState.jellyfinPlayed = :played)',
      { played: false }
    );
  }

  if (query.category === 'animation') {
    addGenrePredicate(queryBuilder, WATCHLIST_ANIMATION_GENRE_ID, 'animation');
  } else if (query.category === 'documentary') {
    addGenrePredicate(
      queryBuilder,
      WATCHLIST_DOCUMENTARY_GENRE_ID,
      'documentary'
    );
  } else if (query.category === 'movies' || query.category === 'series') {
    queryBuilder
      .andWhere('watchlist.mediaType = :mediaType', {
        mediaType: query.category === 'movies' ? MediaType.MOVIE : MediaType.TV,
      })
      .andWhere('watchlist.genreIds IS NOT NULL');
    addGenrePredicate(
      queryBuilder,
      WATCHLIST_ANIMATION_GENRE_ID,
      'animation',
      true
    );
    addGenrePredicate(
      queryBuilder,
      WATCHLIST_DOCUMENTARY_GENRE_ID,
      'documentary',
      true
    );
  }

  if (query.mediaType) {
    queryBuilder.andWhere('watchlist.mediaType = :watchlistFilterMediaType', {
      watchlistFilterMediaType: query.mediaType,
    });
  }
  query.genreIds?.forEach((genreId, index) => {
    addGenrePredicate(queryBuilder, genreId, `selectedGenre${index}`);
  });

  if (query.sort === 'added_desc' || query.sort === 'added_asc') {
    queryBuilder
      .orderBy(
        'watchlist.createdAt',
        query.sort === 'added_desc' ? 'DESC' : 'ASC'
      )
      .addOrderBy('watchlist_sort_title', 'ASC');
  } else {
    queryBuilder.orderBy(
      'watchlist_sort_title',
      query.sort === 'title_asc' ? 'ASC' : 'DESC'
    );
  }

  queryBuilder
    .addOrderBy('watchlist.mediaType', 'ASC')
    .addOrderBy('watchlist.tmdbId', 'ASC')
    .addOrderBy('watchlist.id', 'ASC')
    .skip((query.page - 1) * WATCHLIST_PAGE_SIZE)
    .take(WATCHLIST_PAGE_SIZE);

  const [rows, totalResults] = await queryBuilder.getManyAndCount();
  const unclassifiedQuery = getRepository(Watchlist)
    .createQueryBuilder('watchlist')
    .select('watchlist.id', 'id')
    .where('watchlist.genreIds IS NULL');
  if (!allUsers) {
    unclassifiedQuery.andWhere('watchlist.requestedById = :userId', {
      userId,
    });
  }
  if (allUsers) {
    unclassifiedQuery
      .leftJoin('watchlist.requestedBy', 'requestedBy')
      .andWhere('requestedBy.includeInUserMetrics = :included', {
        included: true,
      });
  }
  const unclassifiedItem = await unclassifiedQuery
    .limit(1)
    .getRawOne<{ id: number }>();
  const hasUnclassifiedItems = Boolean(unclassifiedItem);
  const results = rows.map((row) => ({
    id: row.id,
    ratingKey: row.ratingKey,
    tmdbId: row.tmdbId,
    mediaType: row.mediaType,
    title: row.title,
    genreIds: row.genreIds,
    media: row.media,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    watchState: toWatchState(row.userMediaState?.jellyfinPlayed),
    ...(row.userMediaState?.jellyfinLastPlayedAt && {
      lastPlayedAt: row.userMediaState.jellyfinLastPlayedAt.toISOString(),
    }),
    ...(row.userMediaState?.jellyfinPlayStateSyncedAt && {
      watchStateSyncedAt:
        row.userMediaState.jellyfinPlayStateSyncedAt.toISOString(),
    }),
    requestedBy: {
      id: row.requestedBy.id,
      displayName: row.requestedBy.displayName,
      avatar: row.requestedBy.avatar,
    },
  }));

  const result: WatchlistResponse = {
    page: query.page,
    totalPages: Math.max(1, Math.ceil(totalResults / WATCHLIST_PAGE_SIZE)),
    totalResults,
    results,
    source: 'local',
    supportsPresentation: true,
    supportsWatchState: true,
    supportsLibraryStatus: true,
    hasUnclassifiedItems,
  };
  return query.includeArtwork ? enrichWatchlistArtwork(result) : result;
};

export const getPlexWatchlist = async ({
  plexToken,
  page,
}: {
  plexToken: string;
  page: number;
}): Promise<WatchlistResponse> => {
  const plexTV = new PlexTvAPI(plexToken);
  const watchlist = await plexTV.getWatchlist({
    offset: (page - 1) * WATCHLIST_PAGE_SIZE,
  });

  return {
    page,
    totalPages: Math.max(
      1,
      Math.ceil(watchlist.totalSize / WATCHLIST_PAGE_SIZE)
    ),
    totalResults: watchlist.totalSize,
    results: watchlist.items.map((item) => ({
      id: item.tmdbId,
      ratingKey: item.ratingKey,
      title: item.title,
      mediaType: item.type === 'show' ? 'tv' : 'movie',
      tmdbId: item.tmdbId,
    })),
    source: 'plex',
    supportsPresentation: false,
    supportsWatchState: false,
    supportsLibraryStatus: false,
    hasUnclassifiedItems: false,
  };
};

export const getWatchlistForUser = async ({
  user,
  query,
}: {
  user: Pick<User, 'id' | 'plexToken'>;
  query: WatchlistQuery;
}): Promise<WatchlistResponse> => {
  const plexToken = user.plexToken?.trim();
  if (hasUsablePlexWatchlistIdentity(user) && plexToken) {
    if (query.mediaType || query.genreIds?.length) {
      throw new InvalidWatchlistFilterError(
        'Genre and media-type filters are unavailable for Plex Watchlists.'
      );
    }
    return getPlexWatchlist({
      plexToken,
      page: query.page,
    });
  }

  return getLocalWatchlist({ userId: user.id, query });
};
