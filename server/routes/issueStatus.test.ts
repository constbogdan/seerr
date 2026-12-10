import assert from 'node:assert/strict';
import { before, describe, it, mock } from 'node:test';

import { IssueStatus, IssueType } from '@server/constants/issue';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Issue from '@server/entity/Issue';
import Media from '@server/entity/Media';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import { checkUser } from '@server/middleware/auth';
import { IssueCommentSubscriber } from '@server/subscriber/IssueCommentSubscriber';
import { IssueSubscriber } from '@server/subscriber/IssueSubscriber';
import { setupTestDb } from '@server/test/db';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import authRoutes from './auth';
import issueRoutes from './issue';

let app: Express;

mock.method(
  IssueSubscriber.prototype as unknown as {
    sendIssueNotification: (...args: unknown[]) => Promise<void>;
  },
  'sendIssueNotification',
  async () => undefined
);
mock.method(
  IssueCommentSubscriber.prototype as unknown as {
    sendIssueCommentNotification: (...args: unknown[]) => Promise<void>;
  },
  'sendIssueCommentNotification',
  async () => undefined
);

before(() => {
  app = express();
  app.use(express.json());
  app.use(
    session({ secret: 'test-secret', resave: false, saveUninitialized: false })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use('/issue', issueRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => res.status(err.status ?? 500).json({ message: err.message })
  );
});

setupTestDb();

async function login(email = 'admin@seerr.dev') {
  const settings = getSettings();
  const previous = settings.main.localLogin;
  settings.main.localLogin = true;
  try {
    const agent = request.agent(app);
    const response = await agent
      .post('/auth/local')
      .send({ email, password: 'test1234' });
    assert.equal(response.status, 200);
    return agent;
  } finally {
    settings.main.localLogin = previous;
  }
}

async function media(mediaType: MediaType, tmdbId: number) {
  return getRepository(Media).save(
    new Media({ mediaType, tmdbId, status: MediaStatus.AVAILABLE })
  );
}

async function issue(
  item: Media,
  season: number,
  episode: number,
  status = IssueStatus.OPEN,
  issueType = IssueType.SUBTITLES,
  reporterEmail = 'admin@seerr.dev'
) {
  const reporter = await getRepository(User).findOneByOrFail({
    email: reporterEmail,
  });
  return getRepository(Issue).save(
    new Issue({
      media: item,
      createdBy: reporter,
      issueType,
      status,
      problemSeason: season,
      problemEpisode: episode,
    })
  );
}

const scope = (mediaId: number, problemSeason = 0, problemEpisode = 0) => ({
  mediaId,
  problemSeason,
  problemEpisode,
});

describe('POST /issue/subtitle-status', () => {
  it('advertises a separate capability and requires issue-creation permission', async () => {
    assert.equal(
      getSettings().fullPublicSettings.nativeSubtitleIssueStatus,
      true
    );
    assert.equal(
      getSettings().fullPublicSettings.nativeSubtitleIssueIdempotency,
      true
    );
    const item = await media(MediaType.MOVIE, 81001);
    const body = { scopes: [scope(item.id)] };
    assert.equal(
      (await request(app).post('/issue/subtitle-status').send(body)).status,
      403
    );
    const viewer = await getRepository(User).findOneByOrFail({
      email: 'demo@seerr.dev',
    });
    const viewerAgent = await login('demo@seerr.dev');
    viewer.permissions = Permission.REQUEST;
    await getRepository(User).save(viewer);
    assert.equal(
      (await viewerAgent.post('/issue/subtitle-status').send(body)).status,
      403
    );
    viewer.permissions = Permission.VIEW_ISSUES;
    await getRepository(User).save(viewer);
    assert.equal(
      (await viewerAgent.post('/issue/subtitle-status').send(body)).status,
      403
    );
    viewer.permissions = Permission.CREATE_ISSUES;
    await getRepository(User).save(viewer);
    assert.equal(
      (await viewerAgent.post('/issue/subtitle-status').send(body)).status,
      200
    );
    viewer.permissions = Permission.MANAGE_ISSUES;
    await getRepository(User).save(viewer);
    assert.equal(
      (await viewerAgent.post('/issue/subtitle-status').send(body)).status,
      200
    );
  });

  it('reports another user open issue without disclosing issue details or changing list visibility', async () => {
    const item = await media(MediaType.MOVIE, 81002);
    const created = await issue(item, 0, 0);
    const viewer = await getRepository(User).findOneByOrFail({
      email: 'demo@seerr.dev',
    });
    viewer.permissions = Permission.CREATE_ISSUES;
    await getRepository(User).save(viewer);
    const agent = await login('demo@seerr.dev');
    const response = await agent
      .post('/issue/subtitle-status')
      .send({ scopes: [scope(item.id)] });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, {
      results: [
        { ...scope(item.id), exactStatus: 'open', aggregateStatus: 'open' },
      ],
    });
    assert.ok(created.id > 0);
    const listing = await agent.get('/issue');
    assert.equal(listing.status, 200);
    assert.deepEqual(listing.body.results, []);
  });

  it('keeps exact and descendant aggregates distinct across TV scopes', async () => {
    const show = await media(MediaType.TV, 81003);
    await issue(show, 1, 1);
    await issue(show, 1, 2, IssueStatus.RESOLVED);
    const agent = await login();
    const response = await agent.post('/issue/subtitle-status').send({
      scopes: [
        scope(show.id),
        scope(show.id, 1),
        scope(show.id, 1, 1),
        scope(show.id, 1, 2),
        scope(show.id, 1, 3),
        scope(show.id, 2),
      ],
    });
    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.results.map(
        (result: { exactStatus: string; aggregateStatus: string }) => [
          result.exactStatus,
          result.aggregateStatus,
        ]
      ),
      [
        ['none', 'open'],
        ['none', 'open'],
        ['open', 'open'],
        ['resolved', 'resolved'],
        ['none', 'none'],
        ['none', 'none'],
      ]
    );
  });

  it('does not propagate parent issues to children and treats special episodes separately', async () => {
    const show = await media(MediaType.TV, 81004);
    await issue(show, 0, 0);
    await issue(show, 2, 0, IssueStatus.RESOLVED);
    await issue(show, 0, 4, IssueStatus.RESOLVED);
    const response = await (await login()).post('/issue/subtitle-status').send({
      scopes: [
        scope(show.id),
        scope(show.id, 0, 4),
        scope(show.id, 0, 5),
        scope(show.id, 2),
        scope(show.id, 2, 1),
      ],
    });
    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.results.map(
        (result: { exactStatus: string; aggregateStatus: string }) => [
          result.exactStatus,
          result.aggregateStatus,
        ]
      ),
      [
        ['open', 'open'],
        ['resolved', 'resolved'],
        ['none', 'none'],
        ['resolved', 'resolved'],
        ['none', 'none'],
      ]
    );
  });

  it('ignores unrelated issue types/media and applies open precedence over resolved history', async () => {
    const movie = await media(MediaType.MOVIE, 81005);
    const other = await media(MediaType.MOVIE, 81006);
    const first = await issue(movie, 0, 0, IssueStatus.RESOLVED);
    const second = await issue(movie, 0, 0, IssueStatus.RESOLVED);
    await issue(other, 0, 0);
    await issue(movie, 0, 0, IssueStatus.OPEN, IssueType.VIDEO);
    const agent = await login();
    const read = () =>
      agent.post('/issue/subtitle-status').send({ scopes: [scope(movie.id)] });
    assert.equal((await read()).body.results[0].exactStatus, 'resolved');
    const open = await issue(movie, 0, 0);
    assert.equal((await read()).body.results[0].exactStatus, 'open');
    open.status = IssueStatus.RESOLVED;
    await getRepository(Issue).save(open);
    assert.equal((await read()).body.results[0].exactStatus, 'resolved');
    await getRepository(Issue).delete(open.id);
    assert.equal((await read()).body.results[0].exactStatus, 'resolved');
    first.status = IssueStatus.OPEN;
    await getRepository(Issue).save(first);
    assert.equal((await read()).body.results[0].exactStatus, 'open');
    await getRepository(Issue).delete(first.id);
    assert.equal((await read()).body.results[0].exactStatus, 'resolved');
    await getRepository(Issue).delete(second.id);
    assert.equal((await read()).body.results[0].exactStatus, 'none');
  });

  it('deduplicates keys, supports 50 mixed scopes, and rejects invalid batches atomically', async () => {
    const movie = await media(MediaType.MOVIE, 81007);
    const show = await media(MediaType.TV, 81008);
    await issue(show, 49, 0);
    const agent = await login();
    const scopes = [
      scope(movie.id),
      ...Array.from({ length: 49 }, (_, n) => scope(show.id, n + 1)),
    ];
    const oversized = await agent
      .post('/issue/subtitle-status')
      .send({ scopes: [scope(movie.id), ...scopes] });
    assert.equal(oversized.status, 400); // 51 input entries, even if one repeats
    const valid = await agent.post('/issue/subtitle-status').send({ scopes });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.results.length, 50);
    assert.deepEqual(valid.body.results[0], {
      ...scope(movie.id),
      exactStatus: 'none',
      aggregateStatus: 'none',
    });
    assert.deepEqual(valid.body.results[49], {
      ...scope(show.id, 49),
      exactStatus: 'open',
      aggregateStatus: 'open',
    });
    const repeated = await agent
      .post('/issue/subtitle-status')
      .send({ scopes: [scopes[0], scopes[0]] });
    assert.deepEqual(repeated.body.results, [valid.body.results[0]]);
    for (const invalid of [
      [],
      [scope(movie.id, 1)],
      [scope(999999999)],
      [scope(movie.id), scope(999999999)],
      [{ ...scope(movie.id), problemEpisode: -1 }],
      [{ ...scope(movie.id), mediaId: '1' }],
      [{ ...scope(movie.id), extra: true }],
      [{ ...scope(movie.id), problemSeason: 0.5 }],
    ]) {
      const result = await agent
        .post('/issue/subtitle-status')
        .send({ scopes: invalid });
      assert.equal(
        result.status,
        invalid.some((item) => item.mediaId === 999999999) ? 404 : 400
      );
    }
    assert.equal(await getRepository(Issue).count(), 1);
  });

  it('associates a 50-media batch with the correct result identities', async () => {
    const items = await getRepository(Media).save(
      Array.from(
        { length: 50 },
        (_, index) =>
          new Media({
            mediaType: index % 2 ? MediaType.TV : MediaType.MOVIE,
            tmdbId: 82000 + index,
            status: MediaStatus.AVAILABLE,
          })
      )
    );
    const reporter = await getRepository(User).findOneByOrFail({
      email: 'admin@seerr.dev',
    });
    await getRepository(Issue).save(
      items
        .filter((_, index) => index % 3 === 0)
        .map(
          (item) =>
            new Issue({
              media: item,
              createdBy: reporter,
              issueType: IssueType.SUBTITLES,
              status: IssueStatus.OPEN,
              problemSeason: 0,
              problemEpisode: 0,
            })
        )
    );
    const response = await (await login())
      .post('/issue/subtitle-status')
      .send({ scopes: items.map((item) => scope(item.id)) });
    assert.equal(response.status, 200);
    assert.equal(response.body.results.length, 50);
    response.body.results.forEach(
      (result: { mediaId: number; exactStatus: string }, index: number) => {
        assert.equal(result.mediaId, items[index].id);
        assert.equal(result.exactStatus, index % 3 === 0 ? 'open' : 'none');
      }
    );
  });

  it('reflects committed submission and resolution while the POST remains authoritative', async () => {
    const movie = await media(MediaType.MOVIE, 81009);
    const agent = await login();
    const body = { scopes: [scope(movie.id)] };
    assert.equal(
      (await agent.post('/issue/subtitle-status').send(body)).body.results[0]
        .exactStatus,
      'none'
    );
    const submission = {
      mediaId: movie.id,
      issueType: IssueType.SUBTITLES,
      message: 'A report.',
      idempotentSubtitle: true,
    };
    assert.equal((await agent.post('/issue').send(submission)).status, 201);
    assert.equal(
      (await agent.post('/issue/subtitle-status').send(body)).body.results[0]
        .exactStatus,
      'open'
    );
    assert.deepEqual((await agent.post('/issue').send(submission)).body, {
      status: 'already-reported',
    });
    const first = await getRepository(Issue).findOneByOrFail({
      media: { id: movie.id },
    });
    first.status = IssueStatus.RESOLVED;
    await getRepository(Issue).save(first);
    assert.equal(
      (await agent.post('/issue/subtitle-status').send(body)).body.results[0]
        .exactStatus,
      'resolved'
    );
    assert.equal((await agent.post('/issue').send(submission)).status, 201);
    assert.equal(
      (await agent.post('/issue/subtitle-status').send(body)).body.results[0]
        .exactStatus,
      'open'
    );
  });
});
