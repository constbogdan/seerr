import dataSource from '@server/datasource';
import {
  hasFreshContentFilters,
  matchesFreshContentFilters,
} from '@server/lib/fresh/contentFilters';
import {
  buildFreshPopulationQuery,
  type FreshIdentity,
} from '@server/lib/fresh/population';
import {
  freshPresentationKey,
  resolveFreshPresentationOutcomes,
} from '@server/lib/fresh/presentation';
import { getSettings, type FreshSettings } from '@server/lib/settings';
import type { DataSource } from 'typeorm';

export type FreshMembershipState = 'member' | 'absent' | 'unknown';

/** Evaluate only requested identities using the default feed's population and filter rules. */
export const getFreshMembership = async (
  items: FreshIdentity[],
  locale: string,
  options: {
    database?: DataSource;
    settings?: FreshSettings;
    now?: Date;
    present?: typeof resolveFreshPresentationOutcomes;
  } = {}
): Promise<Map<string, FreshMembershipState>> => {
  const result = new Map<string, FreshMembershipState>(
    items.map((item) => [freshPresentationKey(item), 'absent'])
  );
  if (!items.length) return result;
  const settings = options.settings ?? getSettings().fresh;
  if (!settings.enabled) return result;
  const rows = await buildFreshPopulationQuery(
    options.database ?? dataSource,
    settings,
    options.now ?? new Date(),
    { identities: items }
  ).getRawMany<{
    mediaType: 'movie' | 'tv';
    tmdbId: number | string;
    discoveredAt: Date | string;
    title: string;
  }>();
  const candidates = rows.map((row) => ({
    mediaType: row.mediaType,
    tmdbId: Number(row.tmdbId),
  }));
  if (!hasFreshContentFilters(settings)) {
    for (const item of candidates)
      result.set(freshPresentationKey(item), 'member');
    return result;
  }
  const metadata = await (options.present ?? resolveFreshPresentationOutcomes)(
    candidates,
    locale
  );
  for (const item of candidates) {
    const key = freshPresentationKey(item);
    const detail = metadata.presentations.get(key);
    if (metadata.permanentlyUnavailable.has(key)) {
      result.set(key, 'absent');
    } else if (!detail || detail.id !== item.tmdbId) {
      result.set(key, 'unknown');
    } else {
      result.set(
        key,
        matchesFreshContentFilters(detail, settings) ? 'member' : 'absent'
      );
    }
  }
  return result;
};
