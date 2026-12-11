import request from 'supertest';
import { randomUUID } from 'crypto';
import app from '../src/app';
import prisma from '../src/services/db';
import { env } from '../src/config/env';
import { issuePortalAdminToken } from '../src/services/admin-portal-session';
import { guideIdentityFixture } from './guide-identity-fixture';
import { uniqueTestPhone } from './test-phone';

const users: string[] = [];
const original = { username: env.ADMIN_PORTAL_USERNAME, hash: env.ADMIN_PORTAL_PASSWORD_HASH, io: app.get('socketio') };
const events: { userId: string; event: string; payload: unknown }[] = [];
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
beforeAll(() => {
  const db = new URL(process.env.DATABASE_URL!);
  if (!(
    (db.hostname === '127.0.0.1' && db.port === '55439') ||
    (process.env.CI === 'true' && db.hostname === 'localhost' && db.pathname === '/travelstar_test')
  ))
    throw Error('Guide notification tests require an isolated database.');
  env.ADMIN_PORTAL_USERNAME = 'guide-notice-test-owner';
  env.ADMIN_PORTAL_PASSWORD_HASH = '$argon2id$synthetic-test-fixture';
  app.set('socketio', {
    to: (userId: string) => ({ emit: (event: string, payload: unknown) => events.push({ userId, event, payload }) }),
    emit: () => undefined,
  });
});
afterAll(async () => {
  const guides = await prisma.guideProfile.findMany({ where: { userId: { in: users } }, select: { id: true } });
  await prisma.demoEntity.deleteMany({ where: { entityType: 'GUIDE', entityId: { in: guides.map((g) => g.id) } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
  env.ADMIN_PORTAL_USERNAME = original.username;
  env.ADMIN_PORTAL_PASSWORD_HASH = original.hash;
  app.set('socketio', original.io);
});
async function account() {
  const r = await request(app)
    .post('/api/v1/auth/register')
    .send({
      termsAccepted: true,
      name: 'Synthetic Guide Notice',
      email: `${randomUUID()}@guide-notice.test`,
      phoneNumber: uniqueTestPhone(),
      password: 'Synthetic-Guide-Notice-123!',
    });
  expect(r.status).toBe(201);
  users.push(r.body.data.user.id);
  return { id: r.body.data.user.id as string, token: r.body.data.token as string };
}
async function apply(token: string) {
  const response = await request(app)
    .post('/api/v1/guides/profile')
    .set(auth(token))
    .send({
      experienceYears: 2,
      expertisePlaces: ['Jaipur'],
      languagesSpoken: ['Hindi'],
      hourlyRate: 100,
      dailyRate: 500,
      identity: guideIdentityFixture(),
    });
  expect(response.status).toBe(201);
  return response.body.data.id as string;
}

test('new applications create a private admin alert and a persistent applicant acknowledgement', async () => {
  const applicant = await account(),
    outsider = await account();
  const baseline = await prisma.adminNotification.count({ where: { readAt: null } });
  const guideId = await apply(applicant.token),
    admin = issuePortalAdminToken();
  const notice = await prisma.adminNotification.findFirstOrThrow({ where: { guideProfileId: guideId } });
  expect(notice.kind).toBe('GUIDE_APPLICATION');
  expect((await request(app).get('/api/v1/payouts/admin/notifications')).status).toBe(401);
  expect((await request(app).get('/api/v1/payouts/admin/notifications').set(auth(outsider.token))).status).toBe(403);
  const inbox = await request(app).get('/api/v1/payouts/admin/notifications').set(auth(admin));
  expect(inbox.status).toBe(200);
  expect(inbox.headers['cache-control']).toContain('no-store');
  expect(inbox.body.data.count).toBe(baseline + 1);
  expect(inbox.body.data.attention.guides).toBeGreaterThan(0);
  expect(inbox.body.data.items.some((n: { id: string }) => n.id === notice.id)).toBe(true);
  expect(JSON.stringify(inbox.body)).not.toContain(guideIdentityFixture().documentNumber);
  expect(JSON.stringify(inbox.body)).not.toContain(guideIdentityFixture().document.base64);
  const ack = await prisma.notification.findFirstOrThrow({ where: { userId: applicant.id, category: 'GUIDE_REVIEW' } });
  expect(ack.title).toBe('Guide application submitted');
  expect(events.some((e) => e.userId === applicant.id && e.event === 'notificationReceived')).toBe(true);
  expect(
    (
      await request(app)
        .post('/api/v1/payouts/admin/notifications/read')
        .set(auth(outsider.token))
        .send({ ids: [notice.id] })
    ).status,
  ).toBe(403);
  expect(
    (
      await request(app)
        .post('/api/v1/payouts/admin/notifications/read')
        .set(auth(admin))
        .send({ ids: [notice.id] })
    ).status,
  ).toBe(200);
  expect((await prisma.adminNotification.findUniqueOrThrow({ where: { id: notice.id } })).readAt).not.toBeNull();
  expect(await prisma.adminNotification.count({ where: { readAt: null } })).toBe(baseline);
});

test('guide approval notifies only the applicant, updates live state, and preserves Demo restrictions', async () => {
  const applicant = await account(),
    outsider = await account();
  const guideId = await apply(applicant.token);
  await prisma.demoEntity.create({ data: { entityType: 'GUIDE', entityId: guideId, createdBy: 'portal-owner' } });
  const record = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guideId } });
  const admin = issuePortalAdminToken(),
    path = `/api/v1/payouts/admin/guides/${guideId}/guide/approve`;
  const body = { decision: 'APPROVED', identityReviewed: true, expectedIdentityRevision: record.revision };
  const start = events.length;
  expect((await request(app).post(path).set(auth(admin)).send(body)).status).toBe(200);
  const notice = await prisma.notification.findFirstOrThrow({
    where: { userId: applicant.id, category: 'GUIDE_REVIEW', title: 'Your guide application is approved' },
  });
  const feed = await request(app).get('/api/v1/notifications').set(auth(applicant.token));
  expect(feed.body.data.some((n: { id: string }) => n.id === notice.id)).toBe(true);
  const unread = await request(app).get('/api/v1/notifications/unread-count').set(auth(applicant.token));
  expect(unread.body.data.ids).toContain(notice.id);
  expect(events.slice(start).some((e) => e.userId === applicant.id && e.event === 'profileChanged')).toBe(true);
  expect(
    events
      .slice(start)
      .filter((e) => e.event === 'notificationReceived')
      .every((e) => e.userId === applicant.id),
  ).toBe(true);
  expect(events.slice(start).some((e) => e.userId === outsider.id)).toBe(false);
  expect(JSON.stringify(events.slice(start))).not.toContain(guideIdentityFixture().documentNumber);
  const profile = await request(app).get('/api/v1/guides/profile').set(auth(applicant.token));
  expect(profile.body.data.verifiedStatus).toBe('VERIFIED');
  expect(profile.body.data.demoVisibility.demoMode).toBe(true);
  const browse = await request(app).get('/api/v1/guides?limit=50').set(auth(outsider.token));
  expect(browse.body.data.some((g: { id: string }) => g.id === guideId)).toBe(false);
  expect((await request(app).post(path).set(auth(admin)).send(body)).status).toBe(409);
  expect(
    await prisma.notification.count({ where: { userId: applicant.id, title: 'Your guide application is approved' } }),
  ).toBe(1);
  expect(await prisma.adminNotification.count({ where: { guideProfileId: guideId, readAt: null } })).toBe(0);
});

test('document replacement alerts the admin again and rejection gives the applicant a specific reason', async () => {
  const applicant = await account(),
    guideId = await apply(applicant.token),
    admin = issuePortalAdminToken();
  const old = await prisma.adminNotification.findFirstOrThrow({ where: { guideProfileId: guideId } });
  await prisma.adminNotification.update({ where: { id: old.id }, data: { readAt: new Date() } });
  expect(
    (await request(app).put('/api/v1/guides/identity').set(auth(applicant.token)).send(guideIdentityFixture())).status,
  ).toBe(200);
  const resubmission = await prisma.adminNotification.findFirstOrThrow({
    where: { guideProfileId: guideId, kind: 'GUIDE_RESUBMISSION' },
  });
  expect(resubmission.readAt).toBeNull();
  const identity = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guideId } });
  expect(
    (
      await request(app)
        .post(`/api/v1/payouts/admin/guides/${guideId}/identity/reject`)
        .set(auth(admin))
        .send({ expectedIdentityRevision: identity.revision, reason: 'UNCLEAR' })
    ).status,
  ).toBe(200);
  const rejection = await prisma.notification.findFirstOrThrow({
    where: { userId: applicant.id, title: 'Your guide application needs changes' },
  });
  expect(rejection.content).toContain('not clear enough');
  expect((await request(app).get('/api/v1/guides/profile').set(auth(applicant.token))).body.data.verifiedStatus).toBe(
    'REJECTED',
  );
});
