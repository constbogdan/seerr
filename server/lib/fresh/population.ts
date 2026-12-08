import FreshDiscovery from '@server/entity/FreshDiscovery';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import type { FreshSettings } from '@server/lib/settings';
import type { DataSource } from 'typeorm';

export type FreshIdentity = { mediaType: 'movie' | 'tv'; tmdbId: number };

/** Shared default-feed population predicate; callers may narrow it before evaluation. */
export const buildFreshPopulationQuery = (
  database: DataSource,
  settings: FreshSettings,
  now: Date,
  options: {
    mediaType?: 'movie' | 'tv';
    category?: 'animation' | 'documentary';
    identities?: FreshIdentity[];
  } = {}
) => {
  const query = database
    .getRepository(FreshDiscovery)
    .createQueryBuilder('discovery')
    .select('discovery.mediaType', 'mediaType')
    .addSelect('discovery.tmdbId', 'tmdbId')
    .addSelect('MAX(discovery.discoveredAt)', 'discoveredAt')
    .addSelect('MIN(discovery.title)', 'title')
    .where('discovery.sourceKey = :sourceKey', {
      sourceKey: freshSourceKey(settings),
    })
    .andWhere(
      'discovery.discoveredAt >= :cutoff AND discovery.discoveredAt <= :now',
      {
        cutoff: new Date(
          now.getTime() - settings.freshVisibilityDays * 86400000
        ),
        now,
      }
    )
    .andWhere(
      'NOT EXISTS (SELECT 1 FROM blocklist blocked WHERE blocked."tmdbId" = discovery."tmdbId" AND blocked."mediaType" = discovery."mediaType")'
    )
    .groupBy('discovery.mediaType')
    .addGroupBy('discovery.tmdbId');
  if (options.mediaType)
    query.andWhere('discovery.mediaType = :mediaType', {
      mediaType: options.mediaType,
    });
  if (options.category) {
    const column =
      options.category === 'animation' ? 'isAnimation' : 'isDocumentary';
    query.andWhere(
      `EXISTS (SELECT 1 FROM fresh_discovery anchor WHERE
        anchor."sourceKey" = discovery."sourceKey" AND
        anchor."mediaType" = discovery."mediaType" AND
        anchor."tmdbId" = discovery."tmdbId" AND
        anchor."eventKey" = CASE WHEN discovery."mediaType" = 'movie' THEN 'movie' ELSE 'series' END AND
        anchor."${column}" = :classified)`,
      { classified: true }
    );
  }
  if (options.identities) {
    const movieIds = options.identities
      .filter((item) => item.mediaType === 'movie')
      .map((item) => item.tmdbId);
    const tvIds = options.identities
      .filter((item) => item.mediaType === 'tv')
      .map((item) => item.tmdbId);
    if (movieIds.length && tvIds.length)
      query.andWhere(
        '((discovery.mediaType = :targetMovieType AND discovery.tmdbId IN (:...movieIds)) OR (discovery.mediaType = :targetTvType AND discovery.tmdbId IN (:...tvIds)))',
        { targetMovieType: 'movie', targetTvType: 'tv', movieIds, tvIds }
      );
    else if (movieIds.length)
      query.andWhere(
        'discovery.mediaType = :targetMovieType AND discovery.tmdbId IN (:...movieIds)',
        { targetMovieType: 'movie', movieIds }
      );
    else if (tvIds.length)
      query.andWhere(
        'discovery.mediaType = :targetTvType AND discovery.tmdbId IN (:...tvIds)',
        { targetTvType: 'tv', tvIds }
      );
    else query.andWhere('1 = 0');
  }
  return query;
};
