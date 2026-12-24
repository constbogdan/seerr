import dataSource from '@server/datasource';
import { hasFreshContentFilters } from '@server/lib/fresh/contentFilters';
import {
  freshFilterReadIsCurrent,
  freshFilterReadRevision,
} from '@server/lib/fresh/filterTransition';
import {
  buildFreshPopulationQuery,
  type FreshIdentity,
} from '@server/lib/fresh/population';
import {
  freshPresentationKey,
  type resolveFreshPresentationOutcomes,
} from '@server/lib/fresh/presentation';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import { getSettings, type FreshSettings } from '@server/lib/settings';
import type { DataSource } from 'typeorm';

export type FreshMembershipState = 'member' | 'absent' | 'unknown';

/** Evaluate only requested identities using the default feed's population and filter rules. */
export const getFreshMembership = async (
  items: FreshIdentity[],
  _locale: string,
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
  const filterRevision = freshFilterReadRevision();
  const unknown = () =>
    new Map(
      items.map((item) => [freshPresentationKey(item), 'unknown' as const])
    );
  if (filterRevision === undefined) return unknown();
  const rows = await buildFreshPopulationQuery(
    options.database ?? dataSource,
    settings,
    options.now ?? new Date(),
    { identities: items, withFacts: true }
  ).getRawMany<{
    mediaType: 'movie' | 'tv';
    tmdbId: number | string;
    discoveredAt: Date | string;
    title: string;
    matchesContentFilters: boolean | number | null;
    contentFilterFingerprint: string | null;
    metadataUnavailableAt: string | Date | null;
  }>();
  if (!freshFilterReadIsCurrent(filterRevision)) return unknown();
  const candidates = rows.map((row) => ({
    ...row,
    tmdbId: Number(row.tmdbId),
  }));
  if (!hasFreshContentFilters(settings)) {
    for (const item of candidates)
      result.set(freshPresentationKey(item), 'member');
    return result;
  }
  const fingerprint = freshContentFilterFingerprint(settings);
  for (const item of candidates) {
    const key = freshPresentationKey(item);
    if (
      item.contentFilterFingerprint !== fingerprint ||
      item.matchesContentFilters == null
    ) {
      result.set(key, 'unknown');
    } else {
      result.set(key, item.matchesContentFilters ? 'member' : 'absent');
    }
  }
  return result;
};
