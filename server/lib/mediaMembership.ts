import { getFreshMembership } from '@server/lib/fresh/membership';
import library from '@server/lib/library';
import { movieCollectionMembership } from '@server/lib/movieCollectionMembership';
import {
  getWatchlistMembership,
  membershipItemsSchema,
} from '@server/lib/watchlistMembership';
import { z } from 'zod';

const membershipType = z.enum([
  'watchlist',
  'fresh',
  'leavingSoon',
  'collections',
]);

export const mediaMembershipQuery = z
  .object({
    items: membershipItemsSchema,
    types: z
      .string()
      .transform((value) => value.split(','))
      .pipe(z.array(membershipType).min(1).max(4))
      .refine((types) => new Set(types).size === types.length),
  })
  .strict();

export type MediaMembershipQuery = z.infer<typeof mediaMembershipQuery>;
export type MembershipState = 'member' | 'absent' | 'unknown';
export type MediaMembershipResult = {
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  membership: {
    watchlist?: MembershipState;
    fresh?: MembershipState;
    leavingSoon?: MembershipState;
    collections?: { state: MembershipState; collectionIds?: number[] };
  };
};

const key = (item: { mediaType: 'movie' | 'tv'; tmdbId: number }) =>
  `${item.mediaType}:${item.tmdbId}`;

// Fresh and observation TMDB columns are PostgreSQL int4. A valid larger
// safe-integer identity cannot be bound to those columns without an overflow;
// preserve unknown instead of turning that evaluation gap into absence.
const MAX_STORED_TMDB_ID = 2_147_483_647;

/** Execute only selected feature-owned reads. Never infer absence on a failed read. */
export const getMediaMembership = async (
  userId: number,
  query: MediaMembershipQuery,
  locale: string
): Promise<{ results: MediaMembershipResult[] }> => {
  const { items, types } = query;
  const requested = new Set(types);
  const storedIdentities = items.filter(
    (item) => item.tmdbId <= MAX_STORED_TMDB_ID
  );
  const [watchlist, fresh, leavingSoon, collections] = await Promise.all([
    requested.has('watchlist')
      ? getWatchlistMembership(userId, items)
      : undefined,
    requested.has('fresh')
      ? getFreshMembership(storedIdentities, locale)
      : undefined,
    requested.has('leavingSoon')
      ? library.leavingSoonMembership(items)
      : undefined,
    requested.has('collections')
      ? movieCollectionMembership.knownOnly(
          storedIdentities
            .filter((item) => item.mediaType === 'movie')
            .map((item) => ({
              mediaType: 'movie' as const,
              tmdbId: item.tmdbId,
            }))
        )
      : undefined,
  ]);
  const watchlistKeys = new Set(
    watchlist?.results
      .filter((item) => item.onWatchlist)
      .map((item) => key(item)) ?? []
  );
  return {
    results: items.map((item) => {
      const membership: MediaMembershipResult['membership'] = {};
      if (requested.has('watchlist'))
        membership.watchlist = watchlistKeys.has(key(item))
          ? 'member'
          : 'absent';
      if (requested.has('fresh'))
        membership.fresh = fresh?.get(key(item)) ?? 'unknown';
      if (requested.has('leavingSoon'))
        membership.leavingSoon = leavingSoon?.has(key(item))
          ? 'member'
          : 'absent';
      if (requested.has('collections')) {
        if (item.mediaType === 'tv')
          membership.collections = { state: 'absent' };
        else {
          const observed = collections?.get(item.tmdbId)?.membership;
          membership.collections =
            observed?.kind === 'collection'
              ? { state: 'member', collectionIds: [observed.collectionId] }
              : {
                  state: observed?.kind === 'standalone' ? 'absent' : 'unknown',
                };
        }
      }
      return { ...item, membership };
    }),
  };
};
