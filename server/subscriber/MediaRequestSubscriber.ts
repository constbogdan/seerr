import { DEFAULT_DOWNLOAD_QUEUE_SIZE } from '@server/api/servarr/base';
import type {
  RadarrMovie,
  RadarrMovieOptions,
} from '@server/api/servarr/radarr';
import RadarrAPI from '@server/api/servarr/radarr';
import type {
  AddSeriesOptions,
  SonarrSeries,
} from '@server/api/servarr/sonarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import TheMovieDb from '@server/api/themoviedb';
import { ANIME_KEYWORD_ID } from '@server/api/themoviedb/constants';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import type { OverflowSettings } from '@server/constants/overflow';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import Season from '@server/entity/Season';
import SeasonRequest from '@server/entity/SeasonRequest';
import acquisitionMonitor from '@server/lib/acquisitionMonitor';
import notificationManager, { Notification } from '@server/lib/notifications';
import {
  evaluateOverflowPlacement,
  findUniqueStorageRoot,
  resolveOverflowRoutingTags,
} from '@server/lib/overflowRouting';
import {
  failApprovedRequest,
  linkAcceptedProviderMedia,
  requestIdentity,
  transitionRequestStatus,
  type RequestIdentity,
} from '@server/lib/requestLifecycleState';
import { getSettings } from '@server/lib/settings';
import { discoverStorageLocations } from '@server/lib/storageSettings';
import logger from '@server/logger';
import { withNestedTransaction } from '@server/utils/nestedTransaction';
import { isEqual, truncate } from 'lodash';
import type {
  EntityManager,
  EntitySubscriberInterface,
  InsertEvent,
  RemoveEvent,
  UpdateEvent,
} from 'typeorm';
import { EventSubscriber, Not } from 'typeorm';

const sanitizeDisplayName = (displayName: string): string => {
  return displayName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/gi, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
};

export const wakeAcquisitionMonitorForDispatch = (): void => {
  acquisitionMonitor.wake('seerr-request');
};

/** Existing-parent state changes must not cascade a captured Season graph. */
export const updateRequestStatus = async (
  manager: EntityManager,
  request: MediaRequest,
  status: MediaRequestStatus,
  modifiedById?: number
): Promise<MediaRequest | null> => {
  const ownedManager = manager;
  const current = await transitionRequestStatus(
    ownedManager,
    requestIdentity(request),
    [request.status],
    status,
    modifiedById
  );
  if (!current) return null;
  // Another winning transition may have superseded this write before the reload.
  // Its owner, not this approval/retry, owns the resulting lifecycle effects.
  if (current.status !== status) return current;
  await current.notifyApprovedOrDeclined();
  await new MediaRequestSubscriber().handleRequestUpdate(
    current,
    ownedManager,
    request.status
  );
  return ownedManager.getRepository(MediaRequest).findOneBy({ id: request.id });
};

export const shouldEvaluateMovieOverflow = (
  overflow: Pick<OverflowSettings, 'enabled' | 'routes'>
): boolean =>
  overflow.enabled && overflow.routes.some((route) => route.enabled);

export const shouldEvaluateAutomaticSeriesPlacement = (
  overflow: Pick<OverflowSettings, 'automaticSeriesPlacement'>
): boolean => overflow.automaticSeriesPlacement;

@EventSubscriber()
export class MediaRequestSubscriber implements EntitySubscriberInterface<MediaRequest> {
  private async failRequest(manager: EntityManager, identity: RequestIdentity) {
    try {
      const request = await failApprovedRequest(manager, identity);
      if (!request || request.status !== MediaRequestStatus.FAILED) {
        logger.debug('Obsolete request failure suppressed', {
          label: 'Media Request',
          requestId: identity.id,
        });
        return;
      }
      logger.warn(
        'Provider dispatch failed, marking eligible request as FAILED',
        {
          label: 'Media Request',
          requestId: identity.id,
        }
      );
      await MediaRequest.sendNotification(
        request,
        request.media,
        Notification.MEDIA_FAILED
      );
    } catch (error) {
      logger.error('Failed to record request failure', {
        label: 'Media Request',
        requestId: identity.id,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }
  private async notifyAvailableMovie(
    entity: MediaRequest,
    manager?: EntityManager
  ) {
    // Get fresh media state using event manager
    let latestMedia: Media | null = null;
    if (manager) {
      latestMedia = await manager.findOne(Media, {
        where: { id: entity.media.id },
      });
    }
    if (!latestMedia) {
      const mediaRepository = getRepository(Media);
      latestMedia = await mediaRepository.findOne({
        where: { id: entity.media.id },
      });
    }

    // Check availability using fresh media state
    if (
      !latestMedia ||
      latestMedia[entity.is4k ? 'status4k' : 'status'] !== MediaStatus.AVAILABLE
    ) {
      return;
    }

    const tmdb = new TheMovieDb();

    try {
      const movie = await tmdb.getMovie({
        movieId: entity.media.tmdbId,
      });

      notificationManager.sendNotification(Notification.MEDIA_AVAILABLE, {
        event: `${entity.is4k ? '4K ' : ''}Movie Request Now Available`,
        notifyAdmin: false,
        notifySystem: true,
        notifyUser: entity.requestedBy,
        subject: `${movie.title}${
          movie.release_date ? ` (${movie.release_date.slice(0, 4)})` : ''
        }`,
        message: truncate(movie.overview, {
          length: 500,
          separator: /\s/,
          omission: '…',
        }),
        media: latestMedia,
        image: `https://image.tmdb.org/t/p/w600_and_h900_bestv2${movie.poster_path}`,
        request: entity,
      });
    } catch (e) {
      logger.error('Something went wrong sending media notification(s)', {
        label: 'Notifications',
        errorMessage: e.message,
        mediaId: entity.id,
      });
    }
  }

  private async notifyAvailableSeries(
    entity: MediaRequest,
    manager?: EntityManager
  ) {
    // Get fresh media state with seasons using event manager
    let latestMedia: Media | null = null;
    if (manager) {
      latestMedia = await manager.findOne(Media, {
        where: { id: entity.media.id },
        relations: { seasons: true },
      });
    }
    if (!latestMedia) {
      const mediaRepository = getRepository(Media);
      latestMedia = await mediaRepository.findOne({
        where: { id: entity.media.id },
        relations: { seasons: true },
      });
    }

    if (!latestMedia) {
      return;
    }

    // Check availability using fresh media state
    const requestedSeasons =
      entity.seasons?.map((entitySeason) => entitySeason.seasonNumber) ?? [];
    const availableSeasons = latestMedia.seasons.filter(
      (season) =>
        season[entity.is4k ? 'status4k' : 'status'] === MediaStatus.AVAILABLE &&
        requestedSeasons.includes(season.seasonNumber)
    );
    const isMediaAvailable =
      availableSeasons.length > 0 &&
      availableSeasons.length === requestedSeasons.length;

    if (!isMediaAvailable) {
      return;
    }

    const tmdb = new TheMovieDb();

    try {
      const tv = await tmdb.getTvShow({ tvId: entity.media.tmdbId });

      notificationManager.sendNotification(Notification.MEDIA_AVAILABLE, {
        event: `${entity.is4k ? '4K ' : ''}Series Request Now Available`,
        subject: `${tv.name}${
          tv.first_air_date ? ` (${tv.first_air_date.slice(0, 4)})` : ''
        }`,
        message: truncate(tv.overview, {
          length: 500,
          separator: /\s/,
          omission: '…',
        }),
        notifyAdmin: false,
        notifySystem: true,
        notifyUser: entity.requestedBy,
        image: `https://image.tmdb.org/t/p/w600_and_h900_bestv2${tv.poster_path}`,
        media: latestMedia,
        extra: [
          {
            name: 'Requested Seasons',
            value: entity.seasons
              .map((season) => season.seasonNumber)
              .join(', '),
          },
        ],
        request: entity,
      });
    } catch (e) {
      logger.error('Something went wrong sending media notification(s)', {
        label: 'Notifications',
        errorMessage: e.message,
        mediaId: entity.id,
      });
    }
  }

  // Only a stale explicit serverId fails; no default with no override is a supported setup.
  private async handleUnresolvedServer(
    entity: MediaRequest,
    manager: EntityManager,
    service: 'Radarr' | 'Sonarr'
  ): Promise<boolean> {
    const tier = entity.is4k ? '4K ' : '';
    const hasExplicitServer = entity.serverId !== null && entity.serverId >= 0;

    if (!hasExplicitServer) {
      const servers = getSettings()[service === 'Radarr' ? 'radarr' : 'sonarr'];
      logger.warn(
        servers.length === 0
          ? `No ${service} server configured, skipping request processing`
          : `There is no default ${tier}${service} server configured. Did you set any of your ${tier}${service} servers as default?`,
        {
          label: 'Media Request',
          requestId: entity.id,
          mediaId: entity.media.id,
        }
      );
      return false;
    }

    const media = await manager.getRepository(Media).findOne({
      where: { id: entity.media.id },
    });
    if (!media) {
      return false;
    }

    const statusKey = entity.is4k ? 'status4k' : 'status';
    const isAvailable = media[statusKey] === MediaStatus.AVAILABLE;

    if (
      entity.type === MediaType.TV &&
      entity.seasons?.length > 0 &&
      entity.seasons.every((requested) =>
        media.seasons.some(
          (season) =>
            season.seasonNumber === requested.seasonNumber &&
            season[statusKey] === MediaStatus.AVAILABLE
        )
      )
    ) {
      // Availability does not establish Sonarr completion, but should not
      // turn an otherwise available request into a provider failure either.
      return false;
    }

    if (isAvailable) {
      if (entity.type === MediaType.TV) {
        // Jellyfin availability alone is not current Sonarr season evidence.
        return false;
      }
      logger.warn('Media already exists, marking request as COMPLETED', {
        label: 'Media Request',
        requestId: entity.id,
        mediaId: entity.media.id,
      });

      await updateRequestStatus(manager, entity, MediaRequestStatus.COMPLETED);
      return true;
    }

    logger.warn(
      `The ${tier}${service} server for this request no longer exists, marking status as FAILED`,
      {
        label: 'Media Request',
        requestId: entity.id,
        mediaId: entity.media.id,
        serverId: entity.serverId,
        is4k: entity.is4k,
      }
    );

    await this.failRequest(manager, requestIdentity(entity));
    // The failure transition updates the parent itself. Do not subsequently
    // apply the stale APPROVED event to the parent.
    return true;
  }

  public async sendToRadarr(
    entity: MediaRequest,
    manager: EntityManager
  ): Promise<boolean> {
    if (
      entity.status === MediaRequestStatus.APPROVED &&
      entity.type === MediaType.MOVIE
    ) {
      const identity = requestIdentity(entity);
      try {
        const mediaRepository = manager.getRepository(Media);
        const settings = getSettings();
        if (settings.radarr.length === 0 && !settings.radarr[0]) {
          return await this.handleUnresolvedServer(entity, manager, 'Radarr');
        }

        let radarrSettings = settings.radarr.find(
          (radarr) => radarr.isDefault && radarr.is4k === entity.is4k
        );
        let useRequestOverrides = true;

        if (
          entity.serverId !== null &&
          entity.serverId >= 0 &&
          radarrSettings?.id !== entity.serverId
        ) {
          const overrideServer = settings.radarr.find(
            (radarr) =>
              radarr.id === entity.serverId && radarr.is4k === entity.is4k
          );

          if (overrideServer) {
            radarrSettings = overrideServer;
            logger.info(
              `Request has an override server: ${radarrSettings.name}`,
              {
                label: 'Media Request',
                requestId: entity.id,
                mediaId: entity.media.id,
              }
            );
          } else {
            useRequestOverrides = false;
            logger.warn(
              `Request server ID ${entity.serverId} is not a configured ${
                entity.is4k ? '4K' : 'non-4K'
              } Radarr server, falling back to the default server`,
              {
                label: 'Media Request',
                requestId: entity.id,
                mediaId: entity.media.id,
              }
            );
          }
        }

        if (!radarrSettings) {
          return await this.handleUnresolvedServer(entity, manager, 'Radarr');
        }

        let rootFolder = radarrSettings.activeDirectory;
        let qualityProfile = radarrSettings.activeProfileId;
        let tags = radarrSettings.tags ? [...radarrSettings.tags] : [];

        if (
          useRequestOverrides &&
          entity.rootFolder &&
          entity.rootFolder !== '' &&
          entity.rootFolder !== radarrSettings.activeDirectory
        ) {
          rootFolder = entity.rootFolder;
          logger.info(`Request has an override root folder: ${rootFolder}`, {
            label: 'Media Request',
            requestId: entity.id,
            mediaId: entity.media.id,
          });
        }

        if (
          useRequestOverrides &&
          entity.profileId &&
          entity.profileId !== radarrSettings.activeProfileId
        ) {
          qualityProfile = entity.profileId;
          logger.info(
            `Request has an override quality profile ID: ${qualityProfile}`,
            {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
            }
          );
        }

        if (
          useRequestOverrides &&
          entity.tags &&
          !isEqual(entity.tags, radarrSettings.tags)
        ) {
          tags = entity.tags;
          logger.info(`Request has override tags`, {
            label: 'Media Request',
            requestId: entity.id,
            mediaId: entity.media.id,
            tagIds: tags,
          });
        }

        const media = await mediaRepository.findOne({
          where: { id: entity.media.id },
        });

        if (!media) {
          logger.error('Media data not found', {
            label: 'Media Request',
            requestId: entity.id,
            mediaId: entity.media.id,
          });
          return false;
        }

        if (
          media[entity.is4k ? 'status4k' : 'status'] === MediaStatus.AVAILABLE
        ) {
          await updateRequestStatus(
            manager,
            entity,
            MediaRequestStatus.COMPLETED
          );
          return true;
        }

        const tmdb = new TheMovieDb();
        const radarr = new RadarrAPI({
          apiKey: radarrSettings.apiKey,
          url: RadarrAPI.buildUrl(radarrSettings, '/api/v3'),
        });
        const movie = await tmdb.getMovie({ movieId: entity.media.tmdbId });
        let existingRadarrMovie: RadarrMovie | undefined;
        let radarrTags: Awaited<ReturnType<RadarrAPI['getTags']>> | undefined;
        let applyRootFolderAndTagsToExisting = false;
        const effectiveSourceRootPath = rootFolder;

        if (shouldEvaluateMovieOverflow(settings.overflow)) {
          try {
            const [discovery, existingMovie, providerTags] = await Promise.all([
              discoverStorageLocations(settings),
              radarr.getMovieByTmdbId(movie.id),
              radarr.getTags(),
            ]);
            existingRadarrMovie = existingMovie;
            radarrTags = providerTags;
            const activeQueue =
              existingMovie.id && !existingMovie.hasFile
                ? await radarr.getQueue(radarrSettings.downloadQueueSize)
                : [];
            const queueLimit =
              radarrSettings.downloadQueueSize ?? DEFAULT_DOWNLOAD_QUEUE_SIZE;
            const decision = evaluateOverflowPlacement({
              mediaType: 'movie',
              settings: settings.overflow,
              discovery,
              provider: 'radarr',
              serviceId: radarrSettings.id,
              configuredRootPath: effectiveSourceRootPath,
              regularSourceRootPath: radarrSettings.activeDirectory,
              existingMediaHasFiles: existingMovie.hasFile,
              existingMediaAcquisitionActiveOrUnknown:
                activeQueue.some((item) => item.movieId === existingMovie.id) ||
                activeQueue.length >= queueLimit,
            });
            const tagResolution = decision.selected
              ? resolveOverflowRoutingTags(
                  providerTags,
                  Array.from(new Set([...existingMovie.tags, ...tags])),
                  decision.placement!
                )
              : null;
            if (decision.selected && tagResolution?.valid) {
              rootFolder = decision.location!.path;
              tags = tagResolution.tags;
              applyRootFolderAndTagsToExisting = true;
            }
            logger.info('Evaluated Movie Overflow placement', {
              label: 'Overflow',
              requestId: entity.id,
              mediaId: entity.media.id,
              mediaType: 'movie',
              sourceRootId: findUniqueStorageRoot(
                discovery,
                'radarr',
                radarrSettings.id,
                effectiveSourceRootPath
              )?.id,
              effectiveSourceRootPath,
              featureEnabled: settings.overflow.enabled,
              evaluationAttempted: true,
              selected: decision.selected && tagResolution?.valid === true,
              reason: decision.reason,
              placement: decision.placement,
              routeKey: decision.routeKey,
              destinationRootId:
                decision.selected && tagResolution?.valid
                  ? decision.location?.id
                  : null,
              finalRootFolderPath: rootFolder,
              tagResolution: tagResolution?.valid
                ? 'resolved'
                : tagResolution?.reason,
            });
          } catch (error) {
            logger.warn(
              'Movie Overflow evaluation failed; preserving existing request placement',
              {
                label: 'Overflow',
                requestId: entity.id,
                mediaId: entity.media.id,
                mediaType: 'movie',
                effectiveSourceRootPath,
                evaluationAttempted: true,
                finalRootFolderPath: rootFolder,
                errorMessage:
                  error instanceof Error ? error.message : String(error),
              }
            );
          }
        } else {
          logger.debug('Skipped Movie Overflow placement', {
            label: 'Overflow',
            requestId: entity.id,
            mediaId: entity.media.id,
            mediaType: 'movie',
            featureEnabled: settings.overflow.enabled,
            effectiveSourceRootPath,
            evaluationAttempted: false,
            reason: settings.overflow.enabled
              ? 'no-enabled-route'
              : 'feature-disabled',
            sourceRootId: null,
            finalRootFolderPath: rootFolder,
          });
        }

        if (radarrSettings.tagRequests) {
          radarrTags ??= await radarr.getTags();
          // old tags had space around the hyphen
          let userTag = radarrTags.find((v) =>
            v.label.startsWith(entity.requestedBy.id + ' - ')
          );
          // new tags do not have spaces around the hyphen, since spaces are not allowed anymore
          if (!userTag) {
            userTag = radarrTags.find((v) =>
              v.label.startsWith(entity.requestedBy.id + '-')
            );
          }
          if (!userTag) {
            logger.info(`Requester has no active tag. Creating new`, {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
              userId: entity.requestedBy.id,
              newTag:
                entity.requestedBy.id +
                '-' +
                sanitizeDisplayName(entity.requestedBy.displayName),
            });
            userTag = await radarr.createTag({
              label:
                entity.requestedBy.id +
                '-' +
                sanitizeDisplayName(entity.requestedBy.displayName),
            });
          }
          if (userTag.id) {
            if (!tags?.find((v) => v === userTag?.id)) {
              tags?.push(userTag.id);
            }
          } else {
            logger.warn(`Requester has no tag and failed to add one`, {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
              userId: entity.requestedBy.id,
              radarrServer: radarrSettings.hostname + ':' + radarrSettings.port,
            });
          }
        }

        const radarrMovieOptions: RadarrMovieOptions = {
          profileId: qualityProfile,
          qualityProfileId: qualityProfile,
          rootFolderPath: rootFolder,
          minimumAvailability: radarrSettings.minimumAvailability,
          title: movie.title,
          tmdbId: movie.id,
          year: Number(movie.release_date.slice(0, 4)),
          monitored: true,
          tags,
          searchNow: !radarrSettings.preventSearch,
          applyRootFolderAndTagsToExisting,
        };

        wakeAcquisitionMonitorForDispatch();

        // Run entity asynchronously so we don't wait for it on the UI side
        radarr
          .addMovie(radarrMovieOptions, existingRadarrMovie)
          .then(async (radarrMovie) => {
            await linkAcceptedProviderMedia(
              getRepository(Media).manager,
              identity,
              radarrSettings.id,
              radarrMovie.id,
              radarrMovie.titleSlug
            );
          })
          .catch(async () => {
            await this.failRequest(
              getRepository(MediaRequest).manager,
              identity
            );
          })
          .finally(() => {
            radarr.clearCache({
              tmdbId: movie.id,
              externalId: entity.is4k
                ? media.externalServiceId4k
                : media.externalServiceId,
            });
          });
        logger.info('Sent request to Radarr', {
          label: 'Media Request',
          requestId: entity.id,
          mediaId: entity.media.id,
          rootFolderPath: radarrMovieOptions.rootFolderPath,
        });
      } catch {
        await this.failRequest(manager, identity);
      }
    }
    return false;
  }

  public async sendToSonarr(
    entity: MediaRequest,
    manager: EntityManager
  ): Promise<boolean> {
    if (
      entity.status === MediaRequestStatus.APPROVED &&
      entity.type === MediaType.TV
    ) {
      const identity = requestIdentity(entity);
      try {
        const mediaRepository = manager.getRepository(Media);
        const settings = getSettings();
        if (settings.sonarr.length === 0 && !settings.sonarr[0]) {
          return await this.handleUnresolvedServer(entity, manager, 'Sonarr');
        }

        let sonarrSettings = settings.sonarr.find(
          (sonarr) => sonarr.isDefault && sonarr.is4k === entity.is4k
        );
        let useRequestOverrides = true;

        if (
          entity.serverId !== null &&
          entity.serverId >= 0 &&
          sonarrSettings?.id !== entity.serverId
        ) {
          const overrideServer = settings.sonarr.find(
            (sonarr) =>
              sonarr.id === entity.serverId && sonarr.is4k === entity.is4k
          );

          if (overrideServer) {
            sonarrSettings = overrideServer;
            logger.info(
              `Request has an override server: ${sonarrSettings.name}`,
              {
                label: 'Media Request',
                requestId: entity.id,
                mediaId: entity.media.id,
              }
            );
          } else {
            useRequestOverrides = false;
            logger.warn(
              `Request server ID ${entity.serverId} is not a configured ${
                entity.is4k ? '4K' : 'non-4K'
              } Sonarr server, falling back to the default server`,
              {
                label: 'Media Request',
                requestId: entity.id,
                mediaId: entity.media.id,
              }
            );
          }
        }

        if (!sonarrSettings) {
          return await this.handleUnresolvedServer(entity, manager, 'Sonarr');
        }

        const media = await mediaRepository.findOne({
          where: { id: entity.media.id },
        });

        if (!media) {
          throw new Error('Media data not found');
        }

        if (
          media[entity.is4k ? 'status4k' : 'status'] === MediaStatus.AVAILABLE
        ) {
          logger.debug(
            'Available Series dispatch suppressed; awaiting current Sonarr evidence',
            {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
            }
          );

          return false;
        }

        const tmdb = new TheMovieDb();
        const sonarr = new SonarrAPI({
          apiKey: sonarrSettings.apiKey,
          url: SonarrAPI.buildUrl(sonarrSettings, '/api/v3'),
        });
        const series = await tmdb.getTvShow({ tvId: media.tmdbId });
        const tvdbId = series.external_ids.tvdb_id ?? media.tvdbId;

        if (!tvdbId) {
          const requestRepository = manager.getRepository(MediaRequest);
          await mediaRepository.remove(media);
          await requestRepository.remove(entity);
          throw new Error('TVDB ID not found');
        }

        const isAnime = series.keywords.results.some(
          (keyword) => keyword.id === ANIME_KEYWORD_ID
        );

        // seriesType only controls how Sonarr parses/numbers episodes
        // it is sent in the addSeries payload and must not gate anime routing
        let seriesType: SonarrSeries['seriesType'] =
          sonarrSettings.seriesType ?? 'standard';

        if (isAnime) {
          seriesType = sonarrSettings.animeSeriesType ?? 'anime';
        }

        let rootFolder =
          isAnime && sonarrSettings.activeAnimeDirectory
            ? sonarrSettings.activeAnimeDirectory
            : sonarrSettings.activeDirectory;
        let qualityProfile =
          isAnime && sonarrSettings.activeAnimeProfileId
            ? sonarrSettings.activeAnimeProfileId
            : sonarrSettings.activeProfileId;
        let languageProfile =
          isAnime && sonarrSettings.activeAnimeLanguageProfileId
            ? sonarrSettings.activeAnimeLanguageProfileId
            : sonarrSettings.activeLanguageProfileId;
        let tags = isAnime
          ? sonarrSettings.animeTags
            ? [...sonarrSettings.animeTags]
            : []
          : sonarrSettings.tags
            ? [...sonarrSettings.tags]
            : [];

        if (
          useRequestOverrides &&
          entity.rootFolder &&
          entity.rootFolder !== '' &&
          entity.rootFolder !== rootFolder
        ) {
          rootFolder = entity.rootFolder;
          logger.info(`Request has an override root folder: ${rootFolder}`, {
            label: 'Media Request',
            requestId: entity.id,
            mediaId: entity.media.id,
          });
        }

        if (
          useRequestOverrides &&
          entity.profileId &&
          entity.profileId !== qualityProfile
        ) {
          qualityProfile = entity.profileId;
          logger.info(
            `Request has an override quality profile ID: ${qualityProfile}`,
            {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
            }
          );
        }

        if (
          useRequestOverrides &&
          entity.languageProfileId &&
          entity.languageProfileId !== languageProfile
        ) {
          languageProfile = entity.languageProfileId;
          logger.info(
            `Request has an override language profile ID: ${languageProfile}`,
            {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
            }
          );
        }

        if (useRequestOverrides && entity.tags && !isEqual(entity.tags, tags)) {
          tags = entity.tags;
          logger.info(`Request has override tags`, {
            label: 'Media Request',
            requestId: entity.id,
            mediaId: entity.media.id,
            tagIds: tags,
          });
        }

        let existingSonarrSeries: SonarrSeries | undefined;
        let sonarrTags: Awaited<ReturnType<SonarrAPI['getTags']>> | undefined;
        const effectiveSourceRootPath = rootFolder;
        if (shouldEvaluateAutomaticSeriesPlacement(settings.overflow)) {
          try {
            const [discovery, existingSeries, providerTags] = await Promise.all(
              [
                discoverStorageLocations(settings),
                sonarr.getSeriesByTvdbId(tvdbId),
                sonarr.getTags(),
              ]
            );
            existingSonarrSeries = existingSeries;
            sonarrTags = providerTags;
            const decision = evaluateOverflowPlacement({
              mediaType: 'series',
              settings: settings.overflow,
              discovery,
              provider: 'sonarr',
              serviceId: sonarrSettings.id,
              configuredRootPath: effectiveSourceRootPath,
              regularSourceRootPath: sonarrSettings.activeDirectory,
              existingSeries: Boolean(existingSeries.id),
              requestedRegularSeasonNumbers: entity.seasons.map(
                (season) => season.seasonNumber
              ),
            });
            const tagResolution = decision.selected
              ? resolveOverflowRoutingTags(
                  providerTags,
                  Array.from(
                    new Set([...(existingSeries.tags ?? []), ...tags])
                  ),
                  decision.placement!
                )
              : null;
            if (decision.selected && tagResolution?.valid) {
              rootFolder = decision.location!.path;
              tags = tagResolution.tags;
            }
            logger.info('Evaluated automatic Series placement', {
              label: 'Series Placement',
              requestId: entity.id,
              mediaId: entity.media.id,
              mediaType: 'series',
              sourceRootId: findUniqueStorageRoot(
                discovery,
                'sonarr',
                sonarrSettings.id,
                effectiveSourceRootPath
              )?.id,
              effectiveSourceRootPath,
              featureEnabled: settings.overflow.automaticSeriesPlacement,
              evaluationAttempted: true,
              selected: decision.selected && tagResolution?.valid === true,
              reason: decision.reason,
              placement: decision.placement,
              routeKey: decision.routeKey,
              destinationRootId:
                decision.selected && tagResolution?.valid
                  ? decision.location?.id
                  : null,
              finalRootFolderPath: rootFolder,
              tagResolution: tagResolution?.valid
                ? 'resolved'
                : tagResolution?.reason,
            });
          } catch (error) {
            logger.warn(
              'Automatic Series placement failed; preserving existing request placement',
              {
                label: 'Series Placement',
                requestId: entity.id,
                mediaId: entity.media.id,
                mediaType: 'series',
                effectiveSourceRootPath,
                evaluationAttempted: true,
                finalRootFolderPath: rootFolder,
                errorMessage:
                  error instanceof Error ? error.message : String(error),
              }
            );
          }
        } else {
          logger.debug('Skipped automatic Series placement', {
            label: 'Series Placement',
            requestId: entity.id,
            mediaId: entity.media.id,
            mediaType: 'series',
            featureEnabled: settings.overflow.automaticSeriesPlacement,
            effectiveSourceRootPath,
            evaluationAttempted: false,
            reason: 'feature-disabled',
            sourceRootId: null,
            finalRootFolderPath: rootFolder,
          });
        }

        if (sonarrSettings.tagRequests) {
          sonarrTags ??= await sonarr.getTags();
          // old tags had space around the hyphen
          let userTag = sonarrTags.find((v) =>
            v.label.startsWith(entity.requestedBy.id + ' - ')
          );
          // new tags do not have spaces around the hyphen, since spaces are not allowed anymore
          if (!userTag) {
            userTag = sonarrTags.find((v) =>
              v.label.startsWith(entity.requestedBy.id + '-')
            );
          }
          if (!userTag) {
            logger.info(`Requester has no active tag. Creating new`, {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
              userId: entity.requestedBy.id,
              newTag:
                entity.requestedBy.id +
                '-' +
                sanitizeDisplayName(entity.requestedBy.displayName),
            });
            userTag = await sonarr.createTag({
              label:
                entity.requestedBy.id +
                '-' +
                sanitizeDisplayName(entity.requestedBy.displayName),
            });
          }
          if (userTag.id) {
            if (!tags?.find((v) => v === userTag?.id)) {
              tags?.push(userTag.id);
            }
          } else {
            logger.warn(`Requester has no tag and failed to add one`, {
              label: 'Media Request',
              requestId: entity.id,
              mediaId: entity.media.id,
              userId: entity.requestedBy.id,
              sonarrServer: sonarrSettings.hostname + ':' + sonarrSettings.port,
            });
          }
        }

        const sonarrSeriesOptions: AddSeriesOptions = {
          profileId: qualityProfile,
          languageProfileId: languageProfile,
          rootFolderPath: rootFolder,
          title: series.name,
          tvdbid: tvdbId,
          seasons: entity.seasons.map((season) => season.seasonNumber),
          seasonFolder: sonarrSettings.enableSeasonFolders,
          seriesType,
          tags,
          monitored: true,
          monitorNewItems: sonarrSettings.monitorNewItems,
          searchNow: !sonarrSettings.preventSearch,
        };

        wakeAcquisitionMonitorForDispatch();

        // Run entity asynchronously so we don't wait for it on the UI side
        sonarr
          .addSeries(sonarrSeriesOptions, existingSonarrSeries)
          .then(async (sonarrSeries) => {
            await linkAcceptedProviderMedia(
              getRepository(Media).manager,
              identity,
              sonarrSettings.id,
              sonarrSeries.id,
              sonarrSeries.titleSlug
            );
          })
          .catch(async () => {
            await this.failRequest(
              getRepository(MediaRequest).manager,
              identity
            );
          })
          .finally(() => {
            sonarr.clearCache({
              tvdbId,
              externalId: entity.is4k
                ? media.externalServiceId4k
                : media.externalServiceId,
              title: series.name,
            });
          });
        logger.info('Sent request to Sonarr', {
          label: 'Media Request',
          requestId: entity.id,
          mediaId: entity.media.id,
          rootFolderPath: sonarrSeriesOptions.rootFolderPath,
        });
      } catch {
        await this.failRequest(manager, identity);
      }
    }
    return false;
  }

  public async updateParentStatus(
    manager: EntityManager,
    entity: MediaRequest,
    previousStatus?: MediaRequestStatus
  ): Promise<void> {
    const mediaRepository = manager.getRepository(Media);
    const media = await mediaRepository.findOne({
      where: { id: entity.media.id },
    });
    if (!media) {
      logger.error('Media data not found', {
        label: 'Media Request',
        requestId: entity.id,
        mediaId: entity.media.id,
      });
      return;
    }

    const statusKey = entity.is4k ? 'status4k' : 'status';
    const seasonRequestRepository = manager.getRepository(SeasonRequest);
    const requestRepository = manager.getRepository(MediaRequest);

    if (
      entity.status === MediaRequestStatus.APPROVED &&
      // Do not update the status if the item is already partially available or available
      media[statusKey] !== MediaStatus.AVAILABLE &&
      media[statusKey] !== MediaStatus.PARTIALLY_AVAILABLE &&
      media[statusKey] !== MediaStatus.PROCESSING
    ) {
      media[statusKey] = MediaStatus.PROCESSING;
      await mediaRepository.save(media);
    }

    if (
      media.mediaType === MediaType.MOVIE &&
      entity.status === MediaRequestStatus.DECLINED &&
      media[statusKey] !== MediaStatus.DELETED
    ) {
      media[statusKey] = MediaStatus.UNKNOWN;
      await mediaRepository.save(media);
    }

    /**
     * If the media type is TV, and we are declining a request,
     * we must check if its the only pending request and that
     * there the current media status is just pending (meaning no
     * other requests have yet to be approved)
     */
    if (
      media.mediaType === MediaType.TV &&
      entity.status === MediaRequestStatus.DECLINED &&
      media[statusKey] === MediaStatus.PENDING
    ) {
      const pendingCount = await requestRepository.count({
        where: {
          media: { id: media.id },
          status: MediaRequestStatus.PENDING,
          is4k: entity.is4k,
          id: Not(entity.id),
        },
      });

      if (pendingCount === 0) {
        // Re-fetch media without requests to avoid cascade issues
        const freshMedia = await mediaRepository.findOne({
          where: { id: media.id },
        });
        if (freshMedia) {
          freshMedia[statusKey] = MediaStatus.UNKNOWN;
          await mediaRepository.save(freshMedia);
        }
      }
    }

    // Reset season statuses when a TV request is declined
    if (
      media.mediaType === MediaType.TV &&
      entity.status === MediaRequestStatus.DECLINED
    ) {
      const seasonRepository = manager.getRepository(Season);
      const actualSeasons = await seasonRepository.find({
        where: { media: { id: media.id } },
      });

      for (const seasonRequest of entity.seasons) {
        seasonRequest.status = MediaRequestStatus.DECLINED;
        await seasonRequestRepository.save(seasonRequest);

        const season = actualSeasons.find(
          (s) => s.seasonNumber === seasonRequest.seasonNumber
        );

        if (season && season[statusKey] === MediaStatus.PENDING) {
          const otherActiveRequests = await requestRepository
            .createQueryBuilder('request')
            .leftJoinAndSelect('request.seasons', 'season')
            .where('request.mediaId = :mediaId', { mediaId: media.id })
            .andWhere('request.id != :requestId', { requestId: entity.id })
            .andWhere('request.is4k = :is4k', { is4k: entity.is4k })
            .andWhere('request.status NOT IN (:...statuses)', {
              statuses: [
                MediaRequestStatus.DECLINED,
                MediaRequestStatus.COMPLETED,
              ],
            })
            .andWhere('season.seasonNumber = :seasonNumber', {
              seasonNumber: season.seasonNumber,
            })
            .getCount();

          if (otherActiveRequests === 0) {
            season[statusKey] = MediaStatus.UNKNOWN;
            await seasonRepository.save(season);
          }
        }
      }
    }

    // Approve child seasons if parent is approved
    if (
      media.mediaType === MediaType.TV &&
      entity.status === MediaRequestStatus.APPROVED
    ) {
      await seasonRequestRepository
        .createQueryBuilder()
        .update(SeasonRequest)
        .set({ status: MediaRequestStatus.APPROVED })
        .where('requestId = :requestId', { requestId: entity.id })
        .andWhere('status IN (:...eligible)', {
          eligible:
            previousStatus === MediaRequestStatus.FAILED
              ? [MediaRequestStatus.PENDING, MediaRequestStatus.FAILED]
              : [MediaRequestStatus.PENDING],
        })
        .andWhere(
          'EXISTS (SELECT 1 FROM "media_request" "parent" WHERE "parent"."id" = :requestId AND "parent"."status" = :approved)',
          { approved: MediaRequestStatus.APPROVED }
        )
        .callListeners(false)
        .execute();
    }
  }

  public async handleRemoveParentUpdate(
    manager: EntityManager,
    entity: MediaRequest
  ): Promise<void> {
    const fullMedia = await manager.findOneOrFail(Media, {
      where: { id: entity.media.id },
      relations: { requests: { seasons: true }, seasons: true },
    });

    const hasActive = fullMedia.requests.some(
      (request) =>
        !request.is4k &&
        request.status !== MediaRequestStatus.COMPLETED &&
        request.status !== MediaRequestStatus.DECLINED
    );
    const hasActive4k = fullMedia.requests.some(
      (request) =>
        request.is4k &&
        request.status !== MediaRequestStatus.COMPLETED &&
        request.status !== MediaRequestStatus.DECLINED
    );

    const needsStatusUpdate =
      !hasActive &&
      fullMedia.status !== MediaStatus.AVAILABLE &&
      fullMedia.status !== MediaStatus.PARTIALLY_AVAILABLE;

    const needs4kStatusUpdate =
      !hasActive4k &&
      fullMedia.status4k !== MediaStatus.AVAILABLE &&
      fullMedia.status4k !== MediaStatus.PARTIALLY_AVAILABLE;

    if (needsStatusUpdate || needs4kStatusUpdate) {
      // Re-fetch WITHOUT requests to avoid cascade issues on save
      const cleanMedia = await manager.findOneOrFail(Media, {
        where: { id: entity.media.id },
      });

      if (needsStatusUpdate) {
        const hadCompleted = fullMedia.requests.some(
          (r) => !r.is4k && r.status === MediaRequestStatus.COMPLETED
        );
        cleanMedia.status = hadCompleted
          ? MediaStatus.DELETED
          : MediaStatus.UNKNOWN;
      }

      if (needs4kStatusUpdate) {
        const hadCompleted4k = fullMedia.requests.some(
          (r) => r.is4k && r.status === MediaRequestStatus.COMPLETED
        );
        cleanMedia.status4k = hadCompleted4k
          ? MediaStatus.DELETED
          : MediaStatus.UNKNOWN;
      }

      await manager.save(cleanMedia);
    }

    // Reset stale seasons or re-requests fail ("No seasons available to request")
    if (fullMedia.mediaType === MediaType.TV) {
      const statusKey = entity.is4k ? 'status4k' : 'status';
      const removedSeasonNumbers = new Set(
        entity.seasons.map((s) => s.seasonNumber)
      );
      const activeSeasonNumbers = new Set(
        fullMedia.requests
          .filter(
            (request) =>
              request.is4k === entity.is4k &&
              request.status !== MediaRequestStatus.COMPLETED &&
              request.status !== MediaRequestStatus.DECLINED
          )
          .flatMap((request) => request.seasons.map((s) => s.seasonNumber))
      );

      const changedSeasons: Season[] = [];
      for (const season of fullMedia.seasons) {
        if (
          (season[statusKey] === MediaStatus.PENDING ||
            season[statusKey] === MediaStatus.PROCESSING) &&
          removedSeasonNumbers.has(season.seasonNumber) &&
          !activeSeasonNumbers.has(season.seasonNumber)
        ) {
          season[statusKey] = MediaStatus.UNKNOWN;
          changedSeasons.push(season);
        }
      }
      if (changedSeasons.length) {
        await manager.save(changedSeasons);
      }
    }
  }

  public async handleRequestUpdate(
    entity: MediaRequest,
    manager: EntityManager,
    previousStatus?: MediaRequestStatus
  ): Promise<void> {
    try {
      if (
        (await this.sendToRadarr(entity, manager)) ||
        (await this.sendToSonarr(entity, manager))
      ) {
        return;
      }
    } catch (e) {
      logger.error('Error while sending to *arr in afterUpdate subscriber', {
        label: 'Media Request',
        requestId: entity.id,
        errorMessage: e instanceof Error ? e.message : String(e),
      });
    }

    try {
      await withNestedTransaction(manager, async (manager) => {
        await this.updateParentStatus(manager, entity, previousStatus);
      });

      if (entity.status === MediaRequestStatus.COMPLETED) {
        if (entity.media.mediaType === MediaType.MOVIE) {
          await this.notifyAvailableMovie(entity, manager);
        }
        if (entity.media.mediaType === MediaType.TV) {
          await this.notifyAvailableSeries(entity, manager);
        }
      }
    } catch (e) {
      logger.error(
        'Error while updating parent status in afterUpdate subscriber',
        {
          label: 'Media Request',
          requestId: entity.id,
          errorMessage: e instanceof Error ? e.message : String(e),
        }
      );
    }
  }

  public async afterUpdate(event: UpdateEvent<MediaRequest>): Promise<void> {
    if (!event.entity) return;
    await this.handleRequestUpdate(
      event.entity as MediaRequest,
      event.manager,
      event.databaseEntity?.status
    );
  }

  public async afterInsert(event: InsertEvent<MediaRequest>): Promise<void> {
    if (!event.entity) {
      return;
    }

    try {
      if (
        (await this.sendToRadarr(
          event.entity as MediaRequest,
          event.manager
        )) ||
        (await this.sendToSonarr(event.entity as MediaRequest, event.manager))
      ) {
        return;
      }
    } catch (e) {
      logger.error('Error while sending to *arr in afterInsert subscriber', {
        label: 'Media Request',
        requestId: (event.entity as MediaRequest).id,
        errorMessage: e instanceof Error ? e.message : String(e),
      });
    }

    try {
      await withNestedTransaction(event.manager, async (manager) => {
        await this.updateParentStatus(manager, event.entity as MediaRequest);
      });
    } catch (e) {
      logger.error(
        'Error while updating parent status in afterInsert subscriber',
        {
          label: 'Media Request',
          requestId: (event.entity as MediaRequest).id,
          errorMessage: e instanceof Error ? e.message : String(e),
        }
      );
    }
  }

  public async afterRemove(event: RemoveEvent<MediaRequest>): Promise<void> {
    if (!event.entity) {
      return;
    }

    await this.handleRemoveParentUpdate(
      event.manager as EntityManager,
      event.entity as MediaRequest
    );
  }

  public listenTo(): typeof MediaRequest {
    return MediaRequest;
  }
}
