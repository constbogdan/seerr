import TheMovieDb from '@server/api/themoviedb';
import cacheManager from '@server/lib/cache';
import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

it('retains the original provider observation time for shared and cached details', async () => {
  const client = new TheMovieDb();
  const transport = client as unknown as {
    axios: { get: (url: string) => Promise<unknown> };
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const http = mock.method(transport.axios, 'get', async () => {
    await gate;
    return {
      data: {
        id: 98331761,
        title: 'Fixture',
        genres: [],
        original_language: 'en',
        vote_average: 0,
        vote_count: 0,
      },
    };
  });
  const timestamps: (number | undefined)[] = [];
  try {
    const request = () =>
      client.getMovie({
        movieId: 98331761,
        language: 'en',
        onObservation: (time) => timestamps.push(time),
      });
    const first = request();
    const second = request();
    release();
    await Promise.all([first, second]);
    assert.equal(http.mock.callCount(), 1);
    assert.equal(timestamps.length, 2);
    assert.ok(timestamps[0]);
    assert.equal(timestamps[0], timestamps[1]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await request();
    assert.equal(http.mock.callCount(), 1);
    assert.equal(timestamps[2], timestamps[0]);
  } finally {
    http.mock.restore();
    // Isolated worker process; remove only the fixture entry.
    const key =
      'https://api.themoviedb.org/3/movie/98331761{"language":"en","append_to_response":"credits,external_ids,videos,keywords,release_dates,watch/providers","include_video_language":"en"}';
    cacheManager.getCache('tmdb').data.del(key);
  }
});

it('preserves observation provenance when a summary joins a scan-owned transport in another cache', async () => {
  const client = new TheMovieDb();
  const transport = client as unknown as {
    axios: { get: (url: string) => Promise<unknown> };
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const http = mock.method(transport.axios, 'get', async () => {
    await gate;
    return {
      data: {
        id: 98331763,
        title: 'Fixture',
        genre_ids: [],
        original_language: 'en',
        vote_average: 0,
        vote_count: 0,
      },
    };
  });
  let observedAt: number | undefined;
  try {
    const scan = client.getMovieForScan({ movieId: 98331763, language: 'en' });
    const summary = client.getMediaSummary(
      'movie',
      98331763,
      undefined,
      'en',
      (value) => {
        observedAt = value;
      }
    );
    release();
    await Promise.all([scan, summary]);
    assert.equal(http.mock.callCount(), 1);
    assert.ok(observedAt);
    // The scan owner populates its own cache, not the normal summary cache.
    await client.getMediaSummary('movie', 98331763, undefined, 'en');
    assert.equal(http.mock.callCount(), 2);
  } finally {
    http.mock.restore();
  }
});

it('does not fabricate an observation time for a cache entry without provenance', async () => {
  const client = new TheMovieDb();
  const cache = cacheManager.getCache('tmdb').data;
  const key = 'https://api.themoviedb.org/3/movie/98331764{"language":"en"}';
  cache.set(key, { id: 98331764, title: 'Fixture' }, 60);
  let observedAt: number | undefined = 42;
  try {
    await client.getMediaSummary(
      'movie',
      98331764,
      undefined,
      'en',
      (value) => {
        observedAt = value;
      }
    );
    assert.equal(observedAt, undefined);
  } finally {
    cache.del(key);
  }
});
