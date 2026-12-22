import type { MovieResult, TvResult } from '@server/models/Search';

export const FRESH_API_PATH = '/api/v1/fresh';

export type FreshMediaResult = (MovieResult | TvResult) & {
  freshFirstSeenAt: string;
};

export interface FreshStatus {
  status:
    | 'preparing'
    | 'refreshing'
    | 'ready'
    | 'stale'
    | 'unavailable'
    | 'disabled';
  refreshing: boolean;
  backfillComplete: boolean;
  pendingWork: number;
  lastRefresh?: string;
  itemCount: number;
  error?: string;
}

/** Public feed projection. pendingWork is reserved for older clients only. */
export type FreshBrowsingStatus = Pick<
  FreshStatus,
  'status' | 'refreshing' | 'backfillComplete' | 'itemCount'
> & { pendingWork: 0 };

export interface FreshResponse {
  page: number;
  totalPages: number;
  totalResults: number;
  results: FreshMediaResult[];
  status: FreshBrowsingStatus;
}
