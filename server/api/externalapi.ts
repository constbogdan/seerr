import type { CacheStore } from '@server/lib/cache';
import logger from '@server/logger';
import { proxyRequestInterceptor } from '@server/utils/customProxyAgent';
import { userAgentRequestInterceptor } from '@server/utils/userAgent';
import type { AxiosInstance, AxiosRequestConfig } from 'axios';
import axios from 'axios';
import rateLimit from 'axios-rate-limit';

// 5 minute default TTL (in seconds)
const DEFAULT_TTL = 300;

// 10 seconds default rolling buffer (in ms)
const DEFAULT_ROLLING_BUFFER = 10000;

export interface ExternalAPIOptions {
  signal?: AbortSignal;
  nodeCache?: CacheStore;
  headers?: Record<string, unknown>;
  timeout?: number;
  rateLimit?: {
    maxRPS: number;
    maxRequests: number;
  };
  inFlight?: Map<string, Promise<unknown>>;
  requestCoordinator?: {
    schedule<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  };
}

type SharedRequest = {
  consumers: number;
  started: boolean;
  cancelQueued: AbortController;
  observedAt?: number;
};

const sharedRequests = new WeakMap<Promise<unknown>, SharedRequest>();

class ExternalAPI {
  protected axios: AxiosInstance;
  private baseUrl: string;
  private cache?: CacheStore;
  private inFlight?: Map<string, Promise<unknown>>;
  private requestCoordinator?: ExternalAPIOptions['requestCoordinator'];

  constructor(
    baseUrl: string,
    params: Record<string, unknown>,
    options: ExternalAPIOptions = {}
  ) {
    this.axios = axios.create({
      baseURL: baseUrl,
      params,
      timeout: options.timeout,
      ...(options.signal && { signal: options.signal }),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...options.headers,
      },
    });
    this.axios.interceptors.request.use(proxyRequestInterceptor);
    this.axios.interceptors.request.use(userAgentRequestInterceptor);

    if (options.rateLimit) {
      this.axios = rateLimit(this.axios, {
        maxRequests: options.rateLimit.maxRequests,
        maxRPS: options.rateLimit.maxRPS,
      });
    }

    this.baseUrl = baseUrl;
    this.cache = options.nodeCache;
    this.inFlight = options.inFlight;
    this.requestCoordinator = options.requestCoordinator;
  }

  // transform runs before the cache write.
  protected async get<T>(
    endpoint: string,
    config?: AxiosRequestConfig,
    ttl?: number,
    options?: {
      cache?: CacheStore;
      transform?: (data: T) => T;
      signal?: AbortSignal;
      onObservation?: (observedAt: number | undefined) => void;
    }
  ): Promise<T> {
    if (options?.signal?.aborted) throw new Error('Catalog request cancelled');
    const cache = options?.cache ?? this.cache;
    const cacheKey = this.serializeCacheKey(endpoint, {
      ...config?.params,
      headers: config?.headers,
    });
    const cachedItem = cache?.get<T>(cacheKey);
    if (cachedItem) {
      try {
        options?.onObservation?.(cache?.getObservedAt?.(cacheKey));
      } catch {
        // Observation bookkeeping must not break existing provider calls.
      }
      return cachedItem;
    }

    const existing = this.inFlight?.get(cacheKey) as Promise<T> | undefined;
    if (existing)
      return this.consume(
        existing,
        cacheKey,
        options?.signal,
        options?.onObservation
      );

    const shared: SharedRequest = {
      consumers: 0,
      started: false,
      cancelQueued: new AbortController(),
    };
    const request = async () => {
      shared.started = true;
      const response = await this.axios.get<T>(endpoint, config);
      shared.observedAt = Date.now();
      const data = options?.transform
        ? options.transform(response.data)
        : response.data;

      if (cache && ttl !== 0) {
        cache.set(cacheKey, data, ttl ?? DEFAULT_TTL, shared.observedAt);
      }

      return data;
    };
    const pending = this.requestCoordinator
      ? this.requestCoordinator.schedule(request, shared.cancelQueued.signal)
      : request();
    sharedRequests.set(pending, shared);
    this.inFlight?.set(cacheKey, pending);
    const cleanup = () => {
      if (this.inFlight?.get(cacheKey) === pending) {
        this.inFlight.delete(cacheKey);
      }
    };
    void pending.then(cleanup, cleanup);
    return this.consume(
      pending,
      cacheKey,
      options?.signal,
      options?.onObservation
    );
  }

  private consume<T>(
    pending: Promise<T>,
    cacheKey: string,
    signal?: AbortSignal,
    onObservation?: (observedAt: number | undefined) => void
  ): Promise<T> {
    const shared = sharedRequests.get(pending);
    if (shared) shared.consumers++;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (success: boolean, value: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', cancel);
        if (shared && --shared.consumers === 0 && !shared.started) {
          if (this.inFlight?.get(cacheKey) === pending)
            this.inFlight.delete(cacheKey);
          shared.cancelQueued.abort();
        }
        if (success) {
          try {
            onObservation?.(shared?.observedAt);
          } catch {
            // Observation bookkeeping must not break existing provider calls.
          }
          resolve(value as T);
        } else reject(value);
      };
      const cancel = () =>
        finish(false, new Error('Catalog request cancelled'));
      signal?.addEventListener('abort', cancel, { once: true });
      void pending.then(
        (value) => finish(true, value),
        (error) => finish(false, error)
      );
      if (signal?.aborted) cancel();
    });
  }

  protected async post<T>(
    endpoint: string,
    data?: Record<string, unknown>,
    config?: AxiosRequestConfig,
    ttl?: number
  ): Promise<T> {
    const cacheKey = this.serializeCacheKey(endpoint, {
      config: config?.params,
      ...(data ? { data } : {}),
    });

    const cachedItem = this.cache?.get<T>(cacheKey);
    if (cachedItem) {
      return cachedItem;
    }

    const response = await this.axios.post<T>(endpoint, data, config);

    if (this.cache && ttl !== 0) {
      this.cache.set(cacheKey, response.data, ttl ?? DEFAULT_TTL);
    }

    return response.data;
  }

  protected async getRolling<T>(
    endpoint: string,
    config?: AxiosRequestConfig,
    ttl?: number
  ): Promise<T> {
    const cacheKey = this.serializeCacheKey(endpoint, {
      ...config?.params,
      headers: config?.headers,
    });
    const cachedItem = this.cache?.get<T>(cacheKey);

    if (cachedItem) {
      const keyTtl = this.cache?.getTtl(cacheKey) ?? 0;

      // If the item has passed our rolling check, fetch again in background
      if (
        keyTtl - (ttl ?? DEFAULT_TTL) * 1000 <
        Date.now() - DEFAULT_ROLLING_BUFFER
      ) {
        this.axios
          .get<T>(endpoint, config)
          .then((response) => {
            this.cache?.set(cacheKey, response.data, ttl ?? DEFAULT_TTL);
          })
          .catch((e) => {
            logger.warn('Failed to refresh cached response in background', {
              label: 'External API',
              baseUrl: e.config?.baseURL,
              endpoint,
              errorMessage: e.message,
            });
          });
      }
      return cachedItem;
    }

    const response = await this.axios.get<T>(endpoint, config);

    if (this.cache && ttl !== 0) {
      this.cache.set(cacheKey, response.data, ttl ?? DEFAULT_TTL);
    }

    return response.data;
  }

  protected removeCache(endpoint: string, options?: Record<string, unknown>) {
    const cacheKey = this.serializeCacheKey(endpoint, {
      ...options,
    });
    this.cache?.del(cacheKey);
  }

  private serializeCacheKey(
    endpoint: string,
    options?: Record<string, unknown>
  ) {
    if (!options) {
      return `${this.baseUrl}${endpoint}`;
    }

    return `${this.baseUrl}${endpoint}${JSON.stringify(options)}`;
  }
}

export default ExternalAPI;
