import csurf from '@dr.pogodin/csurf';
import assert from 'node:assert/strict';
import { before, beforeEach, describe, it, mock } from 'node:test';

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
import {
  assertNoCredentials,
  seedUserSettings,
} from '@server/test/userSettings';
import cookieParser from 'cookie-parser';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import authRoutes from './auth';
import issueRoutes from './issue';
import issueCommentRoutes from './issueComment';

const sendIssueNotificationMock = mock.method(
  IssueSubscriber.prototype as unknown as {
    sendIssueNotification: (...args: unknown[]) => Promise<void>;
  },
  'sendIssueNotification',
  async () => undefined
).mock;

mock.method(
  IssueCommentSubscriber.prototype as unknown as {
    sendIssueCommentNotification: (...args: unknown[]) => Promise<void>;
  },
  'sendIssueCommentNotification',
  async () => undefined
);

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
  app.use('/issue', issueRoutes);
  app.use('/issueComment', issueCommentRoutes);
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
  sendIssueNotificationMock.resetCalls();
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

async function seedMedia() {
  return getRepository(Media).save(
    new Media({
      mediaType: MediaType.MOVIE,
      tmdbId: 12345,
      status: MediaStatus.AVAILABLE,
      status4k: MediaStatus.UNKNOWN,
    })
  );
}

describe('POST /issue', () => {
  it('advertises the opt-in contract and denies an unauthenticated submission', async () => {
    assert.equal(
      getSettings().fullPublicSettings.nativeSubtitleIssueIdempotency,
      true
    );
    const media = await seedMedia();
    const denied = await request(app).post('/issue').send({
      mediaId: media.id,
      issueType: IssueType.SUBTITLES,
      message: 'Subtitle issue reported from Mosaic.',
      idempotentSubtitle: true,
    });
    assert.equal(denied.status, 403);
    assert.equal(await getRepository(Issue).count(), 0);
  });

  it('uses the ordinary Seerr cookie session and CSRF header when protection is enabled', async () => {
    const protectedApp = express();
    protectedApp.use(express.json());
    protectedApp.use(cookieParser());
    protectedApp.use(csurf({ cookie: { key: '_csrf', path: '/' } }));
    protectedApp.get('/settings/public', (req, res) =>
      res.json({ csrfToken: req.csrfToken() })
    );
    protectedApp.use(
      session({
        secret: 'test-secret',
        resave: false,
        saveUninitialized: false,
      })
    );
    protectedApp.use(checkUser);
    protectedApp.use('/auth', authRoutes);
    protectedApp.use('/issue', issueRoutes);
    const media = await seedMedia();
    const agent = request.agent(protectedApp);
    const token = (await agent.get('/settings/public')).body.csrfToken;
    const priorLocalLogin = getSettings().main.localLogin;
    getSettings().main.localLogin = true;
    try {
      const login = await agent
        .post('/auth/local')
        .set('X-XSRF-TOKEN', token)
        .send({ email: 'admin@seerr.dev', password: 'test1234' });
      assert.equal(login.status, 200);
      const created = await agent
        .post('/issue')
        .set('X-XSRF-TOKEN', token)
        .send({
          mediaId: media.id,
          issueType: IssueType.SUBTITLES,
          message: 'Subtitle issue reported from Mosaic.',
          idempotentSubtitle: true,
        });
      assert.equal(created.status, 201);
      assert.deepEqual(created.body, { status: 'created' });
    } finally {
      getSettings().main.localLogin = priorLocalLogin;
    }
  });

  it('creates one opt-in subtitle issue under the current session and conceals a duplicate', async () => {
    const media = await seedMedia();
    const reporterUser = await getRepository(User).findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    reporterUser.permissions = Permission.CREATE_ISSUES;
    await getRepository(User).save(reporterUser);
    const admin = await loginAs('admin@seerr.dev', 'test1234');
    const reporter = await loginAs('demo@seerr.dev', 'test1234');
    const body = {
      mediaId: media.id,
      issueType: IssueType.SUBTITLES,
      problemSeason: 0,
      problemEpisode: 0,
      message: 'Subtitle issue reported from Mosaic.',
      idempotentSubtitle: true,
    };
    const first = await admin.post('/issue').send(body);
    assert.equal(first.status, 201);
    assert.deepEqual(first.body, { status: 'created' });
    const again = await reporter.post('/issue').send(body);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { status: 'already-reported' });
    const issues = await getRepository(Issue).find();
    assert.equal(issues.length, 1);
    assert.equal(issues[0].createdBy.email, 'admin@seerr.dev');
    assert.equal(issues[0].comments.length, 1);
    assert.equal(issues[0].comments[0].user.email, 'admin@seerr.dev');
    assert.equal(sendIssueNotificationMock.callCount(), 1);
  });

  it('requires CREATE_ISSUES or MANAGE_ISSUES for the native mode', async () => {
    const media = await seedMedia();
    const reporterUser = await getRepository(User).findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    reporterUser.permissions = Permission.REQUEST;
    await getRepository(User).save(reporterUser);
    const reporter = await loginAs('demo@seerr.dev', 'test1234');
    const body = {
      mediaId: media.id,
      issueType: IssueType.SUBTITLES,
      message: 'Subtitle issue reported from Mosaic.',
      idempotentSubtitle: true,
    };
    assert.equal((await reporter.post('/issue').send(body)).status, 403);
    assert.equal(await getRepository(Issue).count(), 0);
    reporterUser.permissions = Permission.MANAGE_ISSUES;
    await getRepository(User).save(reporterUser);
    const manager = await loginAs('demo@seerr.dev', 'test1234');
    assert.equal((await manager.post('/issue').send(body)).status, 201);
    assert.equal(await getRepository(Issue).count(), 1);
  });

  it('serializes concurrent opt-in submissions and distinguishes TV scopes', async () => {
    const media = await getRepository(Media).save(
      new Media({
        mediaType: MediaType.TV,
        tmdbId: 45678,
        status: MediaStatus.AVAILABLE,
      })
    );
    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const body = {
      mediaId: media.id,
      issueType: IssueType.SUBTITLES,
      problemSeason: 0,
      problemEpisode: 7,
      message: 'Subtitle issue reported from Mosaic.',
      idempotentSubtitle: true,
    };
    const concurrent = await Promise.all([
      agent.post('/issue').send(body),
      agent.post('/issue').send(body),
    ]);
    assert.deepEqual(concurrent.map((res) => res.status).sort(), [200, 201]);
    assert.equal(await getRepository(Issue).count(), 1);
    const season = await agent
      .post('/issue')
      .send({ ...body, problemSeason: 2, problemEpisode: 0 });
    const episode = await agent
      .post('/issue')
      .send({ ...body, problemSeason: 2, problemEpisode: 7 });
    assert.equal(season.status, 201);
    assert.equal(episode.status, 201);
    assert.equal(await getRepository(Issue).count(), 3);
  });

  it('allows a new report after resolution but rejects duplicates of a reopened issue', async () => {
    const media = await seedMedia();
    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const body = {
      mediaId: media.id,
      issueType: IssueType.SUBTITLES,
      message: 'Subtitle issue reported from Mosaic.',
      idempotentSubtitle: true,
    };
    assert.equal((await agent.post('/issue').send(body)).status, 201);
    const first = await getRepository(Issue).findOneOrFail({
      where: { media: { id: media.id } },
    });
    first.status = IssueStatus.RESOLVED;
    await getRepository(Issue).save(first);
    assert.equal((await agent.post('/issue').send(body)).status, 201);
    first.status = IssueStatus.OPEN;
    await getRepository(Issue).save(first);
    assert.deepEqual((await agent.post('/issue').send(body)).body, {
      status: 'already-reported',
    });
    assert.equal(await getRepository(Issue).count(), 2);
  });

  it('refuses invalid opt-in scopes and does not change ordinary duplicate behavior', async () => {
    const media = await seedMedia();
    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const body = {
      mediaId: media.id,
      issueType: IssueType.SUBTITLES,
      message: 'Subtitle issue reported from Mosaic.',
      idempotentSubtitle: true,
    };
    for (const invalid of [
      { issueType: IssueType.VIDEO },
      { problemSeason: 1 },
      { problemEpisode: -1 },
      { userId: 1 },
      { message: ' ' },
      { idempotentSubtitle: 'true' },
    ]) {
      assert.equal(
        (await agent.post('/issue').send({ ...body, ...invalid })).status,
        400
      );
    }
    assert.equal(
      (await agent.post('/issue').send({ ...body, idempotentSubtitle: false }))
        .status,
      201
    );
    assert.equal(
      (await agent.post('/issue').send({ ...body, idempotentSubtitle: false }))
        .status,
      201
    );
    assert.equal(await getRepository(Issue).count(), 2);
  });

  it('creates an issue on behalf of the supplied userId', async () => {
    const issueRepo = getRepository(Issue);
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.VIDEO,
      message: 'Playback stutters near the end.',
      mediaId: media.id,
      problemSeason: 0,
      problemEpisode: 0,
      userId: friend.id,
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.createdBy.email, 'demo@seerr.dev');
    assert.strictEqual(res.body.comments[0].user.email, 'demo@seerr.dev');

    const persisted = await issueRepo.findOneOrFail({
      where: { id: res.body.id },
    });

    assert.strictEqual(persisted.createdBy.id, friend.id);
    assert.strictEqual(persisted.comments[0].user.id, friend.id);
  });

  it('defaults to the authenticated user when userId is omitted', async () => {
    const media = await seedMedia();

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.AUDIO,
      message: 'Audio is out of sync.',
      mediaId: media.id,
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.createdBy.email, 'admin@seerr.dev');
    assert.strictEqual(res.body.comments[0].user.email, 'admin@seerr.dev');
  });

  it('allows creators to supply their own userId', async () => {
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });

    friend.permissions = Permission.CREATE_ISSUES;
    await userRepo.save(friend);

    const agent = await loginAs('demo@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.SUBTITLES,
      message: 'Subtitles are missing.',
      mediaId: media.id,
      userId: friend.id,
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.createdBy.email, 'demo@seerr.dev');
    assert.strictEqual(res.body.comments[0].user.email, 'demo@seerr.dev');
  });

  it('prevents non-managers from supplying another userId', async () => {
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    const admin = await userRepo.findOneOrFail({
      where: { email: 'admin@seerr.dev' },
    });

    friend.permissions = Permission.CREATE_ISSUES;
    await userRepo.save(friend);

    const agent = await loginAs('demo@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.OTHER,
      message: 'Something else is wrong.',
      mediaId: media.id,
      userId: admin.id,
    });

    assert.strictEqual(res.status, 403);
    assert.strictEqual(
      res.body.message,
      'You do not have permission to create an issue on behalf of another user.'
    );
  });

  it('returns 404 when the supplied userId does not exist', async () => {
    const media = await seedMedia();

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const res = await agent.post('/issue').send({
      issueType: IssueType.OTHER,
      message: 'Something else is wrong.',
      mediaId: media.id,
      userId: 999999,
    });

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.message, 'Issue user not found');
  });
});

describe('GET /issueComment/:commentId', () => {
  it('omits notification settings from the comment author', async () => {
    const userRepo = getRepository(User);
    const media = await seedMedia();
    const friend = await userRepo.findOneOrFail({
      where: { email: 'demo@seerr.dev' },
    });
    await seedUserSettings('demo@seerr.dev');

    const agent = await loginAs('admin@seerr.dev', 'test1234');
    const created = await agent.post('/issue').send({
      issueType: IssueType.VIDEO,
      message: 'Playback stutters near the end.',
      mediaId: media.id,
      userId: friend.id,
    });
    assert.strictEqual(created.status, 201);

    const res = await agent.get(`/issueComment/${created.body.comments[0].id}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.user.email, 'demo@seerr.dev');
    assert.ok(!('settings' in res.body.user));
    assertNoCredentials(res.body);
  });
});
