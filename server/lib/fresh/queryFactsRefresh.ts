import type TheMovieDb from '@server/api/themoviedb';
import FreshDiscovery from '@server/entity/FreshDiscovery';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { isFreshPermanentlyUnavailable } from '@server/lib/fresh/presentation';
import {
  evaluateFreshContentFilters,
  freshContentFilterFingerprint,
} from '@server/lib/fresh/queryFacts';
import {
  catalogQueryFacts,
  mapCatalogMetadata,
} from '@server/lib/mediaEnrichment';
import type { FreshSettings } from '@server/lib/settings';
import type { DataSource } from 'typeorm';

const DAY = 86_400_000;

/** Select active title anchors from event evidence, including recently discovered seasons. */
const activeAnchors = (
  database: DataSource,
  settings: FreshSettings,
  now: Date
) => {
  const active = database
    .getRepository(FreshDiscovery)
    .createQueryBuilder('event')
    .select('event.mediaType', 'mediaType')
    .addSelect('event.tmdbId', 'tmdbId')
    .addSelect('MAX(event.discoveredAt)', 'latest')
    .where('event.sourceKey = :sourceKey', {
      sourceKey: freshSourceKey(settings),
    })
    .andWhere('event.discoveredAt >= :cutoff AND event.discoveredAt <= :now', {
      cutoff: new Date(now.getTime() - settings.freshVisibilityDays * DAY),
      now,
    })
    .groupBy('event.mediaType')
    .addGroupBy('event.tmdbId');
  return database
    .getRepository(FreshDiscovery)
    .createQueryBuilder('anchor')
    .innerJoin(
      `(${active.getQuery()})`,
      'active',
      'active."mediaType" = anchor."mediaType" AND active."tmdbId" = anchor."tmdbId"'
    )
    .setParameters(active.getParameters())
    .where('anchor."sourceKey" = :sourceKey', {
      sourceKey: freshSourceKey(settings),
    })
    .andWhere(
      `((anchor."mediaType" = 'movie' AND anchor."eventKey" = 'movie') OR (anchor."mediaType" = 'tv' AND anchor."eventKey" = 'series'))`
    );
};

export const summarizeFreshQueryFacts = async (
  database: DataSource,
  settings: FreshSettings,
  now: Date
) => {
  const fingerprint = freshContentFilterFingerprint(settings);
  const row = await activeAnchors(database, settings, now)
    .select('COUNT(*)', 'activeTitles')
    .addSelect(
      'SUM(CASE WHEN anchor."contentFilterFingerprint" = :fingerprint AND anchor."matchesContentFilters" = :yes THEN 1 ELSE 0 END)',
      'included'
    )
    .addSelect(
      'SUM(CASE WHEN anchor."contentFilterFingerprint" = :fingerprint AND anchor."matchesContentFilters" = :no THEN 1 ELSE 0 END)',
      'excluded'
    )
    .addSelect(
      'SUM(CASE WHEN anchor."contentFilterFingerprint" IS NULL OR anchor."contentFilterFingerprint" != :fingerprint THEN 1 ELSE 0 END)',
      'stale'
    )
    .setParameters({ fingerprint, yes: true, no: false })
    .getRawOne<{
      activeTitles: string | number;
      included: string | number;
      excluded: string | number;
      stale: string | number;
    }>();
  const activeTitles = Number(row?.activeTitles ?? 0);
  const included = Number(row?.included ?? 0);
  const excluded = Number(row?.excluded ?? 0);
  return {
    activeTitles,
    included,
    excluded,
    unknown: activeTitles - included - excluded,
    stale: Number(row?.stale ?? 0),
  };
};

/** Reclassify persisted local facts without fetching or changing observations. */
export const reclassifyFreshQueryFacts = async ({
  database,
  settings,
  now,
  canContinue = () => true,
  limit = 1000,
}: {
  database: DataSource;
  settings: FreshSettings;
  now: Date;
  canContinue?: () => boolean;
  limit?: number;
}) => {
  const repository = database.getRepository(FreshDiscovery);
  const fingerprint = freshContentFilterFingerprint(settings);
  let recalculated = 0;
  const stale = await activeAnchors(database, settings, now)
    .andWhere(
      '(anchor."contentFilterFingerprint" IS NULL OR anchor."contentFilterFingerprint" != :fingerprint)',
      { fingerprint }
    )
    .orderBy('anchor.id', 'ASC')
    .limit(limit)
    .getMany();
  for (const row of stale) {
    if (!canContinue()) break;
    const outcome = await repository
      .createQueryBuilder()
      .update()
      .set({
        matchesContentFilters: evaluateFreshContentFilters(row, settings),
        contentFilterFingerprint: fingerprint,
      })
      .where('id = :id', { id: row.id })
      .andWhere(
        row.metadataUpdatedAt
          ? '"metadataUpdatedAt" = :previous'
          : '"metadataUpdatedAt" IS NULL',
        { previous: row.metadataUpdatedAt }
      )
      .andWhere(
        row.metadataPartialObservedAt
          ? '"metadataPartialObservedAt" = :previousPartial'
          : '"metadataPartialObservedAt" IS NULL',
        { previousPartial: row.metadataPartialObservedAt }
      )
      .execute();
    recalculated += outcome.affected ?? 0;
  }
  return { examined: stale.length, recalculated };
};

/** Bounded work using the existing Fresh job. Stale filter fingerprints never authorize a read. */
export const refreshFreshQueryFacts = async ({
  database,
  settings,
  provider,
  now,
  canContinue = () => true,
  signal,
  limit = 20,
  backfillLimit = limit,
}: {
  database: DataSource;
  settings: FreshSettings;
  provider: Pick<TheMovieDb, 'getMediaSummary'>;
  now: Date;
  canContinue?: () => boolean;
  signal?: AbortSignal;
  limit?: number;
  backfillLimit?: number;
}) => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(backfillLimit) ||
    backfillLimit < limit ||
    backfillLimit > 100
  )
    throw new Error('Invalid Fresh metadata batch limit');
  const repository = database.getRepository(FreshDiscovery);
  const fingerprint = freshContentFilterFingerprint(settings);
  const { recalculated } = await reclassifyFreshQueryFacts({
    database,
    settings,
    now,
    canContinue,
  });
  const due = activeAnchors(database, settings, now)
    .andWhere(
      '(anchor."metadataRetryAt" IS NULL OR anchor."metadataRetryAt" <= :now)',
      { now }
    )
    .andWhere(
      `(anchor."metadataUpdatedAt" IS NULL OR anchor."metadataUpdatedAt" <= :weekly OR (anchor."metadataUpdatedAt" <= :daily AND active."latest" >= :recent))`,
      {
        daily: new Date(now.getTime() - DAY),
        weekly: new Date(now.getTime() - 7 * DAY),
        recent: new Date(now.getTime() - 30 * DAY),
      }
    );
  const missing =
    backfillLimit > limit &&
    (await due
      .clone()
      .andWhere('anchor."metadataUpdatedAt" IS NULL')
      .getExists());
  const batchLimit = missing ? backfillLimit : limit;
  // Reserve capacity for both newly discovered and previously observed titles,
  // so a sustained influx of either cannot starve the other. A one-item test
  // batch alternates priority by tick.
  const unknownQuota =
    batchLimit === 1
      ? Math.floor(now.getTime() / 300000) % 2 === 0
        ? 1
        : 0
      : Math.ceil(batchLimit / 2);
  const unknownQuery = () =>
    due
      .clone()
      .andWhere('anchor."metadataUpdatedAt" IS NULL')
      .orderBy('anchor.id', 'ASC');
  const knownQuery = () =>
    due
      .clone()
      .andWhere('anchor."metadataUpdatedAt" IS NOT NULL')
      .orderBy('anchor.metadataUpdatedAt', 'ASC')
      .addOrderBy('anchor.id', 'ASC');
  const unknown = unknownQuota
    ? await unknownQuery().limit(unknownQuota).getMany()
    : [];
  const knownQuota = batchLimit - unknown.length;
  const known = knownQuota
    ? await knownQuery().limit(knownQuota).getMany()
    : [];
  const remaining = batchLimit - unknown.length - known.length;
  const moreUnknown = remaining
    ? await unknownQuery().offset(unknown.length).limit(remaining).getMany()
    : [];
  const rows = [...unknown, ...known, ...moreUnknown];
  let refreshed = 0;
  let failed = 0;
  for (const row of rows) {
    if (!canContinue()) break;
    let retryPartial = row.metadataPartialObservedAt;
    try {
      let observedAt: number | undefined;
      const raw = await provider.getMediaSummary(
        row.mediaType,
        row.tmdbId,
        signal,
        'en',
        (value) => {
          observedAt = value;
        }
      );
      if (signal?.aborted || !canContinue()) break;
      const metadata = mapCatalogMetadata(
        { mediaType: row.mediaType, tmdbId: row.tmdbId },
        'en',
        raw
      );
      const facts = metadata && catalogQueryFacts(metadata);
      if (
        !facts ||
        observedAt === undefined ||
        !Number.isFinite(observedAt) ||
        observedAt <= 0 ||
        observedAt > Date.now()
      )
        throw new Error('Incomplete Fresh metadata observation');
      const observedDate = new Date(observedAt);
      if (
        (row.metadataUpdatedAt && row.metadataUpdatedAt > observedDate) ||
        (row.metadataPartialObservedAt &&
          row.metadataPartialObservedAt > observedDate)
      )
        throw new Error('Stale Fresh metadata observation');
      const validLanguage =
        facts.originalLanguage && /^[a-z]{2}$/.test(facts.originalLanguage)
          ? facts.originalLanguage
          : null;
      if (
        facts.genreIds === null ||
        validLanguage === null ||
        facts.voteAverage === null ||
        facts.voteCount === null
      ) {
        // A partial response can update valid facts without overwriting missing
        // fields or claiming a complete fresh observation.
        const merged = {
          genreIds: facts.genreIds ?? row.genreIds,
          originalLanguage: validLanguage ?? row.originalLanguage,
          voteAverage: facts.voteAverage ?? row.voteAverage,
          voteCount: facts.voteCount ?? row.voteCount,
        };
        const partial = await repository
          .createQueryBuilder()
          .update()
          .set({
            ...merged,
            metadataUnavailableAt: null,
            metadataPartialObservedAt: observedDate,
            ...(facts.isAnimation === null
              ? {}
              : { isAnimation: facts.isAnimation }),
            ...(facts.isDocumentary === null
              ? {}
              : { isDocumentary: facts.isDocumentary }),
            matchesContentFilters: evaluateFreshContentFilters(
              merged,
              settings
            ),
            contentFilterFingerprint: fingerprint,
          })
          .where('id = :id', { id: row.id })
          .andWhere(
            row.metadataUpdatedAt
              ? '"metadataUpdatedAt" = :previous'
              : '"metadataUpdatedAt" IS NULL',
            { previous: row.metadataUpdatedAt }
          )
          .andWhere(
            row.metadataPartialObservedAt
              ? '"metadataPartialObservedAt" = :previousPartial'
              : '"metadataPartialObservedAt" IS NULL',
            { previousPartial: row.metadataPartialObservedAt }
          )
          .execute();
        if (!partial.affected) continue;
        retryPartial = observedDate;
        throw new Error('Incomplete Fresh metadata observation');
      }
      const result = await repository
        .createQueryBuilder()
        .update()
        .set({
          genreIds: facts.genreIds,
          originalLanguage: facts.originalLanguage,
          voteAverage: facts.voteAverage,
          voteCount: facts.voteCount,
          isAnimation: facts.isAnimation,
          isDocumentary: facts.isDocumentary,
          metadataUpdatedAt: observedDate,
          metadataPartialObservedAt: null,
          metadataRetryAt: null,
          metadataAttempts: null,
          metadataUnavailableAt: null,
          matchesContentFilters: evaluateFreshContentFilters(facts, settings),
          contentFilterFingerprint: fingerprint,
        })
        .where('id = :id', { id: row.id })
        .andWhere(
          '("metadataUpdatedAt" IS NULL OR "metadataUpdatedAt" <= :observedAt)',
          { observedAt: observedDate }
        )
        .andWhere(
          '("metadataPartialObservedAt" IS NULL OR "metadataPartialObservedAt" <= :observedAt)',
          { observedAt: observedDate }
        )
        .execute();
      refreshed += result.affected ?? 0;
    } catch (error) {
      if (signal?.aborted || !canContinue()) break;
      failed++;
      const attempts = Math.min((row.metadataAttempts ?? 0) + 1, 1000);
      const delay =
        Math.min(24 * 60, 5 * 2 ** Math.min(attempts - 1, 8)) * 60_000;
      await repository
        .createQueryBuilder()
        .update()
        .set({
          metadataAttempts: attempts,
          metadataRetryAt: new Date(now.getTime() + delay),
          ...(isFreshPermanentlyUnavailable(error, row)
            ? { metadataUnavailableAt: now }
            : {}),
        })
        .where('id = :id', { id: row.id })
        .andWhere(
          row.metadataUpdatedAt
            ? '"metadataUpdatedAt" = :previous'
            : '"metadataUpdatedAt" IS NULL',
          { previous: row.metadataUpdatedAt }
        )
        .andWhere(
          retryPartial
            ? '"metadataPartialObservedAt" = :retryPartial'
            : '"metadataPartialObservedAt" IS NULL',
          { retryPartial }
        )
        .execute();
    }
  }
  const statistics = await activeAnchors(database, settings, now)
    .select('COUNT(*)', 'activeTitles')
    .addSelect(
      'SUM(CASE WHEN anchor."metadataUpdatedAt" IS NULL THEN 1 ELSE 0 END)',
      'missingMetadata'
    )
    .addSelect(
      'SUM(CASE WHEN anchor."metadataUpdatedAt" IS NOT NULL THEN 1 ELSE 0 END)',
      'usableFacts'
    )
    .addSelect(
      'SUM(CASE WHEN anchor."contentFilterFingerprint" IS NULL OR anchor."contentFilterFingerprint" != :fingerprint OR anchor."matchesContentFilters" IS NULL THEN 1 ELSE 0 END)',
      'awaitingEligibility'
    )
    .addSelect('MAX(anchor."metadataUpdatedAt")', 'lastObservation')
    .setParameter('fingerprint', fingerprint)
    .getRawOne<{
      activeTitles: string | number;
      missingMetadata: string | number | null;
      usableFacts: string | number | null;
      awaitingEligibility: string | number | null;
      lastObservation: string | Date | null;
    }>();
  return {
    recalculated,
    examined: rows.length,
    refreshed,
    failed,
    activeTitles: Number(statistics?.activeTitles ?? 0),
    missingMetadata: Number(statistics?.missingMetadata ?? 0),
    usableFacts: Number(statistics?.usableFacts ?? 0),
    awaitingEligibility: Number(statistics?.awaitingEligibility ?? 0),
    lastObservation: statistics?.lastObservation ?? null,
  };
};
