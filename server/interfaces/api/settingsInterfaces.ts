import type { BuildChannel } from '@server/utils/appVersion';
import type { DnsEntries, DnsStats } from 'dns-caching';
import type { PaginatedResponse } from './common';

export type LogMessage = {
  timestamp: string;
  level: string;
  label?: string;
  message: string;
  data?: Record<string, unknown>;
};

export interface LogsResultsResponse extends PaginatedResponse {
  results: LogMessage[];
}

export interface SettingsAboutResponse {
  version: string;
  buildChannel: BuildChannel;
  commitTag: string;
  totalRequests: number;
  totalMediaItems: number;
  tz?: string;
  appDataPath: string;
}

export interface PublicSettingsResponse {
  nativeSubtitleIssueIdempotency?: boolean;
  nativeSubtitleIssueStatus?: boolean;
  jellyfinHost?: string;
  jellyfinExternalHost?: string;
  jellyfinServerName?: string;
  jellyfinForgotPasswordUrl?: string;
  initialized: boolean;
  applicationTitle: string;
  applicationUrl: string;
  hideAvailable: boolean;
  hideBlocklisted: boolean;
  hideRequested: boolean;
  localLogin: boolean;
  mediaServerLogin: boolean;
  movie4kEnabled: boolean;
  series4kEnabled: boolean;
  discoverRegion: string;
  streamingRegion: string;
  originalLanguage: string;
  mediaServerType: number;
  partialRequestsEnabled: boolean;
  enableSpecialEpisodes: boolean;
  cacheImages: boolean;
  vapidPublic: string;
  enablePushRegistration: boolean;
  locale: string;
  emailEnabled: boolean;
  newPlexLogin: boolean;
  youtubeUrl: string;
  versionCheck: boolean;
  plexClientIdentifier: string;
  freshEnabled: boolean;
}

export interface CacheItem {
  id: string;
  name: string;
  stats: {
    hits: number;
    misses: number;
    keys: number;
    ksize: number;
    vsize: number;
  };
}

export interface CacheResponse {
  apiCaches: CacheItem[];
  imageCache: Record<'tmdb' | 'avatar', { size: number; imageCount: number }>;
  dnsCache: {
    stats: DnsStats | undefined;
    entries: DnsEntries | undefined;
  };
}

export type SynchronizationMode = 'normal' | 'contained' | 'commissioning';

export interface SynchronizationContainmentStatus {
  mode: SynchronizationMode;
  startupCatchUpsAllowed: boolean;
  scheduledExecutionAllowed: boolean;
  manualSynchronizationAllowed: boolean;
  manualExecutionPolicy: 'all' | 'blocked' | 'commissioning-sequence';
  restartRequired: true;
  commissioning: {
    activeJobId: string | null;
    nextRequiredJobId: string | null;
    completedJobIds: string[];
    lastFailedJobId: string | null;
    freshSyncEnabled: boolean;
  } | null;
}

export interface StatusResponse {
  version: string;
  buildChannel: BuildChannel;
  commitTag: string;
  updateAvailable?: boolean;
  commitsBehind?: number;
  restartRequired: boolean;
}
