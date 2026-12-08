import PlexTvAPI from '@server/api/plextv';
import TheMovieDb from '@server/api/themoviedb';
import { LibraryMediaType } from '@server/constants/libraryHistory';
import { MediaType } from '@server/constants/media';
import {
  RemovalScheduleOrigin,
  RemovalScheduleStatus,
  RemovalTargetType,
} from '@server/constants/removal';
import dataSource, { getRepository } from '@server/datasource';
import {
  CanonicalMedia,
  CanonicalMediaIdentity,
} from '@server/entity/CanonicalMedia';
import { LibraryPresence } from '@server/entity/LibraryHistory';
import Media from '@server/entity/Media';
import { MovieCollectionObservation } from '@server/entity/MovieCollectionObservation';
import { RemovalSchedule } from '@server/entity/RemovalSchedule';
import { User } from '@server/entity/User';
import { UserMediaState } from '@server/entity/UserMediaState';
import { Watchlist } from '@server/entity/Watchlist';
import type { WatchlistResponse } from '@server/interfaces/api/discoverInterfaces';
import { mediaMembershipQuery } from '@server/lib/mediaMembership';
import { Permission } from '@server/lib/permissions';
import {
  getWatchlistForUser,
  parseWatchlistQuery,
} from '@server/lib/watchlist';
import {
  WATCHLIST_ARTWORK_CONCURRENCY,
  enrichWatchlistArtwork,
} from '@server/lib/watchlistArtwork';
import { isAuthenticated } from '@server/middleware/auth';
import discoverRoutes from '@server/routes/discover';
import mediaRoutes from '@server/routes/media';
import userRoutes from '@server/routes/user';
import watchlistRoutes from '@server/routes/watchlist';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import request from 'supertest';
import { SelectQueryBuilder } from 'typeorm';

setupTestDb();
const fixtures = new Map<string, Record<string, unknown>>();
const transportCalls: string[] = [];
let principals = new Map<number, User>();
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  if (req.header('x-test-user') !== 'anonymous') {
    const user = principals.get(Number(req.header('x-test-user') ?? 1));
    if (user)
      req.user = Object.assign(user, {
        hasPermission: (permission: Permission) =>
          permission === 0 ||
          req.header('x-test-role') === 'admin' ||
          (permission === Permission.WATCHLIST_VIEW &&
            req.header('x-test-role') === 'viewer'),
      });
  }
  next();
});
// Exercise the actual source-controlled contract, including query coercion.
app.use(
  OpenApiValidator.middleware({
    apiSpec: path.resolve('seerr-api.yml'),
    validateRequests: true,
    validateResponses: true,
    // Authentication is exercised by the real isAuthenticated middleware below;
    // the test principal replaces session/API-key credential resolution only.
    validateSecurity: false,
  })
);
app.use((_req, res, next) => {
  const json = res.json;
  // Match server/index.ts: serialize Date values before response validation.
  res.json = function (body) {
    return json.call(this, JSON.parse(JSON.stringify(body)));
  };
  next();
});
app.use('/api/v1/watchlist', isAuthenticated(), watchlistRoutes);
app.use('/api/v1/media', isAuthenticated(), mediaRoutes);
app.use('/api/v1/discover', isAuthenticated(), discoverRoutes);
app.use('/api/v1/user', isAuthenticated(), userRoutes);
app.use(
  (
    error: { status?: number; message?: string },
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    void next;
    res.status(error.status ?? 500).json({ message: error.message });
  }
);

beforeEach(async () => {
  fixtures.clear();
  transportCalls.length = 0;
  const owner = await getRepository(User).findOneByOrFail({ id: 1 });
  owner.plexToken = null;
  await getRepository(User).save(owner);
  await getRepository(User).update({ id: 2 }, { plexToken: null });
  principals = new Map(
    (await getRepository(User).find()).map((user) => [user.id, user])
  );
  mock.method(
    TheMovieDb.prototype as unknown as {
      get: (url: string) => Promise<unknown>;
    },
    'get',
    async (url: string) => {
      transportCalls.push(url);
      if (!fixtures.has(url)) throw new Error('fixture metadata unavailable');
      return fixtures.get(url);
    }
  );
});
afterEach(() => mock.restoreAll());

const add = async (
  mediaType = MediaType.MOVIE,
  tmdbId = 123,
  userId = 1,
  media?: Media
) =>
  getRepository(Watchlist).save(
    new Watchlist({
      mediaType,
      tmdbId,
      requestedBy: await getRepository(User).findOneByOrFail({ id: userId }),
      title: `Saved ${mediaType} ${tmdbId}`,
      genreIds: [18],
      media,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    })
  );
const membership = (items: string) =>
  request(app)
    .get('/api/v1/media/membership')
    .query({ items, types: 'watchlist' });
const list = (query = '') =>
  request(app).get(
    `/api/v1/discover/watchlist?watched=all&libraryStatus=any${query}`
  );
const fixture = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  poster_path: `/${id}-poster.jpg`,
  backdrop_path: `/${id}-backdrop.jpg`,
  genres: [{ id: 18 }],
  external_ids: {},
  ...extra,
});

describe('Watchlist native genre and media-type filters', () => {
  const saved = async (
    mediaType: MediaType,
    tmdbId: number,
    genres: number[] | null,
    owner = 1
  ) => {
    const row = await add(mediaType, tmdbId, owner);
    await getRepository(Watchlist).update(row.id, { genreIds: genres });
  };
  const ids = (body: WatchlistResponse) =>
    body.results.map((row) => row.tmdbId).sort((a, b) => a - b);

  it('intersects every category with independent type and AND genres before totals', async () => {
    await saved(MediaType.MOVIE, 101, [35, 10751]);
    await saved(MediaType.MOVIE, 102, [35]);
    await saved(MediaType.TV, 103, [35, 10751]);
    await saved(MediaType.TV, 104, [16, 99, 35]);
    await saved(MediaType.MOVIE, 105, [16]);
    await saved(MediaType.TV, 106, [99]);
    await saved(MediaType.MOVIE, 107, null);
    await saved(MediaType.MOVIE, 108, []);
    await saved(MediaType.MOVIE, 109, [116]);
    await saved(MediaType.MOVIE, 110, [16, 35]);
    await saved(MediaType.TV, 111, [35, 99]);
    await saved(MediaType.MOVIE, 101, [35, 10751], 2);

    const cases: [string, number[]][] = [
      ['', [101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111]],
      ['&genre=35', [101, 102, 103, 104, 110, 111]],
      ['&genre=35,10751', [101, 103]],
      ['&genre=10751,35,35', [101, 103]],
      ['&category=movies&genre=35', [101, 102]],
      ['&category=series&genre=35', [103]],
      ['&category=animation&mediaType=tv', [104]],
      ['&category=animation&mediaType=movie&genre=16,35', [110]],
      ['&category=documentary&mediaType=movie', []],
      ['&category=documentary&genre=35', [104, 111]],
      ['&category=movies&mediaType=tv', []],
      ['&category=all&mediaType=movie&genre=16', [105, 110]],
      ['&category=all&genre=16', [104, 105, 110]],
      ['&genre=116', [109]],
    ];
    for (const [query, expected] of cases) {
      const response = await list(query);
      assert.equal(
        response.status,
        200,
        `${query}: ${JSON.stringify(response.body)}`
      );
      assert.deepEqual(ids(response.body), expected, query);
      assert.equal(response.body.totalResults, expected.length, query);
    }
    assert.equal(transportCalls.length, 0);
  });

  it('keeps sorting and pagination stable under genre, type and owner scope', async () => {
    for (let id = 1; id <= 23; id++) {
      await saved(id % 2 ? MediaType.MOVIE : MediaType.TV, id, [35, 10751]);
    }
    await saved(MediaType.MOVIE, 500, [35], 1);
    await saved(MediaType.MOVIE, 501, [35, 10751], 2);
    for (const sort of ['added_desc', 'added_asc', 'title_asc', 'title_desc']) {
      const first = await list(`&genre=35,10751&sort=${sort}&page=1`);
      const second = await list(`&genre=35,10751&sort=${sort}&page=2`);
      assert.equal(first.status, 200, sort);
      assert.equal(second.status, 200, sort);
      assert.equal(first.body.totalResults, 23);
      assert.equal(second.body.totalResults, 23);
      assert.equal(first.body.results.length, 20);
      assert.equal(second.body.results.length, 3);
      assert.equal(
        new Set(
          [...first.body.results, ...second.body.results].map(
            (row: { tmdbId: number }) => row.tmdbId
          )
        ).size,
        23
      );
    }
    assert.equal(
      (await list('&genre=35,10751&mediaType=tv')).body.totalResults,
      11
    );
    assert.equal(
      (await list('&genre=35,10751').set('x-test-user', '2')).body.totalResults,
      1
    );
    assert.equal(
      (await list('&genre=35,10751&owner=all').set('x-test-role', 'viewer'))
        .body.totalResults,
      24
    );
    assert.equal((await list('&genre=35,10751&owner=all')).status, 403);
    const userRoute = await request(app).get(
      '/api/v1/user/1/watchlist?watched=all&libraryStatus=any&genre=35,10751&mediaType=tv'
    );
    assert.equal(userRoute.status, 200);
    assert.equal(userRoute.body.totalResults, 11);
    assert.equal(transportCalls.length, 0);
  });

  it('rejects malformed or repeated filters on both existing routes', async () => {
    const invalid = [
      '&genre=',
      '&genre=0',
      '&genre=-1',
      '&genre=35,,80',
      '&genre=35|80',
      '&genre=9007199254740992',
      '&genre=35&genre=80',
      `&genre=${Array.from({ length: 33 }, (_, i) => i + 1).join(',')}`,
      '&mediaType=all',
      '&mediaType=movie&mediaType=tv',
    ];
    for (const query of invalid) {
      const discover = await list(query);
      assert.equal(
        discover.status,
        400,
        `${query}: ${JSON.stringify(discover.body)}`
      );
      const user = await request(app).get(
        `/api/v1/user/1/watchlist?watched=all&libraryStatus=any${query}`
      );
      assert.equal(user.status, 400, `${query}: ${JSON.stringify(user.body)}`);
    }
  });

  it('refuses unsupported new filters for Plex without calling its provider', async () => {
    await getRepository(User).update({ id: 1 }, { plexToken: 'plex-fixture' });
    principals = new Map(
      (await getRepository(User).find()).map((user) => [user.id, user])
    );
    assert.equal((await list('&genre=35')).status, 400);
    assert.equal((await list('&mediaType=movie')).status, 400);
    assert.equal(
      (await request(app).get('/api/v1/user/1/watchlist?genre=35')).status,
      400
    );
    assert.equal(transportCalls.length, 0);
  });
});

describe('Watchlist Documentary category', () => {
  const saved = async (
    mediaType: MediaType,
    tmdbId: number,
    genres: number[] | null,
    owner = 1
  ) => {
    const row = await add(mediaType, tmdbId, owner);
    await getRepository(Watchlist).update(row.id, { genreIds: genres });
  };

  it('classifies stored genres before pagination for every client', async () => {
    await saved(MediaType.MOVIE, 101, [18]);
    await saved(MediaType.TV, 102, [18]);
    await saved(MediaType.MOVIE, 103, [16]);
    await saved(MediaType.TV, 104, [16]);
    await saved(MediaType.MOVIE, 105, [99]);
    await saved(MediaType.TV, 106, [99]);
    await saved(MediaType.MOVIE, 107, [16, 99]);
    await saved(MediaType.TV, 108, null);
    await saved(MediaType.MOVIE, 109, []);
    await saved(MediaType.MOVIE, 110, [199]); // Never match a substring.
    await saved(MediaType.MOVIE, 105, [99], 2); // Same identity, different owner.

    const ids = (body: { results: { tmdbId: number }[] }) =>
      body.results.map((row) => row.tmdbId).sort((a, b) => a - b);
    const expected: Record<string, number[]> = {
      all: [101, 102, 103, 104, 105, 106, 107, 108, 109, 110],
      movies: [101, 109, 110],
      series: [102],
      animation: [103, 104, 107],
      documentary: [105, 106, 107],
    };
    for (const [category, members] of Object.entries(expected)) {
      const response = await list(`&category=${category}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.totalResults, members.length, category);
      assert.deepEqual(ids(response.body), members, category);
      assert.equal(response.body.totalPages, 1);
    }
    assert.equal(transportCalls.length, 0);
  });

  it('filters Documentary across pages, all sorts and owner scopes without enrichment', async () => {
    for (let id = 1; id <= 23; id++) {
      await saved(id % 2 ? MediaType.MOVIE : MediaType.TV, id, [99]);
    }
    await saved(MediaType.TV, 900, [99], 2);
    for (const sort of ['added_desc', 'added_asc', 'title_asc', 'title_desc']) {
      const first = await list(`&category=documentary&sort=${sort}&page=1`);
      const second = await list(`&category=documentary&sort=${sort}&page=2`);
      assert.equal(first.status, 200, sort);
      assert.equal(second.status, 200, sort);
      assert.equal(first.body.totalResults, 23);
      assert.equal(first.body.totalPages, 2);
      assert.equal(first.body.results.length, 20);
      assert.equal(second.body.results.length, 3);
      assert.equal(
        new Set(
          [...first.body.results, ...second.body.results].map(
            (row: { tmdbId: number }) => row.tmdbId
          )
        ).size,
        23
      );
    }
    assert.equal(
      (await list('&category=documentary').set('x-test-user', '2')).body
        .totalResults,
      1
    );
    assert.equal(
      (
        await list('&category=documentary&owner=all').set(
          'x-test-role',
          'viewer'
        )
      ).body.totalResults,
      24
    );
    assert.equal((await list('&category=documentary&owner=all')).status, 403);
    assert.equal(
      (
        await request(app).get(
          '/api/v1/discover/watchlist?category=documentary&watched=watched&libraryStatus=any'
        )
      ).body.totalResults,
      0
    );
    assert.equal(
      (
        await request(app).get(
          '/api/v1/discover/watchlist?category=documentary&watched=all&libraryStatus=active'
        )
      ).body.totalResults,
      0
    );
    assert.equal(transportCalls.length, 0);
  });

  it('composes Documentary with current-user watched and physical-owned filters', async () => {
    await saved(MediaType.MOVIE, 501, [99]);
    await saved(MediaType.TV, 502, [99]);
    const user = await getRepository(User).findOneByOrFail({ id: 1 });
    await getRepository(UserMediaState).save(
      new UserMediaState({
        user,
        mediaType: MediaType.MOVIE,
        tmdbId: 501,
        jellyfinPlayed: true,
      })
    );
    const media = await getRepository(Media).save(
      new Media({ tmdbId: 501, mediaType: MediaType.MOVIE })
    );
    const canonical = await getRepository(CanonicalMedia).save(
      new CanonicalMedia({
        mediaType: LibraryMediaType.MOVIE,
        currentMediaId: media.id,
      })
    );
    await getRepository(LibraryPresence).save(
      new LibraryPresence({
        canonicalMediaId: canonical.id,
        sourceSystem: 'radarr',
        sourceScope: 'fixture',
        sourceItemId: '501',
        firstObservedAt: new Date('2026-01-01T00:00:00Z'),
        servarrHasFile: true,
        isCurrent: true,
      })
    );
    const read = (watched: string, libraryStatus: string) =>
      request(app).get(
        `/api/v1/discover/watchlist?category=documentary&watched=${watched}&libraryStatus=${libraryStatus}`
      );
    for (const [watched, status, expected] of [
      ['watched', 'active', 501],
      ['not_watched', 'absent', 502],
    ] as const) {
      const response = await read(watched, status);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.totalResults, 1);
      assert.equal(response.body.results[0].tmdbId, expected);
    }
    assert.equal((await read('watched', 'absent')).body.totalResults, 0);
    assert.equal((await read('not_watched', 'active')).body.totalResults, 0);
    const narrowed = await request(app).get(
      '/api/v1/discover/watchlist?category=documentary&genre=99&mediaType=movie&watched=watched&libraryStatus=active'
    );
    assert.equal(narrowed.status, 200);
    assert.deepEqual(
      narrowed.body.results.map((row: { tmdbId: number }) => row.tmdbId),
      [501]
    );
    const incompatible = await request(app).get(
      '/api/v1/discover/watchlist?category=documentary&genre=99&mediaType=tv&watched=watched&libraryStatus=active'
    );
    assert.equal(incompatible.status, 200);
    assert.equal(incompatible.body.totalResults, 0);
    assert.equal(transportCalls.length, 0);
  });
});

describe('Personal Watchlist batch membership', () => {
  it('omits unrequested dimensions and reads known collection/Leaving states without metadata work', async () => {
    await add(MediaType.MOVIE, 123, 1);
    await getRepository(MovieCollectionObservation).save([
      new MovieCollectionObservation({
        tmdbId: 123,
        tmdbCollectionId: 42,
        observedAt: new Date('2026-01-01T00:00:00Z'),
      }),
      new MovieCollectionObservation({
        tmdbId: 124,
        tmdbCollectionId: null,
        observedAt: new Date('2026-01-01T00:00:00Z'),
      }),
    ]);
    const canonical = await getRepository(CanonicalMedia).save(
      new CanonicalMedia({ mediaType: LibraryMediaType.MOVIE })
    );
    await getRepository(CanonicalMediaIdentity).save(
      new CanonicalMediaIdentity({
        canonicalMediaId: canonical.id,
        mediaType: LibraryMediaType.MOVIE,
        provider: 'tmdb',
        sourceScope: '',
        value: '123',
      })
    );
    await getRepository(LibraryPresence).save(
      new LibraryPresence({
        canonicalMediaId: canonical.id,
        sourceSystem: 'radarr',
        sourceScope: 'fixture',
        sourceItemId: '123',
        addedAt: new Date('2026-01-01T00:00:00Z'),
        firstObservedAt: new Date('2026-01-01T00:00:00Z'),
        servarrHasFile: true,
        isCurrent: true,
      })
    );
    await getRepository(RemovalSchedule).save(
      new RemovalSchedule({
        canonicalMediaId: canonical.id,
        targetType: RemovalTargetType.MOVIE,
        sourceSystem: 'radarr',
        sourceScope: 'fixture',
        origin: RemovalScheduleOrigin.MANUAL,
        status: RemovalScheduleStatus.ACTIVE,
        activeKey: `${canonical.id}:all`,
        scheduledAt: new Date('2026-01-01T00:00:00Z'),
        removeAt: new Date('2026-12-20T00:00:00Z'),
      })
    );
    const response = await request(app).get('/api/v1/media/membership').query({
      items: 'movie:123,movie:124,movie:125,tv:123',
      types: 'watchlist,leavingSoon,collections',
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(
      response.body.results.map(
        (row: { membership: unknown }) => row.membership
      ),
      [
        {
          watchlist: 'member',
          leavingSoon: 'member',
          collections: { state: 'member', collectionIds: [42] },
        },
        {
          watchlist: 'absent',
          leavingSoon: 'absent',
          collections: { state: 'absent' },
        },
        {
          watchlist: 'absent',
          leavingSoon: 'absent',
          collections: { state: 'unknown' },
        },
        {
          watchlist: 'absent',
          leavingSoon: 'absent',
          collections: { state: 'absent' },
        },
      ]
    );
    assert.equal(transportCalls.length, 0);
  });

  it('rejects repeated or unknown dimensions and removes the old public route', async () => {
    for (const types of ['', 'watchlist,watchlist', 'unknown'])
      assert.equal(
        (
          await request(app)
            .get('/api/v1/media/membership')
            .query({ items: 'movie:1', types })
        ).status,
        400
      );
    assert.equal(
      (
        await request(app).get(
          '/api/v1/media/membership?items=movie:1&types=watchlist&types=fresh'
        )
      ).status,
      400
    );
    assert.notEqual(
      (
        await request(app)
          .get('/api/v1/watchlist/membership')
          .query({ items: 'movie:1' })
      ).status,
      200
    );
  });
  it("returns typed present/absent outcomes, never another user's identical identity", async () => {
    await add(MediaType.MOVIE, 123, 1);
    await add(MediaType.TV, 123, 2);
    const response = await membership('movie:123,tv:123,movie:456');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, {
      results: [
        {
          mediaType: 'movie',
          tmdbId: 123,
          membership: { watchlist: 'member' },
        },
        { mediaType: 'tv', tmdbId: 123, membership: { watchlist: 'absent' } },
        {
          mediaType: 'movie',
          tmdbId: 456,
          membership: { watchlist: 'absent' },
        },
      ],
    });
    assert.deepEqual(
      (await membership('movie:123,tv:123').set('x-test-user', '2')).body
        .results,
      [
        {
          mediaType: 'movie',
          tmdbId: 123,
          membership: { watchlist: 'absent' },
        },
        { mediaType: 'tv', tmdbId: 123, membership: { watchlist: 'member' } },
      ]
    );
    assert.equal(transportCalls.length, 0);
  });

  it('deduplicates in input order and uses one parameterized owner-scoped query', async () => {
    await add();
    const queries = mock.method(dataSource.logger, 'logQuery', () => {});
    const response = await membership('tv:123,movie:123,tv:123');
    assert.equal(response.status, 200);
    assert.equal(response.body.results.length, 2);
    assert.equal(queries.mock.callCount(), 1);
    const [sql, parameters] = queries.mock.calls[0].arguments;
    assert.ok(sql);
    assert.match(sql, /"watchlist"\."requestedById" = (?:1|\?)/);
    assert.doesNotMatch(sql, /JOIN/);
    assert.deepEqual(parameters, [123]);
  });

  it('checks retained membership after Media deletion or unlinking', async () => {
    const media = await getRepository(Media).save(
      new Media({ tmdbId: 123, mediaType: MediaType.MOVIE })
    );
    await add(MediaType.MOVIE, 123, 1, media);
    await getRepository(Media).delete(media.id);
    await add(MediaType.TV, 456);
    assert.deepEqual(
      (await membership('movie:123,tv:456')).body.results.map(
        (item: { membership: { watchlist: string } }) =>
          item.membership.watchlist
      ),
      ['member', 'member']
    );
  });

  it('accepts 100 identities and rejects overflow before deduplication', async () => {
    const items = Array.from(
      { length: 100 },
      (_, index) => `movie:${index + 1}`
    ).join(',');
    const response = await membership(items);
    assert.equal(response.status, 200);
    assert.equal(response.body.results.length, 100);
    assert.equal((await membership(`${items},tv:101`)).status, 400);
    assert.equal(
      (await membership(Array(101).fill('movie:1').join(','))).status,
      400
    );
    assert.equal((await membership('tv:9007199254740991')).status, 200);
  });

  it('keeps safe-integer identities beyond persisted int4 capacity evaluable without false negatives', async () => {
    const response = await request(app).get('/api/v1/media/membership').query({
      items: 'movie:9007199254740991',
      types: 'watchlist,fresh,leavingSoon,collections',
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.results[0].membership, {
      watchlist: 'absent',
      fresh: 'unknown',
      leavingSoon: 'absent',
      collections: { state: 'unknown' },
    });
  });

  it('rejects missing, malformed, repeated and unsafe query input', async () => {
    assert.equal(
      (await request(app).get('/api/v1/media/membership')).status,
      400
    );
    for (const items of [
      '',
      'movie:0',
      'tv:-1',
      'show:1',
      'movie:1.5',
      'movie:1e3',
      'movie:01',
      'movie:9007199254740992',
      'movie:1,',
      'movie:1, tv:2',
      'movie:1 OR 1=1',
    ]) {
      assert.equal((await membership(items)).status, 400, items);
    }
    assert.equal(
      (
        await request(app).get(
          '/api/v1/media/membership?items=movie:1&items=tv:2&types=watchlist'
        )
      ).status,
      400
    );
    assert.equal(
      mediaMembershipQuery.safeParse({ items: ['movie:1'], types: 'watchlist' })
        .success,
      false
    );
  });

  it('requires authentication and never accepts an owner override, including for administrators', async () => {
    assert.equal(
      (await membership('movie:123').set('x-test-user', 'anonymous')).status,
      403
    );
    for (const override of ['owner=all', 'owner=2', 'userId=2']) {
      assert.equal(
        (
          await request(app)
            .get(
              `/api/v1/media/membership?items=movie:123&types=watchlist&${override}`
            )
            .set('x-test-role', 'admin')
        ).status,
        400
      );
    }
    assert.equal(
      mediaMembershipQuery.safeParse({
        items: 'movie:123',
        types: 'watchlist',
        owner: '2',
      }).success,
      false
    );
  });

  it('returns an error rather than false absence if the database query fails', async () => {
    mock.method(SelectQueryBuilder.prototype, 'getRawMany', async () => {
      throw new Error('fixture database unavailable');
    });
    const response = await membership('movie:123');
    assert.equal(response.status, 500);
    assert.equal(response.body.results, undefined);
  });
});

describe('Opt-in Watchlist page artwork', () => {
  it('is disabled by default and for explicit false', async () => {
    await add();
    for (const query of ['', '&includeArtwork=false']) {
      const response = await list(query);
      assert.equal(response.status, 200);
      assert.equal('artwork' in response.body.results[0], false);
      assert.equal('overview' in response.body.results[0], false);
      assert.equal('voteAverage' in response.body.results[0], false);
      assert.equal('voteCount' in response.body.results[0], false);
    }
    assert.equal(transportCalls.length, 0);
    assert.equal(
      parseWatchlistQuery({ includeArtwork: false }).includeArtwork,
      undefined
    );
  });

  it('maps public artwork for mixed Movie/TV pages without leaking metadata fields', async () => {
    await add();
    await add(MediaType.TV, 123);
    fixtures.set(
      '/movie/123',
      fixture(123, {
        user: { email: 'private@example.test' },
        requests: ['private'],
        watchState: 'private',
        release_date: '1999-03-31',
        first_air_date: '2020-01-01',
        overview: 'Movie synopsis',
        vote_average: 8.25,
        vote_count: 90,
      })
    );
    fixtures.set(
      '/tv/123',
      fixture(123, {
        poster_path: '/tv.jpg',
        first_air_date: '2024-02-29',
        release_date: '2000-01-01',
        overview: 'Series synopsis',
        vote_average: 7.5,
        vote_count: 20,
      })
    );
    const baseline = await list();
    const response = await list('&includeArtwork=true');
    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.results.map(
        (item: {
          overview: string;
          voteAverage: number;
          voteCount: number;
        }) => [item.overview, item.voteAverage, item.voteCount]
      ),
      [
        ['Movie synopsis', 8.25, 90],
        ['Series synopsis', 7.5, 20],
      ]
    );
    assert.deepEqual(
      response.body.results.map((item: { artwork: unknown }) => item.artwork),
      [
        {
          posterPath: '/123-poster.jpg',
          backdropPath: '/123-backdrop.jpg',
          releaseDate: '1999-03-31',
        },
        {
          posterPath: '/tv.jpg',
          backdropPath: '/123-backdrop.jpg',
          firstAirDate: '2024-02-29',
        },
      ]
    );
    const withoutArtwork = {
      ...response.body,
      results: response.body.results.map(
        ({
          artwork: ignored,
          overview: ignoredOverview,
          voteAverage: ignoredAverage,
          voteCount: ignoredCount,
          ...item
        }: {
          artwork: unknown;
          overview: unknown;
          voteAverage: unknown;
          voteCount: unknown;
        }) => {
          void [ignored, ignoredOverview, ignoredAverage, ignoredCount];
          return item;
        }
      ),
    };
    assert.deepEqual(withoutArtwork, baseline.body);
    assert.doesNotMatch(
      JSON.stringify(response.body),
      /private@example|"requests":\["private"\]/
    );
    assert.deepEqual(transportCalls.sort(), ['/movie/123', '/tv/123']);
  });

  it('deduplicates repeated typed titles without changing authorized owner rows', async () => {
    await add();
    await add(MediaType.MOVIE, 123, 2);
    fixtures.set('/movie/123', fixture(123));
    const response = await list('&owner=all&includeArtwork=true').set(
      'x-test-role',
      'viewer'
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.totalResults, 2);
    assert.deepEqual(
      response.body.results.map(
        (item: { requestedBy: { id: number } }) => item.requestedBy.id
      ),
      [1, 2]
    );
    assert.equal(transportCalls.length, 1);
  });

  it('keeps pages, totals, dates and server-side filters unchanged', async () => {
    for (let id = 1; id <= 23; id++) {
      await add(MediaType.MOVIE, id);
      fixtures.set(`/movie/${id}`, fixture(id));
    }
    await add(MediaType.TV, 999);
    const plain = await list('&category=movies&sort=added_desc&page=2');
    const enriched = await list(
      '&category=movies&sort=added_desc&page=2&includeArtwork=true'
    );
    assert.equal(enriched.status, 200);
    assert.equal(enriched.body.totalResults, 23);
    assert.equal(enriched.body.totalPages, 2);
    assert.equal(enriched.body.results.length, 3);
    assert.deepEqual(
      enriched.body.results.map((item: { id: number; createdAt: string }) => [
        item.id,
        item.createdAt,
      ]),
      plain.body.results.map((item: { id: number; createdAt: string }) => [
        item.id,
        item.createdAt,
      ])
    );
    assert.equal(transportCalls.length, 3);
  });

  it('keeps the title-only row on provider failure, identity mismatch or missing images', async () => {
    await add();
    await add(MediaType.TV, 456);
    await add(MediaType.MOVIE, 789);
    fixtures.set('/tv/456', fixture(999));
    fixtures.set(
      '/movie/789',
      fixture(789, { poster_path: null, backdrop_path: null })
    );
    const response = await list('&includeArtwork=true');
    assert.equal(response.status, 200);
    assert.equal(response.body.results.length, 3);
    assert.ok(
      response.body.results.every((item: { title: string }) => item.title)
    );
    assert.deepEqual(
      response.body.results.map((item: { artwork: unknown }) => item.artwork),
      [null, { posterPath: null, backdropPath: null, releaseDate: null }, null]
    );
  });

  it('supports the existing personal user route without changing delegated access', async () => {
    await add();
    fixtures.set('/movie/123', fixture(123));
    const response = await request(app).get(
      '/api/v1/user/1/watchlist?watched=all&libraryStatus=any&category=movies&sort=added_desc&includeArtwork=true'
    );
    assert.equal(response.status, 200);
    assert.ok(response.body.results[0].artwork.posterPath);
    assert.equal(
      (await list('&owner=2').set('x-test-role', 'viewer')).status,
      200
    );
    assert.equal((await list('&owner=2')).status, 403);
  });

  it('preserves personal POST/DELETE and typed membership across an intent cycle', async () => {
    fixtures.set('/movie/123', fixture(123));
    const created = await request(app)
      .post('/api/v1/watchlist')
      .send({ tmdbId: 123, mediaType: 'movie', title: 'Saved title' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const duplicate = await request(app)
      .post('/api/v1/watchlist')
      .send({ tmdbId: '123', mediaType: 'movie', title: 'Saved title' });
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
    assert.equal(
      (
        await request(app)
          .delete('/api/v1/watchlist/123?mediaType=movie')
          .set('x-test-user', '2')
      ).status,
      404
    );
    assert.equal(
      (await membership('movie:123')).body.results[0].membership.watchlist,
      'member'
    );
    assert.equal(
      (await request(app).delete('/api/v1/watchlist/123?mediaType=movie'))
        .status,
      204
    );
    assert.equal(
      (await membership('movie:123')).body.results[0].membership.watchlist,
      'absent'
    );
    assert.equal(await getRepository(Media).count(), 1);
  });

  it('leaves Plex selection, remote payload and unsupported filter flags unchanged', async () => {
    const plex = mock.method(PlexTvAPI.prototype, 'getWatchlist', async () => ({
      items: [],
      totalSize: 0,
      size: 0,
      offset: 0,
    }));
    const response = await getWatchlistForUser({
      user: { id: 1, plexToken: 'fixture-token' },
      query: parseWatchlistQuery({ includeArtwork: true }),
    });
    assert.equal(response.source, 'plex');
    assert.equal(response.supportsPresentation, false);
    assert.equal(response.supportsWatchState, false);
    assert.equal(plex.mock.callCount(), 1);
    assert.equal(transportCalls.length, 0);
  });
});

const artworkPage = (count: number): WatchlistResponse => ({
  page: 1,
  totalPages: 1,
  totalResults: count,
  source: 'local',
  supportsPresentation: true,
  supportsWatchState: true,
  supportsLibraryStatus: true,
  hasUnclassifiedItems: false,
  results: Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    tmdbId: index + 1,
    mediaType: 'movie',
    title: 'Fallback title',
    ratingKey: '',
  })),
});

describe('Artwork resource and projection boundaries', () => {
  it('uses the same 20 metadata requests on a cold page and zero on a cached repeat', async () => {
    mock.restoreAll();
    const client = new TheMovieDb();
    const transport = client as unknown as {
      axios: { get: (url: string) => Promise<unknown> };
    };
    const http = mock.method(transport.axios, 'get', async (url: string) => ({
      data: fixture(Number(url.split('/').at(-1)), {
        overview: 'A controlled synopsis',
        vote_average: 7.5,
        vote_count: 10,
      }),
    }));
    const start = performance.now();
    const cold = await enrichWatchlistArtwork(artworkPage(20), client);
    const coldMs = performance.now() - start;
    const coldRequests = http.mock.callCount();
    const warmStart = performance.now();
    const warm = await enrichWatchlistArtwork(artworkPage(20), client);
    const warmMs = performance.now() - warmStart;
    assert.equal(coldRequests, 20);
    assert.equal(http.mock.callCount(), 20);
    assert.equal(
      cold.results.filter((item) => item.artwork === null).length,
      0
    );
    assert.equal(
      warm.results.filter((item) => item.artwork === null).length,
      0
    );
    assert.deepEqual(cold.results, warm.results);
    const previousShape = {
      ...cold,
      results: cold.results.map((item) => {
        const row = { ...item };
        delete row.overview;
        delete row.voteAverage;
        delete row.voteCount;
        delete row.genreIds;
        return row;
      }),
    };
    assert.ok(Number.isFinite(coldMs) && Number.isFinite(warmMs));
    const coldBytes = Buffer.byteLength(JSON.stringify(cold));
    assert.ok(coldBytes > Buffer.byteLength(JSON.stringify(previousShape)));
    assert.equal(Buffer.byteLength(JSON.stringify(warm)), coldBytes);
  });

  it('projects movie and TV summaries from the same existing typed requests', async () => {
    const page = artworkPage(2);
    page.results[0].tmdbId = 42;
    page.results[0].genreIds = [35];
    page.results[1].tmdbId = 42;
    page.results[1].mediaType = 'tv';
    page.results[1].genreIds = null;
    const calls: string[] = [];
    const result = await enrichWatchlistArtwork(page, {
      getWatchlistArtwork: async (type, id) => {
        calls.push(`${type}:${id}`);
        return fixture(id, {
          overview: `${type} synopsis`,
          vote_average: type === 'movie' ? 8.5 : 6.25,
          vote_count: type === 'movie' ? 100 : 12,
          genres: [{ id: type === 'movie' ? 18 : 10765 }],
        }) as never;
      },
    });
    assert.deepEqual(calls.sort(), ['movie:42', 'tv:42']);
    assert.equal(result.results[0].overview, 'movie synopsis');
    assert.equal(result.results[1].overview, 'tv synopsis');
    assert.deepEqual(result.results[0].genreIds, [35]);
    assert.deepEqual(result.results[1].genreIds, [10765]);
    assert.equal(result.results[0].voteAverage, 8.5);
    assert.equal(result.results[1].voteCount, 12);
    assert.equal(page.results[1].genreIds, null);
    assert.equal(result.totalResults, page.totalResults);
  });

  it('keeps invalid or partial summary metadata optional without changing membership', async () => {
    const page = artworkPage(2);
    const result = await enrichWatchlistArtwork(page, {
      getWatchlistArtwork: async (_type, id) =>
        id === 1
          ? (fixture(id, {
              overview: ' ',
              vote_average: Number.NaN,
              vote_count: -1,
              genres: [{ id: 0 }],
            }) as never)
          : Promise.reject(new Error('provider unavailable')),
    });
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].overview, null);
    assert.equal(result.results[0].voteAverage, null);
    assert.equal(result.results[0].voteCount, null);
    assert.equal(result.results[0].genreIds, null);
    assert.equal(result.results[1].artwork, null);
    assert.equal(result.results[1].title, page.results[1].title);
  });

  it('keeps images and rows when dates are missing or invalid without additional lookups', async () => {
    const invalidDates = [
      undefined,
      null,
      '',
      '2023-02-29',
      '2024-02-30',
      '2024-13-01',
      '2024-01-01T00:00:00Z',
      '0000-01-01',
      2024,
    ];
    for (const mediaType of ['movie', 'tv'] as const) {
      for (const date of invalidDates) {
        let calls = 0;
        const page = artworkPage(1);
        page.results[0].mediaType = mediaType;
        const result = await enrichWatchlistArtwork(page, {
          getWatchlistArtwork: async () => {
            calls++;
            return fixture(1, {
              release_date: date,
              first_air_date: date,
            }) as never;
          },
        });
        assert.equal(calls, 1);
        assert.deepEqual(result.results[0].artwork, {
          posterPath: '/1-poster.jpg',
          backdropPath: '/1-backdrop.jpg',
          [mediaType === 'movie' ? 'releaseDate' : 'firstAirDate']: null,
        });
        assert.equal(result.totalResults, 1);
        assert.equal(result.results[0].title, page.results[0].title);
      }
    }
  });

  it('reuses the existing TMDB transport cache and passes its deadline signal', async () => {
    mock.restoreAll();
    const client = new TheMovieDb();
    const transport = client as unknown as {
      axios: {
        get: (
          url: string,
          options: { signal: AbortSignal }
        ) => Promise<unknown>;
      };
    };
    const http = mock.method(transport.axios, 'get', async () => ({
      data: fixture(918273),
    }));
    const controller = new AbortController();
    const first = await client.getWatchlistArtwork(
      'movie',
      918273,
      controller.signal
    );
    const second = await client.getWatchlistArtwork(
      'movie',
      918273,
      controller.signal
    );
    assert.deepEqual(first, second);
    assert.equal(http.mock.callCount(), 1);
    const [url, options] = http.mock.calls[0].arguments;
    assert.equal(url, '/movie/918273');
    assert.ok(options);
    assert.equal(options.signal, controller.signal);
  });

  it('bounds concurrency while completing a full page', async () => {
    let active = 0;
    let peak = 0;
    let calls = 0;
    const result = await enrichWatchlistArtwork(artworkPage(20), {
      getWatchlistArtwork: async (_type, id) => {
        calls++;
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        return fixture(id) as never;
      },
    });
    assert.equal(peak, WATCHLIST_ARTWORK_CONCURRENCY);
    assert.equal(calls, 20);
    assert.ok(result.results.every((item) => item.artwork?.posterPath));
  });

  it('returns at the page deadline, aborts work and never starts the remaining queue', async () => {
    const signals: AbortSignal[] = [];
    let finish: (value: never) => void = () => {};
    const hung = new Promise<never>((resolve) => {
      finish = resolve;
    });
    const result = await enrichWatchlistArtwork(
      artworkPage(20),
      {
        getWatchlistArtwork: async (_type, _id, signal) => {
          signals.push(signal);
          return hung;
        },
      },
      15
    );
    assert.equal(signals.length, WATCHLIST_ARTWORK_CONCURRENCY);
    assert.ok(signals.every((signal) => signal.aborted));
    assert.ok(result.results.every((item) => item.artwork === null));
    finish(fixture(1) as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(signals.length, WATCHLIST_ARTWORK_CONCURRENCY);
    assert.ok(result.results.every((item) => item.artwork === null));
  });

  it('accepts only image paths and copies no provider-owned private fields', async () => {
    const result = await enrichWatchlistArtwork(artworkPage(1), {
      getWatchlistArtwork: async () =>
        fixture(1, {
          poster_path: 'https://credential.invalid/image',
          backdrop_path: '//credential.invalid/image',
          requestedBy: { email: 'private' },
        }) as never,
    });
    assert.deepEqual(result.results[0].artwork, {
      posterPath: null,
      backdropPath: null,
      releaseDate: null,
    });
    assert.doesNotMatch(
      JSON.stringify(result),
      /credential|private|requestedBy/
    );
  });
});
