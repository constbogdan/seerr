import Button from '@app/components/Common/Button';
import Header from '@app/components/Common/Header';
import ListView from '@app/components/Common/ListView';
import MediaTypeFilter from '@app/components/Common/MediaTypeFilter';
import PageTitle from '@app/components/Common/PageTitle';
import WatchlistItemCount from '@app/components/Discover/DiscoverWatchlist/WatchlistItemCount';
import {
  FRESH_API_PATH,
  type FreshBrowsingStatus,
  type FreshMediaResult,
} from '@app/components/Fresh/api';
import useDiscover from '@app/hooks/useDiscover';
import { useBatchUpdateQueryParams } from '@app/hooks/useUpdateQueryParams';
import { Permission, useUser } from '@app/hooks/useUser';
import defineMessages from '@app/utils/defineMessages';
import { ArrowPathIcon, BarsArrowDownIcon } from '@heroicons/react/24/solid';
import type { FreshSort } from '@server/lib/fresh';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { useIntl } from 'react-intl';
import { useSWRConfig } from 'swr';

const messages = defineMessages('components.Fresh', {
  fresh: 'Fresh',
  all: 'All',
  movies: 'Movies',
  series: 'Shows',
  animation: 'Animation',
  documentary: 'Documentary',
  freshest: 'Freshest / First Seen',
  oldest: 'Oldest First Seen',
  highestRating: 'TMDB Rating — Highest First',
  mostVotes: 'TMDB Votes — Most First',
  disabled: 'Fresh is not enabled.',
  configure: 'Configure Fresh',
  preparing: 'Fresh is processing the available release history.',
  unavailable: 'Fresh is temporarily unavailable.',
  stale: 'Showing saved Fresh discoveries while synchronization recovers.',
  retry: 'Retry',
  mediaType: 'Media type',
  sort: 'Sort Fresh media',
  refreshing: 'Synchronizing Fresh media…',
  visibility: 'Visibility',
  included: 'Included',
  excluded: 'Excluded',
  unknown: 'Unknown',
});

const allowedSorts = new Set<FreshSort>([
  'freshest',
  'oldest',
  'vote_average',
  'vote_count',
]);

export const resetFreshSortPages = (
  previous: string,
  next: string,
  setPageCount: (count: number) => void
): string => {
  if (previous !== next) setPageCount(1);
  return next;
};

const Fresh = () => {
  const intl = useIntl();
  const router = useRouter();
  const {
    hasPermission,
    user,
    error: userError,
    isValidating,
    revalidate,
  } = useUser();
  const [identityNeedsReview, setIdentityNeedsReview] = useState(false);
  const cachedAdmin = !!user && !userError && hasPermission(Permission.ADMIN);
  useEffect(() => {
    if (!cachedAdmin) {
      setIdentityNeedsReview(false);
      return;
    }
    let active = true;
    let generation = 0;
    const hide = () => {
      generation++;
      setIdentityNeedsReview(true);
    };
    const check = () => {
      const current = ++generation;
      setIdentityNeedsReview(true);
      void revalidate()
        .finally(() => {
          if (active && current === generation) setIdentityNeedsReview(false);
        })
        .catch(() => undefined);
    };
    const visibilityChanged = () => {
      if (document.visibilityState === 'hidden') hide();
      else check();
    };
    window.addEventListener('blur', hide);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      active = false;
      window.removeEventListener('blur', hide);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [cachedAdmin, revalidate]);
  // Cached identity is not proof of current administrator permission while
  // the session is being revalidated after focus, logout or account changes.
  const isAdmin = cachedAdmin && !isValidating && !identityNeedsReview;
  const userId = user?.id;
  const { cache } = useSWRConfig();
  useEffect(() => {
    if (!isAdmin || userId === undefined) return;
    const suffix = `#fresh-admin-${userId}`;
    return () => {
      // Remove both page and SWR Infinite aggregate records when this
      // principal leaves the page or loses the administrative session.
      for (const key of cache.keys()) {
        if (typeof key === 'string' && key.endsWith(suffix)) cache.delete(key);
      }
    };
  }, [cache, isAdmin, userId]);
  const updateQuery = useBatchUpdateQueryParams({ page: undefined });
  const mediaType = ['movie', 'tv'].includes(String(router.query.mediaType))
    ? String(router.query.mediaType)
    : 'all';
  const requestedSort = String(router.query.sort || 'freshest') as FreshSort;
  const sort = allowedSorts.has(requestedSort) ? requestedSort : 'freshest';
  const category = ['animation', 'documentary'].includes(
    String(router.query.category)
  )
    ? String(router.query.category)
    : undefined;
  const requestedVisibility = String(router.query.visibility ?? 'included');
  const visibility =
    isAdmin && ['excluded', 'unknown', 'all'].includes(requestedVisibility)
      ? requestedVisibility
      : 'included';
  const discover = useDiscover<
    FreshMediaResult,
    { status: FreshBrowsingStatus },
    {
      mediaType: string;
      sort: FreshSort;
      category?: string;
      visibility?: string;
    }
  >(
    FRESH_API_PATH,
    {
      mediaType,
      sort,
      ...(category ? { category } : {}),
      ...(visibility !== 'included' ? { visibility } : {}),
    },
    {
      initialSize: 1,
      ...(visibility !== 'included'
        ? { cacheScope: `fresh-admin-${user?.id}` }
        : {}),
    }
  );
  const status = discover.firstResultData?.status;
  // An authorization failure must not leave a previously cached admin page
  // visible while SWR reports the failed revalidation.
  const adminFailure = visibility !== 'included' && discover.hasError;
  const titles = adminFailure ? [] : discover.titles;
  const set = (key: string, value?: string) => {
    const isCategory = value === 'animation' || value === 'documentary';
    const updates =
      key === 'mediaType'
        ? {
            mediaType: isCategory ? undefined : value,
            category: isCategory ? value : undefined,
          }
        : key === 'visibility'
          ? { visibility: value }
          : { sort: value };
    // Reset the departing feed before changing its key, not while SWR is already
    // fetching the new key. Ordinary remounts/Details → Back retain cached pages.
    resetFreshSortPages(
      `${mediaType}:${category ?? ''}:${sort}:${visibility}`,
      key === 'mediaType'
        ? `${updates.mediaType ?? 'all'}:${updates.category ?? ''}:${sort}:${visibility}`
        : key === 'visibility'
          ? `${mediaType}:${category ?? ''}:${sort}:${value ?? 'included'}`
          : `${mediaType}:${category ?? ''}:${value ?? 'freshest'}:${visibility}`,
      discover.setPageCount
    );
    updateQuery(updates, key === 'sort' ? 'replace' : 'push');
  };

  return (
    <>
      <PageTitle title={intl.formatMessage(messages.fresh)} />
      <div className="mb-4 flex flex-col justify-between lg:flex-row lg:items-end">
        <Header>
          <span className="inline-flex flex-wrap items-baseline gap-x-3">
            <span>{intl.formatMessage(messages.fresh)}</span>
            <WatchlistItemCount
              count={discover.firstResultData?.totalResults}
              loading={
                discover.isLoadingInitialData ||
                discover.isValidating ||
                discover.hasError
              }
            />
          </span>
        </Header>
        <div className="mt-2 flex min-w-0 flex-wrap gap-2">
          {isAdmin && (
            <label className="flex min-w-0 items-center gap-2">
              <span>{intl.formatMessage(messages.visibility)}</span>
              <select
                aria-label={intl.formatMessage(messages.visibility)}
                value={visibility}
                onChange={(event) =>
                  set(
                    'visibility',
                    event.target.value === 'included'
                      ? undefined
                      : event.target.value
                  )
                }
              >
                <option value="included">
                  {intl.formatMessage(messages.included)}
                </option>
                <option value="excluded">
                  {intl.formatMessage(messages.excluded)}
                </option>
                <option value="unknown">
                  {intl.formatMessage(messages.unknown)}
                </option>
                <option value="all">{intl.formatMessage(messages.all)}</option>
              </select>
            </label>
          )}
          <MediaTypeFilter
            ariaLabel={intl.formatMessage(messages.mediaType)}
            value={category ?? mediaType}
            options={[
              { value: 'all', label: intl.formatMessage(messages.all) },
              { value: 'movie', label: intl.formatMessage(messages.movies) },
              { value: 'tv', label: intl.formatMessage(messages.series) },
              {
                value: 'animation',
                label: intl.formatMessage(messages.animation),
              },
              {
                value: 'documentary',
                label: intl.formatMessage(messages.documentary),
              },
            ]}
            onChange={(value) =>
              set('mediaType', value === 'all' ? undefined : value)
            }
          />
          <div className="flex min-w-0 max-w-full">
            <span className="inline-flex items-center rounded-l-md border border-r-0 border-gray-500 bg-gray-800 px-3">
              <BarsArrowDownIcon className="h-6 w-6" />
            </span>
            <select
              aria-label={intl.formatMessage(messages.sort)}
              className="rounded-r-only min-w-0 flex-1"
              value={sort}
              onChange={(event) =>
                set(
                  'sort',
                  event.target.value === 'freshest'
                    ? undefined
                    : event.target.value
                )
              }
            >
              <option value="freshest">
                {intl.formatMessage(messages.freshest)}
              </option>
              <option value="oldest">
                {intl.formatMessage(messages.oldest)}
              </option>
              <option value="vote_average">
                {intl.formatMessage(messages.highestRating)}
              </option>
              <option value="vote_count">
                {intl.formatMessage(messages.mostVotes)}
              </option>
            </select>
          </div>
        </div>
      </div>
      {status?.status === 'disabled' ? (
        <div className="mt-32 text-center text-gray-400">
          <p className="text-2xl">{intl.formatMessage(messages.disabled)}</p>
          {hasPermission(Permission.ADMIN) && (
            <Link
              className="mt-4 inline-block text-indigo-400 hover:underline"
              href="/settings/discovery-sources/fresh"
            >
              {intl.formatMessage(messages.configure)}
            </Link>
          )}
        </div>
      ) : (discover.error ||
          adminFailure ||
          status?.status === 'unavailable') &&
        !titles.length ? (
        <div className="mt-32 text-center text-gray-400" role="alert">
          <p className="text-2xl">{intl.formatMessage(messages.unavailable)}</p>
          <Button className="mt-4" onClick={() => discover.mutate?.()}>
            {intl.formatMessage(messages.retry)}
          </Button>
        </div>
      ) : (
        <>
          {(status?.status === 'stale' ||
            status?.status === 'preparing' ||
            status?.refreshing) && (
            <div
              className="mb-4 flex items-center rounded-md bg-gray-800 p-3 text-gray-300"
              role="status"
              aria-live="polite"
            >
              <ArrowPathIcon
                className={`mr-2 h-5 w-5 ${
                  status.refreshing
                    ? 'animate-spin motion-reduce:animate-none'
                    : ''
                }`}
              />
              {intl.formatMessage(
                status.status === 'preparing'
                  ? messages.preparing
                  : status.refreshing
                    ? messages.refreshing
                    : messages.stale
              )}
            </div>
          )}
          <ListView
            showRatings
            items={titles}
            isEmpty={discover.isEmpty && status?.status !== 'preparing'}
            isLoading={
              discover.isLoadingInitialData ||
              discover.isLoadingMore ||
              (status?.status === 'preparing' && !discover.titles.length)
            }
            isReachingEnd={discover.isReachingEnd}
            onScrollBottom={discover.fetchMore}
            mutateParent={discover.mutate}
          />
        </>
      )}
    </>
  );
};

export default Fresh;
