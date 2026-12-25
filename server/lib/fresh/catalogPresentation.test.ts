import TheMovieDb from '@server/api/themoviedb';
import { resolveFreshCatalogPresentation } from '@server/lib/fresh/catalogPresentation';
import { AxiosError } from 'axios';
import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

it('enriches the selected page without replacing stored ranking facts or dropping failures', async () => {
  const rows = [1, 2].map((id) => ({
    mediaType: 'movie' as const,
    tmdbId: id,
    title: `Fixture ${id}`,
    genreIds: '[18]',
    originalLanguage: 'en',
    voteAverage: 7,
    voteCount: 100,
  }));
  const calls: number[] = [];
  const outcome = await resolveFreshCatalogPresentation(rows, 'en', {
    getMediaSummary: async (_type, id) => {
      calls.push(id);
      if (id === 2) throw new Error('offline');
      return {
        id,
        title: 'Provider',
        original_title: 'Original',
        overview: 'Overview',
        release_date: '2026-01-01',
        poster_path: '/poster.jpg',
        backdrop_path: '/backdrop.jpg',
        genre_ids: [16],
        original_language: 'fr',
        vote_average: 9,
        vote_count: 999,
        adult: true,
        video: false,
        origin_country: ['US'],
      };
    },
  });
  assert.deepEqual(calls, [1, 2]);
  const first = outcome.presentations.get('movie:1');
  const second = outcome.presentations.get('movie:2');
  assert.equal(first?.poster_path, '/poster.jpg');
  assert.equal(first?.vote_count, 100);
  assert.equal(first?.vote_average, 7);
  assert.equal(first?.original_language, 'en');
  assert.equal((first as unknown as { adult?: boolean })?.adult, true);
  assert.deepEqual(
    (first as unknown as { origin_country?: string[] })?.origin_country,
    ['US']
  );
  assert.equal(second?.vote_count, 100);
  assert.equal(second?.poster_path, undefined);
});

it('reuses the established TMDb cache for a warm selected-page repeat', async () => {
  const provider = new TheMovieDb();
  const transport = provider as unknown as {
    axios: { get: (url: string) => Promise<unknown> };
  };
  const http = mock.method(transport.axios, 'get', async () => ({
    data: {
      id: 98331762,
      title: 'Fixture',
      original_title: 'Fixture',
      overview: 'Overview',
      release_date: '2026-01-01',
      poster_path: '/poster.jpg',
      backdrop_path: '/backdrop.jpg',
      genre_ids: [],
      original_language: 'en',
      vote_average: 7,
      vote_count: 100,
    },
  }));
  const rows = [
    {
      mediaType: 'movie' as const,
      tmdbId: 98331762,
      title: 'Fixture',
      genreIds: '[]',
      originalLanguage: 'en',
      voteAverage: 7,
      voteCount: 100,
    },
  ];
  try {
    await resolveFreshCatalogPresentation(rows, 'en', provider);
    await resolveFreshCatalogPresentation(rows, 'en', provider);
    assert.equal(http.mock.callCount(), 1);
  } finally {
    http.mock.restore();
  }
});

it('avoids repeated exact 404s without caching transient or cross-locale failures', async () => {
  const rows = [98331763, 98331764].map((id) => ({
    mediaType: 'movie' as const,
    tmdbId: id,
    title: 'Synthetic',
    genreIds: '[]',
    originalLanguage: 'en',
    voteAverage: 7,
    voteCount: 1,
  }));
  const calls: string[] = [];
  const provider = {
    getMediaSummary: async (
      _type: 'movie' | 'tv',
      id: number,
      _signal?: AbortSignal,
      language?: string
    ) => {
      calls.push(`${language}:${id}`);
      if (id === 98331764) throw new Error('transient');
      throw new AxiosError(
        'missing',
        undefined,
        { url: `/movie/${id}`, headers: {} as never },
        undefined,
        {
          status: 404,
          statusText: 'Not Found',
          headers: {},
          config: { headers: {} as never },
          data: { status_code: 34 },
        }
      );
    },
  };
  await resolveFreshCatalogPresentation(rows, 'en', provider);
  await resolveFreshCatalogPresentation(rows, 'en', provider);
  await resolveFreshCatalogPresentation(rows, 'fr', provider);
  assert.equal(calls.filter((call) => call === 'en:98331763').length, 1);
  assert.equal(calls.filter((call) => call === 'en:98331764').length, 2);
  assert.equal(calls.filter((call) => call === 'fr:98331763').length, 1);
});
