import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import TheMovieDb from '@server/api/themoviedb';
import type { TmdbTvDetails } from '@server/api/themoviedb/interfaces';
import {
  LibraryMediaType,
  LibraryRemovalSource,
} from '@server/constants/libraryHistory';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import {
  CanonicalMedia,
  CanonicalMediaIdentity,
} from '@server/entity/CanonicalMedia';
import { LibraryPresence } from '@server/entity/LibraryHistory';
import Media from '@server/entity/Media';
import mediaRemoval from '@server/lib/mediaRemoval';
import type { RadarrSettings, SonarrSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import { checkUser } from '@server/middleware/auth';
import { setupTestDb } from '@server/test/db';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import authRoutes from './auth';
import mediaRoutes from './media';

const deletedFrom: string[] = [];

mock.method(
  RadarrAPI.prototype,
  'getMovieByTmdbId',
  async function (this: { axios: { defaults: { baseURL?: string } } }) {
    deletedFrom.push(this.axios.defaults.baseURL ?? '');
    return { id: 0, title: 'Test Movie' };
  }
);

mock.method(
  SonarrAPI.prototype,
  'getSeriesByTvdbId',
  async function (this: { axios: { defaults: { baseURL?: string } } }) {
    deletedFrom.push(this.axios.defaults.baseURL ?? '');
    return { id: 0, title: 'Test Series' };
  }
);

Object.defineProperty(TheMovieDb.prototype, 'getTvShow', {
  get() {
    return async () =>
      ({ external_ids: { tvdb_id: 1 } }) as unknown as TmdbTvDetails;
  },
  set() {},
  configurable: true,
});

const servers = () =>
  [0, 1].map((id) => ({
    id,
    name: `Server ${id}`,
    hostname: 'localhost',
    port: 7000 + id,
    apiKey: 'test-key',
    useSsl: false,
    is4k: false,
    isDefault: id === 1,
  }));

let app: Express;

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(
    session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
    })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use('/media', mediaRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      res
        .status(err.status ?? 500)
        .json({ status: err.status ?? 500, message: err.message });
    }
  );
  return app;
}

before(async () => {
  app = createApp();
});

beforeEach(() => {
  const settings = getSettings();
  settings.radarr = servers() as RadarrSettings[];
  settings.sonarr = servers() as SonarrSettings[];
  deletedFrom.length = 0;
});

afterEach(() => {
  const settings = getSettings();
  settings.radarr = [];
  settings.sonarr = [];
});

setupTestDb();

async function loginAs(email: string, password: string) {
  const settings = getSettings();
  const priorLocalLogin = settings.main.localLogin;
  settings.main.localLogin = true;

  try {
    const agent = request.agent(app);
    const res = await agent.post('/auth/local').send({ email, password });
    assert.strictEqual(res.status, 200);
    return agent;
  } finally {
    settings.main.localLogin = priorLocalLogin;
  }
}

describe('DELETE /media/:id/file', () => {
  for (const mediaType of [MediaType.MOVIE, MediaType.TV]) {
    it(`resolves a ${mediaType} to authoritative server 0 when it is not the default`, async () => {
      const media = await getRepository(Media).save(
        new Media({
          mediaType,
          tmdbId: 12345,
          status: MediaStatus.AVAILABLE,
          status4k: MediaStatus.UNKNOWN,
          serviceId: 0,
        })
      );

      const kind =
        mediaType === MediaType.MOVIE
          ? LibraryMediaType.MOVIE
          : LibraryMediaType.SERIES;
      const canonical = await getRepository(CanonicalMedia).save(
        new CanonicalMedia({ mediaType: kind, currentMediaId: media.id })
      );
      await getRepository(CanonicalMediaIdentity).save(
        new CanonicalMediaIdentity({
          canonicalMediaId: canonical.id,
          mediaType: kind,
          provider: 'tmdb',
          sourceScope: '',
          value: '12345',
        })
      );
      await getRepository(LibraryPresence).save(
        new LibraryPresence({
          canonicalMediaId: canonical.id,
          sourceSystem: mediaType === MediaType.MOVIE ? 'radarr' : 'sonarr',
          sourceScope: 'service:0',
          sourceItemId:
            mediaType === MediaType.MOVIE ? 'movie:42' : 'series:42',
          sourceGeneration: '1',
          firstObservedAt: new Date('2026-01-01T00:00:00Z'),
          servarrHasFile: true,
          servarrManaged: true,
          isCurrent: true,
        })
      );
      const target = await mediaRemoval.resolveScheduledRemovalTarget({
        mediaId: media.id,
        is4k: false,
        removalSource: LibraryRemovalSource.MANUAL,
      });
      assert.strictEqual(target.service.id, 0);
      assert.strictEqual(target.sourceScope, 'service:0');
    });
  }

  it('refuses removal when canonical source evidence is missing', async () => {
    const media = await getRepository(Media).save(
      new Media({
        mediaType: MediaType.MOVIE,
        tmdbId: 12345,
        status: MediaStatus.AVAILABLE,
        serviceId: 0,
      })
    );
    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const response = await agent.delete(`/media/${media.id}/file`);
    assert.strictEqual(response.status, 404);
    assert.deepStrictEqual(deletedFrom, []);
  });
});
