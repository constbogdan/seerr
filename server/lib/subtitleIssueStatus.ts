import { IssueStatus, IssueType } from '@server/constants/issue';
import { MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Issue from '@server/entity/Issue';
import Media from '@server/entity/Media';
import { In } from 'typeorm';

export const MAX_SUBTITLE_STATUS_SCOPES = 50;

export interface SubtitleIssueScope {
  mediaId: number;
  problemSeason: number;
  problemEpisode: number;
}

export type SubtitleIssueStatus = 'none' | 'open' | 'resolved';

export interface SubtitleIssueScopeStatus extends SubtitleIssueScope {
  exactStatus: SubtitleIssueStatus;
  aggregateStatus: SubtitleIssueStatus;
}

const validId = (value: unknown) =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 2147483647;

const validCoordinate = (value: unknown) =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 2147483647;

export function parseSubtitleIssueScopes(body: unknown): SubtitleIssueScope[] {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== 'scopes') ||
    !Array.isArray((body as { scopes?: unknown }).scopes)
  ) {
    throw new SubtitleStatusError(400, 'Expected a scopes array.');
  }
  const scopes = (body as { scopes: unknown[] }).scopes;
  if (scopes.length < 1 || scopes.length > MAX_SUBTITLE_STATUS_SCOPES) {
    throw new SubtitleStatusError(
      400,
      `Expected 1 to ${MAX_SUBTITLE_STATUS_SCOPES} scopes.`
    );
  }
  const unique = new Map<string, SubtitleIssueScope>();
  for (const scope of scopes) {
    if (
      !scope ||
      typeof scope !== 'object' ||
      Array.isArray(scope) ||
      Object.keys(scope).some(
        (key) =>
          key !== 'mediaId' &&
          key !== 'problemSeason' &&
          key !== 'problemEpisode'
      )
    ) {
      throw new SubtitleStatusError(400, 'Invalid subtitle issue scope.');
    }
    const { mediaId, problemSeason, problemEpisode } = scope as Record<
      string,
      unknown
    >;
    if (
      !validId(mediaId) ||
      !validCoordinate(problemSeason) ||
      !validCoordinate(problemEpisode)
    ) {
      throw new SubtitleStatusError(
        400,
        'Invalid subtitle issue scope coordinates.'
      );
    }
    const target = {
      mediaId: mediaId as number,
      problemSeason: problemSeason as number,
      problemEpisode: problemEpisode as number,
    };
    unique.set(`${mediaId}:${problemSeason}:${problemEpisode}`, target);
  }
  return [...unique.values()];
}

const statusFromRank = (rank: unknown): SubtitleIssueStatus => {
  const numericRank = Number(rank ?? 0);
  return numericRank >= 2 ? 'open' : numericRank === 1 ? 'resolved' : 'none';
};

/** Read-only, two-query batch projection. No Issue entities or private fields leave the DB. */
export async function getSubtitleIssueStatuses(
  scopes: SubtitleIssueScope[]
): Promise<SubtitleIssueScopeStatus[]> {
  const mediaIds = [...new Set(scopes.map((scope) => scope.mediaId))];
  const media = await getRepository(Media).find({
    where: { id: In(mediaIds) },
    select: { id: true, mediaType: true },
    loadEagerRelations: false,
  });
  const mediaById = new Map(media.map((item) => [item.id, item]));
  if (media.length !== mediaIds.length) {
    throw new SubtitleStatusError(404, 'Media does not exist.');
  }
  for (const scope of scopes) {
    const item = mediaById.get(scope.mediaId);
    if (
      !item ||
      (item.mediaType !== MediaType.MOVIE && item.mediaType !== MediaType.TV) ||
      (item.mediaType === MediaType.MOVIE &&
        (scope.problemSeason !== 0 || scope.problemEpisode !== 0))
    ) {
      throw new SubtitleStatusError(400, 'Invalid subtitle issue scope.');
    }
  }

  const query = getRepository(Issue)
    .createQueryBuilder('issue')
    .innerJoin('issue.media', 'media')
    .select('media.id', 'mediaId')
    .where('media.id IN (:...mediaIds)', { mediaIds })
    .andWhere('issue.issueType = :issueType', {
      issueType: IssueType.SUBTITLES,
    })
    .andWhere('issue.status IN (:...statuses)', {
      statuses: [IssueStatus.OPEN, IssueStatus.RESOLVED],
    })
    .groupBy('media.id');
  scopes.forEach((scope, index) => {
    const season = `season${index}`;
    const episode = `episode${index}`;
    query.setParameter(season, scope.problemSeason);
    query.setParameter(episode, scope.problemEpisode);
    const exact = `issue.problemSeason = :${season} AND issue.problemEpisode = :${episode}`;
    const item = mediaById.get(scope.mediaId);
    const aggregate =
      item?.mediaType === MediaType.MOVIE || scope.problemEpisode > 0
        ? exact
        : scope.problemSeason > 0
          ? `issue.problemSeason = :${season}`
          : '1 = 1';
    const rank =
      `CASE WHEN issue.status = :openStatus THEN 2 ` +
      `WHEN issue.status = :resolvedStatus THEN 1 ELSE 0 END`;
    const forMedia = `media.id = :scopeMedia${index}`;
    query.setParameter(`scopeMedia${index}`, scope.mediaId);
    query.addSelect(
      `MAX(CASE WHEN ${forMedia} AND ${exact} THEN ${rank} ELSE 0 END)`,
      `exact${index}`
    );
    query.addSelect(
      `MAX(CASE WHEN ${forMedia} AND ${aggregate} THEN ${rank} ELSE 0 END)`,
      `aggregate${index}`
    );
  });
  query.setParameters({
    openStatus: IssueStatus.OPEN,
    resolvedStatus: IssueStatus.RESOLVED,
  });
  // The number of selected columns and returned rows is bounded by the validated
  // scope list. Aggregation happens in SQL, including long issue histories.
  const rows = await query.getRawMany<Record<string, unknown>>();
  const byMedia = new Map(rows.map((row) => [Number(row.mediaId), row]));
  return scopes.map((scope, index) => {
    const row = byMedia.get(scope.mediaId);
    return {
      ...scope,
      exactStatus: statusFromRank(row?.[`exact${index}`]),
      aggregateStatus: statusFromRank(row?.[`aggregate${index}`]),
    };
  });
}

export class SubtitleStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}
