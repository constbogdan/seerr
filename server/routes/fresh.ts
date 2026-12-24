import type {
  TmdbMovieDetails,
  TmdbMovieResult,
  TmdbTvDetails,
  TmdbTvResult,
} from '@server/api/themoviedb/interfaces';
import { FRESH_PAGE_SIZE } from '@server/constants/fresh';
import dataSource from '@server/datasource';
import Media from '@server/entity/Media';
import { resolveFreshCatalogPresentation } from '@server/lib/fresh/catalogPresentation';
import { hasFreshContentFilters } from '@server/lib/fresh/contentFilters';
import {
  freshFilterReadIsCurrent,
  freshFilterReadRevision,
} from '@server/lib/fresh/filterTransition';
import { buildFreshPopulationQuery } from '@server/lib/fresh/population';
import {
  freshPresentationKey,
  type FreshProviderPresentation,
} from '@server/lib/fresh/presentation';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import freshService from '@server/lib/fresh/service';
import { isFreshMetricSort, type FreshSort } from '@server/lib/fresh/types';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { mapMovieResult, mapTvResult } from '@server/models/Search';
import { Router } from 'express';

const defaultFreshPresentation = (
  rows: Parameters<typeof resolveFreshCatalogPresentation>[0],
  locale: string
) => resolveFreshCatalogPresentation(rows, locale);

export const createFreshRoutes = ({
  database = dataSource,
  settings: readSettings = () => getSettings().fresh,
  status: readStatus = () => freshService.status(),
  presentation: present = defaultFreshPresentation,
  related: relatedMedia = Media.getRelatedMedia.bind(Media),
} = {}) => {
  const freshRoutes = Router();
  freshRoutes.get('/', async (req, res, next) => {
    // Administrative catalogs must never enter a shared HTTP cache.
    res.set('Cache-Control', 'private, no-store');
    const visibility = req.query.visibility ?? 'included';
    if (
      typeof visibility !== 'string' ||
      !['included', 'excluded', 'unknown', 'all'].includes(visibility)
    )
      return next({ status: 400, message: 'Invalid Fresh visibility.' });
    if (visibility !== 'included' && !req.user?.hasPermission(Permission.ADMIN))
      return next({
        status: 403,
        message: 'Administrator permission required.',
      });
    const filterRevision = freshFilterReadRevision();
    if (filterRevision === undefined && readSettings().enabled)
      return next({ status: 503, message: 'Fresh filters are being updated.' });
    let stage = 'settings';
    const category = req.query.category;
    if (
      category !== undefined &&
      category !== 'animation' &&
      category !== 'documentary'
    )
      return next({ status: 400, message: 'Invalid Fresh category.' });
    try {
      // Freeze the source, window and filter inputs for this response even if
      // an administrator updates the shared settings object while it awaits.
      const settings = structuredClone(readSettings());
      stage = 'status';
      const status = await readStatus();
      const page = Math.max(
        1,
        Math.min(1000000, Math.trunc(Number(req.query.page) || 1))
      );
      if (settings.enabled && !freshFilterReadIsCurrent(filterRevision))
        return next({
          status: 503,
          message: 'Fresh filters are being updated.',
        });
      if (!settings.enabled)
        return res.json({
          page,
          totalPages: 0,
          totalResults: 0,
          results: [],
          status: {
            status: status.status,
            refreshing: status.refreshing,
            backfillComplete: status.backfillComplete,
            itemCount: 0,
            // Required by released Mosaic clients; reserved, not a work count.
            pendingWork: 0,
          },
        });
      const now = new Date();
      stage = 'population_count';
      const query = buildFreshPopulationQuery(database, settings, now, {
        withFacts: true,
      });
      const mediaType =
        req.query.mediaType === 'movie' || req.query.mediaType === 'tv'
          ? req.query.mediaType
          : undefined;
      const scope = (alias: string) =>
        [
          ...(mediaType ? [`${alias}."mediaType" = :browseMediaType`] : []),
          ...(category
            ? [
                `${alias}."${category === 'animation' ? 'isAnimation' : 'isDocumentary'}" = :classified`,
              ]
            : []),
        ].join(' AND ') || '1 = 1';
      const sort: FreshSort =
        req.query.sort === 'oldest' || isFreshMetricSort(req.query.sort)
          ? req.query.sort
          : 'freshest';
      const filtered = hasFreshContentFilters(settings);
      const fingerprint = freshContentFilterFingerprint(settings);
      const eligible = database
        .createQueryBuilder()
        .select('population.*')
        .from('population', 'population');
      if (filtered && visibility === 'included')
        eligible.where(
          'population."contentFilterFingerprint" = :fingerprint AND population."matchesContentFilters" = :matches',
          { fingerprint, matches: true }
        );
      else if (filtered && visibility === 'excluded')
        eligible.where(
          'population."contentFilterFingerprint" = :fingerprint AND population."matchesContentFilters" = :excluded',
          { fingerprint, excluded: false }
        );
      else if (filtered && visibility === 'unknown')
        eligible.where(
          '(population."contentFilterFingerprint" IS NULL OR population."contentFilterFingerprint" != :fingerprint OR population."matchesContentFilters" IS NULL)',
          { fingerprint }
        );
      else if (
        !filtered &&
        (visibility === 'excluded' || visibility === 'unknown')
      )
        eligible.where('1 = 0');
      const browsable = database
        .createQueryBuilder()
        .select('eligible.*')
        .from('eligible', 'eligible')
        .where(scope('eligible'));
      const uncertain = filtered
        ? '("contentFilterFingerprint" IS NULL OR "contentFilterFingerprint" != :fingerprint OR "matchesContentFilters" IS NULL)'
        : '1 = 0';
      const totals = database
        .createQueryBuilder()
        .select('COUNT(*)', 'totalResults')
        .addSelect('(SELECT COUNT(*) FROM eligible)', 'itemCount')
        .addSelect(
          `(SELECT COUNT(*) FROM population WHERE ${scope('population')} AND ${uncertain} AND "metadataUpdatedAt" IS NULL AND "metadataAttempts" IS NULL AND "metadataUnavailableAt" IS NULL)`,
          'unattemptedResults'
        )
        .from('browsable', 'browsable');
      stage = 'population_query';
      const selected = database
        .createQueryBuilder()
        .select('browsable.*')
        .from('browsable', 'browsable');
      if (isFreshMetricSort(sort)) {
        const column =
          sort === 'vote_average' ? '"voteAverage"' : '"voteCount"';
        selected
          .orderBy(`CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END`, 'ASC')
          .addOrderBy(column, 'DESC')
          .addOrderBy('"discoveredAt"', 'DESC');
      } else
        selected.orderBy('"discoveredAt"', sort === 'oldest' ? 'ASC' : 'DESC');
      selected
        .addOrderBy('"mediaType"', 'ASC')
        .addOrderBy('"tmdbId"', 'ASC')
        .offset((page - 1) * FRESH_PAGE_SIZE)
        .limit(FRESH_PAGE_SIZE);
      // One SQL statement gives the count and selected page the same database
      // snapshot without holding a transaction while provider work runs.
      const responseQuery = database
        .createQueryBuilder()
        .addCommonTableExpression(query, 'population')
        .addCommonTableExpression(eligible, 'eligible')
        .addCommonTableExpression(browsable, 'browsable')
        .select('selected.*')
        .addSelect('summary."totalResults"', 'totalResults')
        .addSelect('summary."itemCount"', 'itemCount')
        .addSelect('summary."unattemptedResults"', 'unattemptedResults')
        .from(`(${totals.getQuery()})`, 'summary')
        .leftJoin(`(${selected.getQuery()})`, 'selected', '1 = 1')
        .setParameters({
          ...query.getParameters(),
          fingerprint,
          matches: true,
          excluded: false,
          browseMediaType: mediaType,
          classified: true,
        });
      if (isFreshMetricSort(sort)) {
        const column =
          sort === 'vote_average'
            ? 'selected."voteAverage"'
            : 'selected."voteCount"';
        responseQuery
          .orderBy(`CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END`, 'ASC')
          .addOrderBy(column, 'DESC')
          .addOrderBy('selected."discoveredAt"', 'DESC');
      } else
        responseQuery.orderBy(
          'selected."discoveredAt"',
          sort === 'oldest' ? 'ASC' : 'DESC'
        );
      const result = await responseQuery
        .addOrderBy('selected."mediaType"', 'ASC')
        .addOrderBy('selected."tmdbId"', 'ASC')
        .getRawMany<{
          mediaType: 'movie' | 'tv';
          tmdbId: number;
          discoveredAt: Date | string;
          title: string;
          voteAverage: number | null;
          voteCount: number | string | null;
          genreIds: string | null;
          originalLanguage: string | null;
          totalResults: number | string;
          itemCount: number | string;
          unattemptedResults: number | string;
        }>();
      const totalResults = Number(result[0]?.totalResults ?? 0);
      const itemCount = Number(result[0]?.itemCount ?? 0);
      // Avoid presenting an initializing dataset as an authoritative empty
      // result during a running job. An unresolved record must not keep the
      // feed unavailable indefinitely after that bounded job ends.
      if (
        visibility === 'included' &&
        status.refreshing &&
        totalResults === 0 &&
        Number(result[0]?.unattemptedResults ?? 0) > 0
      )
        throw new Error('fresh_filter_metadata_unavailable');
      const rows = result.filter((item) => item.tmdbId != null);
      stage = 'presentation_and_related';
      const [related, presentations] = await Promise.all([
        relatedMedia(
          req.user,
          rows.map(({ tmdbId, mediaType }) => ({ tmdbId, mediaType })),
          { includeActiveRequest: true }
        ),
        present(rows, req.locale ?? 'en')
          .then((outcome) => outcome.presentations)
          .catch(() => new Map<string, FreshProviderPresentation>()),
      ]);
      stage = 'response_mapping';
      const results = rows.map((item) => {
        const media = related.find(
          (value) =>
            value.tmdbId === item.tmdbId && value.mediaType === item.mediaType
        );
        const presentation = presentations.get(freshPresentationKey(item));
        const common = {
          id: item.tmdbId,
          media_type: item.mediaType,
          genre_ids: presentation?.genres?.map((genre) => genre.id) ?? [],
          original_language: '',
          overview: '',
          popularity: 0,
          ...presentation,
          // Display the same snapshot used for SQL ordering. A presentation
          // response must not silently change this page's ranked metrics.
          vote_average:
            item.voteAverage === null ? 0 : Number(item.voteAverage),
          vote_count: item.voteCount === null ? 0 : Number(item.voteCount),
        };
        const result =
          item.mediaType === 'movie'
            ? mapMovieResult(
                {
                  adult: false,
                  title: item.title,
                  original_title: item.title,
                  release_date: '',
                  video: false,
                  ...common,
                } as TmdbMovieResult & Partial<TmdbMovieDetails>,
                media
              )
            : mapTvResult(
                {
                  name: item.title,
                  original_name: item.title,
                  first_air_date: '',
                  origin_country: [],
                  ...common,
                } as TmdbTvResult & Partial<TmdbTvDetails>,
                media
              );
        const value =
          item.discoveredAt instanceof Date
            ? item.discoveredAt.toISOString()
            : item.discoveredAt.replace(' ', 'T');
        const date = new Date(
          /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + 'Z'
        );
        return { ...result, freshFirstSeenAt: date.toISOString() };
      });
      if (!freshFilterReadIsCurrent(filterRevision))
        return next({
          status: 503,
          message: 'Fresh filters are being updated.',
        });
      return res.json({
        page,
        totalPages: Math.ceil(totalResults / FRESH_PAGE_SIZE),
        totalResults,
        results,
        status: {
          status: status.status,
          refreshing: status.refreshing,
          backfillComplete: status.backfillComplete,
          itemCount,
          // Required by released Mosaic clients; reserved, not a work count.
          pendingWork: 0,
        },
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      logger.warn('Fresh request unavailable', {
        label: 'Fresh',
        stage,
        reason: [
          'fresh_filter_population_limit',
          'fresh_filter_population_changed',
          'fresh_filter_metadata_unavailable',
          'fresh_filter_metadata_conflict',
          'fresh_filter_metadata_budget',
          'fresh_filter_evaluation_busy',
        ].includes(code)
          ? code
          : 'unexpected',
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      return next({ status: 503, message: 'Unable to retrieve Fresh media.' });
    }
  });
  return freshRoutes;
};
export default createFreshRoutes();
