import TheMovieDb, { tmdbRequestCoordinator } from '@server/api/themoviedb';
import cacheManager from '@server/lib/cache';
import { isFreshPermanentlyUnavailable } from '@server/lib/fresh/presentation';
import {
  catalogQueryFacts,
  enrichCatalogPage,
  mapCatalogMetadata,
  resolveCatalogLogo,
} from '@server/lib/mediaEnrichment';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

const movie = { mediaType: 'movie' as const, tmdbId: 8273101 };
const show = { mediaType: 'tv' as const, tmdbId: movie.tmdbId };
const raw = (id = movie.tmdbId) => ({
  id,
  title: 'Title',
  original_title: 'Original',
  overview: 'Summary',
  release_date: '2024-02-29',
  original_language: 'en',
  genre_ids: [16, 99],
  vote_average: 0,
  vote_count: 0,
  popularity: 12,
  poster_path: '/poster.jpg',
  backdrop_path: '/backdrop.jpg',
});

describe('shared catalog enrichment', () => {
  it('maps one observation into presentation and query facts without treating zero as missing', () => {
    const mapped = mapCatalogMetadata(movie, 'en', raw());
    assert.ok(mapped);
    assert.deepEqual(catalogQueryFacts(mapped), {
      genreIds: [16, 99],
      originalLanguage: 'en',
      voteAverage: 0,
      voteCount: 0,
      isAnimation: true,
      isDocumentary: true,
    });
    assert.equal(mapped.date, '2024-02-29');
    assert.equal(mapped.posterPath, '/poster.jpg');
    const tv = mapCatalogMetadata(show, 'fr', {
      ...raw(),
      media_type: 'tv',
      name: 'Série',
      original_name: 'Series',
      first_air_date: '2020-01-03',
      genres: [{ id: 18 }],
      genre_ids: undefined,
    });
    assert.equal(tv?.title, 'Série');
    assert.equal(tv?.date, '2020-01-03');
    assert.deepEqual(tv?.genreIds, [18]);
  });

  it('rejects invalid and mismatched identities and preserves unknown distinct from empty genres', () => {
    assert.equal(
      mapCatalogMetadata({ ...movie, tmdbId: 0 }, 'en', raw()),
      null
    );
    assert.equal(mapCatalogMetadata(movie, 'en', { ...raw(), id: 12 }), null);
    assert.equal(
      mapCatalogMetadata(show, 'en', { ...raw(), media_type: 'movie' }),
      null
    );
    const partial = mapCatalogMetadata(movie, 'en', {
      id: movie.tmdbId,
      genre_ids: [0],
      vote_average: NaN,
      vote_count: -1,
      poster_path: '//elsewhere/image',
      backdrop_path: '/../../x',
      release_date: '2023-02-29',
    });
    assert.ok(partial);
    assert.equal(partial.genreIds, null);
    assert.equal(partial.voteAverage, null);
    assert.equal(partial.voteCount, null);
    assert.equal(partial.posterPath, null);
    assert.equal(partial.backdropPath, null);
    assert.equal(partial.date, null);
    assert.deepEqual(
      mapCatalogMetadata(movie, 'en', { id: movie.tmdbId, genre_ids: [] })
        ?.genreIds,
      []
    );
  });

  it('uses complete list metadata without transport and retains authoritative source fields', async () => {
    const metadata = mapCatalogMetadata(movie, 'en', raw())!;
    let calls = 0;
    const provider = {
      getMediaSummary: async () => {
        calls++;
        return raw();
      },
    };
    const complete = await enrichCatalogPage(
      Array.from({ length: 20 }, (_, i) => {
        const identity = { mediaType: 'movie' as const, tmdbId: i + 1 };
        return {
          identity,
          metadata: mapCatalogMetadata(identity, 'en', raw(i + 1)),
        };
      }),
      provider,
      {
        locale: 'en',
        required: ['title', 'genreIds', 'voteAverage'],
        timeoutMs: 1000,
      }
    );
    assert.equal(calls, 0);
    assert.equal(complete.length, 20);
    const partial = { ...metadata, title: 'Saved title', overview: null };
    const result = await enrichCatalogPage(
      [{ identity: movie, metadata: partial }],
      provider,
      { locale: 'en', required: ['overview'], timeoutMs: 1000 }
    );
    assert.equal(calls, 1);
    assert.equal(result[0]?.title, 'Saved title');
    assert.equal(result[0]?.overview, 'Summary');
  });

  it('deduplicates typed work without deduplicating rows, and bounds concurrency', async () => {
    const rows = [
      movie,
      show,
      movie,
      ...Array.from({ length: 18 }, (_, i) => ({
        mediaType: 'movie' as const,
        tmdbId: i + 1,
      })),
    ];
    let calls = 0,
      active = 0,
      peak = 0;
    const result = await enrichCatalogPage(
      rows.map((identity) => ({ identity })),
      {
        getMediaSummary: async (_type, id) => {
          calls++;
          active++;
          peak = Math.max(peak, active);
          await new Promise<void>((resolve) => setImmediate(resolve));
          active--;
          return raw(id);
        },
      },
      {
        locale: 'en',
        required: ['posterPath'],
        timeoutMs: 1000,
        concurrency: 3,
      }
    );
    assert.equal(calls, 20);
    assert.equal(peak, 3);
    assert.equal(result.length, rows.length);
    assert.equal(result[0]?.identity.mediaType, 'movie');
    assert.equal(result[1]?.identity.mediaType, 'tv');
    assert.equal(result[2]?.identity.tmdbId, movie.tmdbId);
  });

  it('does not use localized fields from a different locale and leaves provider failures unknown', async () => {
    const metadata = mapCatalogMetadata(movie, 'en', raw())!;
    const rows = [{ identity: movie, metadata }, { identity: show }];
    const output = await enrichCatalogPage(
      rows,
      {
        getMediaSummary: async () => {
          throw Error('offline');
        },
      },
      { locale: 'fr', required: ['title'], timeoutMs: 1000 }
    );
    assert.equal(output[0]?.title, null);
    assert.deepEqual(output[0]?.genreIds, [16, 99]);
    assert.equal(output[1], null);
  });

  it('shares in-flight transport but isolates consumer cancellation and retries failures', async () => {
    const id = 8273102;
    const first = new TheMovieDb();
    const second = new TheMovieDb();
    const transport = first as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    let finish!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      finish = resolve;
    });
    const http = mock.method(transport.axios, 'get', async () => deferred);
    const controller = new AbortController();
    const cancelled = first.getMediaSummary(
      'movie',
      id,
      controller.signal,
      'fr'
    );
    const survivor = second.getMediaSummary('movie', id, undefined, 'fr');
    controller.abort();
    await assert.rejects(cancelled, /cancelled/);
    finish({ data: raw(id) });
    assert.equal((await survivor).id, id);
    assert.equal(http.mock.callCount(), 1);
    await second.getMediaSummary('movie', id, undefined, 'fr');
    assert.equal(http.mock.callCount(), 1);
    http.mock.restore();

    const retry = new TheMovieDb();
    const retryTransport = retry as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    let attempts = 0;
    const retryMock = mock.method(retryTransport.axios, 'get', async () => {
      if (++attempts === 1) throw Error('temporary');
      return { data: raw(id + 1) };
    });
    await assert.rejects(
      retry.getMediaSummary('movie', id + 1, undefined, 'en')
    );
    assert.equal(
      (await retry.getMediaSummary('movie', id + 1, undefined, 'en')).id,
      id + 1
    );
    assert.equal(attempts, 2);
    retryMock.mock.restore();
  });

  it('rejects a mismatched identity when joining a scan request', async () => {
    const id = 9820200;
    const scanner = new TheMovieDb();
    const summary = new TheMovieDb();
    const transport = scanner as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    let finish!: (value: unknown) => void;
    const deferred = new Promise((resolve) => (finish = resolve));
    const http = mock.method(transport.axios, 'get', async () => deferred);
    try {
      const scan = scanner.getMovieForScan({ movieId: id, language: 'en' });
      const result = summary.getMediaSummary('movie', id, undefined, 'en');
      finish({ data: raw(id + 1) });
      await scan;
      await assert.rejects(result, /Invalid catalog response identity/);
      assert.equal(http.mock.callCount(), 1);
    } finally {
      http.mock.restore();
    }
  });

  it('stops launching a timed-out page and ignores late results', async () => {
    let finish!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      finish = resolve;
    });
    let calls = 0;
    const rows = Array.from({ length: 20 }, (_, i) => ({
      identity: { mediaType: 'movie' as const, tmdbId: i + 1 },
    }));
    const output = await enrichCatalogPage(
      rows,
      {
        getMediaSummary: async () => {
          calls++;
          return deferred;
        },
      },
      { locale: 'en', required: ['posterPath'], timeoutMs: 10, concurrency: 3 }
    );
    assert.equal(calls, 3);
    assert.ok(output.every((entry) => entry === null));
    finish(raw(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(output.every((entry) => entry === null));
    assert.equal(calls, 3);
  });

  it('removes abandoned queued pages so a new active request can progress', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const blockers = Array.from({ length: 4 }, () =>
      tmdbRequestCoordinator.schedule(async () => gate)
    );
    const client = new TheMovieDb();
    const transport = client as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    const ids: number[] = [];
    const http = mock.method(transport.axios, 'get', async (url: string) => {
      const id = Number(url.split('/').at(-1));
      ids.push(id);
      return { data: raw(id) };
    });
    try {
      for (let page = 0; page < 4; page++) {
        const controller = new AbortController();
        const pending = enrichCatalogPage(
          Array.from({ length: 3 }, (_, i) => ({
            identity: {
              mediaType: 'movie' as const,
              tmdbId: 9820000 + page * 3 + i,
            },
          })),
          client,
          {
            locale: 'en',
            required: ['title'],
            timeoutMs: 10000,
            signal: controller.signal,
          }
        );
        controller.abort();
        await pending;
      }
      const activeId = 9820099;
      const active = client.getMediaSummary('movie', activeId, undefined, 'en');
      assert.equal(tmdbRequestCoordinator.stats().active, 4);
      assert.equal(tmdbRequestCoordinator.stats().pending, 1);
      assert.equal(http.mock.callCount(), 0);
      release();
      await Promise.all(blockers);
      assert.equal((await active).id, activeId);
      assert.equal(ids.length, 1);
      assert.equal(ids.at(-1), activeId);
    } finally {
      release();
      await Promise.allSettled(blockers);
      http.mock.restore();
    }
  });

  it('retains queued work for an independent scan consumer after the page cancels', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const blockers = Array.from({ length: 4 }, () =>
      tmdbRequestCoordinator.schedule(async () => gate)
    );
    const id = 9820100;
    const client = new TheMovieDb();
    const transport = client as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    const http = mock.method(transport.axios, 'get', async () => ({
      data: raw(id),
    }));
    const controller = new AbortController();
    try {
      const page = client.getMediaSummary('movie', id, controller.signal, 'en');
      const scan = client.getMovieForScan({ movieId: id, language: 'en' });
      controller.abort();
      await assert.rejects(page, /cancelled/);
      assert.equal(tmdbRequestCoordinator.stats().pending, 1);
      release();
      await Promise.all(blockers);
      assert.equal((await scan).id, id);
      assert.equal(http.mock.callCount(), 1);
    } finally {
      release();
      await Promise.allSettled(blockers);
      http.mock.restore();
    }
  });

  it('shares an active request after all earlier consumers cancel', async () => {
    const id = 9820101;
    const client = new TheMovieDb();
    const transport = client as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    let finish!: (value: unknown) => void;
    const gate = new Promise((resolve) => (finish = resolve));
    const http = mock.method(transport.axios, 'get', async () => gate);
    const controller = new AbortController();
    try {
      const old = client.getMediaSummary('movie', id, controller.signal, 'en');
      controller.abort();
      await assert.rejects(old, /cancelled/);
      const next = client.getMediaSummary('movie', id, undefined, 'en');
      finish({ data: raw(id) });
      assert.equal((await next).id, id);
      assert.equal(http.mock.callCount(), 1);
    } finally {
      finish({ data: raw(id) });
      http.mock.restore();
    }
  });

  it('bounds the configured queue and accepts fresh work after cancelled entries are removed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const blockers = Array.from({ length: 4 }, () =>
      tmdbRequestCoordinator.schedule(async () => gate)
    );
    const controllers = Array.from(
      { length: 200 },
      () => new AbortController()
    );
    const queued = controllers.map((controller) =>
      tmdbRequestCoordinator.schedule(async () => 1, controller.signal)
    );
    const settled = Promise.allSettled(queued);
    try {
      assert.equal(tmdbRequestCoordinator.stats().pending, 200);
      await assert.rejects(
        tmdbRequestCoordinator.schedule(async () => 2),
        /capacity/
      );
      controllers.forEach((controller) => controller.abort());
      assert.equal(
        (await settled).filter((entry) => entry.status === 'rejected').length,
        200
      );
      assert.equal(tmdbRequestCoordinator.stats().pending, 0);
      const recovered = tmdbRequestCoordinator.schedule(async () => 3);
      release();
      await Promise.all(blockers);
      assert.equal(await recovered, 3);
    } finally {
      controllers.forEach((controller) => controller.abort());
      release();
      await Promise.allSettled(blockers);
      await settled;
    }
  });

  it('resolves logos only on demand with locale and safe-path fallback', async () => {
    let calls = 0;
    const images = {
      id: movie.tmdbId,
      logos: [
        { iso_639_1: 'fr', file_path: '//invalid' },
        { iso_639_1: 'en', file_path: '/english.png' },
        { iso_639_1: null, file_path: '/neutral.png' },
      ],
    };
    const provider = {
      getMediaImages: async () => {
        calls++;
        return images;
      },
    };
    assert.deepEqual(
      await resolveCatalogLogo(movie, 'fr-CA', provider, { images }),
      { path: '/english.png', language: 'en' }
    );
    assert.equal(calls, 0);
    assert.deepEqual(await resolveCatalogLogo(movie, 'fr-CA', provider), {
      path: '/english.png',
      language: 'en',
    });
    assert.equal(calls, 1);
    assert.equal(
      await resolveCatalogLogo(movie, 'fr', provider, {
        images: { id: 12, logos: images.logos },
      }),
      null
    );
    assert.equal(
      await resolveCatalogLogo(movie, 'fr', provider, {
        images: { id: movie.tmdbId, logos: [] },
      }),
      null
    );
  });

  it('isolates a short page deadline from a longer equivalent consumer', async () => {
    const id = 8273110;
    const first = new TheMovieDb();
    const second = new TheMovieDb();
    const transport = first as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    let finish!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      finish = resolve;
    });
    const http = mock.method(transport.axios, 'get', async () => deferred);
    const rows = [{ identity: { mediaType: 'movie' as const, tmdbId: id } }];
    const short = enrichCatalogPage(rows, first, {
      locale: 'en',
      required: ['posterPath'],
      timeoutMs: 10,
    });
    const long = enrichCatalogPage(rows, second, {
      locale: 'en',
      required: ['posterPath'],
      timeoutMs: 1000,
    });
    assert.deepEqual(await short, [null]);
    finish({ data: raw(id) });
    assert.equal((await long)[0]?.posterPath, '/poster.jpg');
    assert.equal(http.mock.callCount(), 1);
    http.mock.restore();
  });

  it('separates cached movie, TV, locale and image payload requests', async () => {
    const id = 8273120;
    const client = new TheMovieDb();
    const transport = client as unknown as {
      axios: {
        get: (
          url: string,
          config?: { params?: Record<string, string> }
        ) => Promise<unknown>;
      };
    };
    const http = mock.method(transport.axios, 'get', async (url: string) => ({
      data: url.endsWith('/images') ? { id, logos: [] } : raw(id),
    }));
    await client.getMediaSummary('movie', id, undefined, 'en');
    await client.getMediaSummary('movie', id, undefined, 'en');
    await client.getMediaSummary('movie', id, undefined, 'fr');
    await client.getMediaSummary('tv', id, undefined, 'en');
    assert.equal(http.mock.callCount(), 3);
    await client.getMediaImages('movie', id, 'en');
    await client.getMediaImages('movie', id, 'en');
    await client.getMediaImages('movie', id, 'fr');
    assert.equal(http.mock.callCount(), 5);
    assert.deepEqual(http.mock.calls[4].arguments[1]?.params, {
      language: 'fr',
      include_image_language: 'fr,en,null',
    });
    http.mock.restore();
  });

  it('joins overlapping 20-title pages across clients and serves the warm repeat', async () => {
    const first = new TheMovieDb();
    const second = new TheMovieDb();
    const a = first as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    const b = second as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    let transports = 0;
    const respond = async (url: string) => {
      transports++;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { data: raw(Number(url.split('/').at(-1))) };
    };
    const mockA = mock.method(a.axios, 'get', respond);
    const mockB = mock.method(b.axios, 'get', respond);
    const rows = Array.from({ length: 20 }, (_, i) => ({
      identity: { mediaType: 'movie' as const, tmdbId: 8273200 + i },
    }));
    const options = {
      locale: 'en',
      required: ['posterPath' as const],
      timeoutMs: 2000,
    };
    const [one, two] = await Promise.all([
      enrichCatalogPage(rows, first, options),
      enrichCatalogPage(rows, second, options),
    ]);
    assert.equal(one.length, 20);
    assert.deepEqual(one, two);
    assert.equal(transports, 20);
    await enrichCatalogPage(rows, second, options);
    assert.equal(transports, 20);
    mockA.mock.restore();
    mockB.mock.restore();
  });

  it('exposes provider errors without treating absence or failure as missing rows', async () => {
    const failure = new Error('temporary');
    const errors: unknown[] = [];
    const output = await enrichCatalogPage(
      [{ identity: movie }],
      {
        getMediaSummary: async () => {
          throw failure;
        },
      },
      {
        locale: 'en',
        required: ['genreIds'],
        timeoutMs: 1000,
        onFailure: (_identity, error) => errors.push(error),
      }
    );
    assert.deepEqual(output, [null]);
    assert.deepEqual(errors, [failure]);
  });

  it('lets Fresh distinguish a verified provider absence from a temporary failure', async () => {
    const config = {
      url: `/movie/${movie.tmdbId}`,
      headers: {},
    } as InternalAxiosRequestConfig;
    const permanent = new AxiosError('missing', undefined, config, undefined, {
      status: 404,
      statusText: 'Not Found',
      headers: {},
      config,
      data: { status_code: 34 },
    });
    const temporary = new Error('offline');
    const outcomes: boolean[] = [];
    for (const error of [permanent, temporary]) {
      await enrichCatalogPage(
        [{ identity: movie }],
        {
          getMediaSummary: async () => {
            throw error;
          },
        },
        {
          locale: 'en',
          required: ['title'],
          timeoutMs: 1000,
          onFailure: (identity, failure) =>
            outcomes.push(isFreshPermanentlyUnavailable(failure, identity)),
        }
      );
    }
    assert.deepEqual(outcomes, [true, false]);
  });

  it('refetches after the existing TMDb cache entry expires', async () => {
    const id = 8273130;
    const client = new TheMovieDb();
    const transport = client as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    const http = mock.method(transport.axios, 'get', async () => ({
      data: raw(id),
    }));
    await client.getMediaSummary('movie', id, undefined, 'en');
    const key = `https://api.themoviedb.org/3/movie/${id}{"language":"en"}`;
    const cache = cacheManager.getCache('tmdb').data;
    assert.ok(cache.get(key));
    cache.set(key, raw(id), 0.01);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await client.getMediaSummary('movie', id, undefined, 'en');
    assert.equal(http.mock.callCount(), 2);
    http.mock.restore();
  });
});
