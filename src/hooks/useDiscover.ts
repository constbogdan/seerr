import useToasts from '@app/hooks/useToasts';
import globalMessages from '@app/i18n/globalMessages';
import { MediaStatus } from '@server/constants/media';
import { useCallback, useEffect, useRef } from 'react';
import { useIntl } from 'react-intl';
import useSWRInfinite from 'swr/infinite';
import useSettings from './useSettings';
import { Permission, useUser } from './useUser';

export interface BaseSearchResult<T> {
  page: number;
  totalResults: number;
  totalPages: number;
  results: T[];
}

interface BaseMedia {
  id: number;
  mediaType: string;
  mediaInfo?: {
    status: MediaStatus;
    hasActiveRequest?: boolean;
  };
}

interface DiscoverResult<T, S> {
  isLoadingInitialData: boolean;
  isLoadingMore: boolean;
  fetchMore: () => void;
  isEmpty: boolean;
  isReachingEnd: boolean;
  isValidating: boolean;
  hasError: boolean;
  error: unknown;
  titles: T[];
  firstResultData?: BaseSearchResult<T> & S;
  mutate?: () => void;
  pageCount: number;
  setPageCount: (pageCount: number) => void;
}

interface DiscoverBehaviorOptions {
  hideAvailable?: boolean;
  hideBlocklisted?: boolean;
  hideRequested?: boolean;
  initialSize?: number;
  /** Local SWR cache partition; URL fragments are not sent to the server. */
  cacheScope?: string;
}

export const DEFAULT_DISCOVER_PAGE_COUNT = 3;

const extraEncodes: [RegExp, string][] = [
  [/\(/g, '%28'],
  [/\)/g, '%29'],
  [/!/g, '%21'],
  [/\*/g, '%2A'],
];

export const encodeURIExtraParams = (string: string): string => {
  let finalString = encodeURIComponent(string);

  extraEncodes.forEach((encode) => {
    finalString = finalString.replace(encode[0], encode[1]);
  });

  return finalString;
};

const useDiscover = <
  T extends BaseMedia,
  S = Record<string, never>,
  O = Record<string, unknown>,
>(
  endpoint: string | null,
  options?: O,
  {
    hideAvailable = true,
    hideBlocklisted = true,
    hideRequested = true,
    initialSize = DEFAULT_DISCOVER_PAGE_COUNT,
    cacheScope,
  }: DiscoverBehaviorOptions = {}
): DiscoverResult<T, S> => {
  const settings = useSettings();
  const { hasPermission } = useUser();
  const { addToast } = useToasts();
  const intl = useIntl();
  const requestedBoundary = useRef<string | null>(null);
  const queryIdentity = JSON.stringify([endpoint, options, cacheScope]);
  const { data, error, size, setSize, isValidating, mutate } = useSWRInfinite<
    BaseSearchResult<T> & S
  >(
    (pageIndex: number, previousPageData) => {
      if (!endpoint) {
        return null;
      }

      if (previousPageData && pageIndex + 1 > previousPageData.totalPages) {
        return null;
      }

      const params: Record<string, unknown> = {
        page: pageIndex + 1,
        ...options,
      };

      const finalQueryString = Object.keys(params)
        .map(
          (paramKey) =>
            `${paramKey}=${encodeURIExtraParams(params[paramKey] as string)}`
        )
        .join('&');

      return `${endpoint}?${finalQueryString}${cacheScope ? `#${encodeURIComponent(cacheScope)}` : ''}`;
    },
    {
      initialSize,
      revalidateFirstPage: false,
      dedupingInterval: 30000,
      revalidateOnFocus: false,
      keepPreviousData: false,
    }
  );

  const resultIds = new Set<string>();

  const isLoadingInitialData = !data && !error;
  const isLoadingMore =
    isLoadingInitialData ||
    (size > 0 &&
      !!data &&
      typeof data[size - 1] === 'undefined' &&
      isValidating);

  const setPageCount = useCallback(
    (pageCount: number) => {
      void setSize(Math.max(1, Math.floor(pageCount)));
    },
    [setSize]
  );

  let titles = (data ?? []).reduce((a, v) => {
    const results: T[] = [];

    for (const result of v.results) {
      const identity = `${result.mediaType}:${result.id}`;
      if (!resultIds.has(identity)) {
        resultIds.add(identity);
        results.push(result);
      }
    }

    return [...a, ...results];
  }, [] as T[]);

  if (settings.currentSettings.hideAvailable && hideAvailable) {
    titles = titles.filter(
      (i) =>
        !(i.mediaType === 'movie' || i.mediaType === 'tv') ||
        (i.mediaInfo?.status !== MediaStatus.AVAILABLE &&
          i.mediaInfo?.status !== MediaStatus.PARTIALLY_AVAILABLE)
    );
  }

  if (
    settings.currentSettings.hideBlocklisted &&
    hideBlocklisted &&
    hasPermission(Permission.MANAGE_BLOCKLIST)
  ) {
    titles = titles.filter(
      (i) =>
        !(i.mediaType === 'movie' || i.mediaType === 'tv') ||
        i.mediaInfo?.status !== MediaStatus.BLOCKLISTED
    );
  }

  if (settings.currentSettings.hideRequested && hideRequested) {
    titles = titles.filter((i) => {
      if (i.mediaType !== 'movie' && i.mediaType !== 'tv') {
        return true;
      }

      return !i.mediaInfo?.hasActiveRequest;
    });
  }

  const loadedPages = data?.length ?? 0;
  const lastPage = data?.[loadedPages - 1];
  const isReachingEnd = !!lastPage && loadedPages >= lastPage.totalPages;
  const isEmpty = !isLoadingInitialData && titles.length === 0 && isReachingEnd;
  const fetchMore = useCallback(() => {
    const boundary = `${queryIdentity}:${loadedPages + 1}`;
    if (
      !error &&
      !isValidating &&
      loadedPages >= size &&
      !isReachingEnd &&
      requestedBoundary.current !== boundary
    ) {
      // setSize can start duplicate requests even with an identical size. Fence
      // synchronous scroll callbacks until this loaded-page boundary advances.
      requestedBoundary.current = boundary;
      // SWR exposes the error state; don't also create an unhandled rejection.
      void setSize(loadedPages + 1).catch(() => undefined);
    }
  }, [
    error,
    isValidating,
    loadedPages,
    size,
    isReachingEnd,
    setSize,
    queryIdentity,
  ]);

  useEffect(() => {
    if (
      error ||
      requestedBoundary.current === `${queryIdentity}:${loadedPages}`
    )
      requestedBoundary.current = null;
  }, [error, queryIdentity, loadedPages]);

  useEffect(() => {
    // Client display filters may hide a whole server page. Advance one loaded
    // boundary at a time, stopping at totalPages or an error, never on a timer.
    if (loadedPages && !titles.length) fetchMore();
  }, [loadedPages, titles.length, fetchMore]);

  useEffect(() => {
    if (error && titles.length) {
      addToast(intl.formatMessage(globalMessages.error), {
        appearance: 'error',
        autoDismiss: true,
      });
      console.error('Error while fetching discover titles:', error);
    }
  }, [data, error, addToast, intl, titles.length]);

  return {
    isLoadingInitialData,
    isLoadingMore,
    fetchMore,
    isEmpty,
    isReachingEnd,
    isValidating,
    hasError: !!error,
    error: error && titles.length ? null : error,
    titles,
    firstResultData: data?.[0],
    mutate,
    pageCount: size,
    setPageCount,
  };
};

export default useDiscover;
