import request from 'supertest';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import app from '../src/app';
import prisma from '../src/services/db';
import { env } from '../src/config/env';
import { hashPassword } from '../src/services/password';
import { issuePortalAdminToken, portalDeletionKey, portalMediaVersion } from '../src/services/admin-portal-session';
import {
  deletionPreview,
  deletionTicket,
  readDeletionTicket,
  deleteReviewedEntity,
  type DeletionType,
} from '../src/services/admin-deletion';
import { uniqueTestPhone } from './test-phone';

const password = 'Synthetic-Admin-Delete-123!';
const oldUsername = env.ADMIN_PORTAL_USERNAME;
const oldHash = env.ADMIN_PORTAL_PASSWORD_HASH;
const ids: string[] = [];
let token: string;
let normal: string;
const path = (type: string, id: string, action: string) => `/api/v1/payouts/admin/delete/${type}/${id}/${action}`;
const auth = () => ({ Authorization: `Bearer ${token}` });
async function user() {
  const u = await prisma.user.create({
    data: {
      email: `${randomUUID()}@admin-delete.test`,
      profile: { create: { firstName: 'Delete', lastName: 'Test' } },
    },
  });
  ids.push(u.id);
  return u;
}
beforeAll(async () => {
  const db = new URL(process.env.DATABASE_URL!);
  if (!(
    (db.hostname === '127.0.0.1' && db.port === '55439') ||
    (process.env.CI === 'true' &&
      db.hostname === 'localhost' &&
      db.port === '5432' &&
      db.pathname === '/travelstar_test')
  ))
    throw Error('Admin deletion tests require isolated database.');
  env.ADMIN_PORTAL_USERNAME = 'delete-test-owner';
  env.ADMIN_PORTAL_PASSWORD_HASH = await hashPassword(password);
  token = issuePortalAdminToken();
  const registered = await request(app)
    .post('/api/v1/auth/register')
    .send({
      termsAccepted: true,
      name: 'Unprivileged',
      email: `${randomUUID()}@admin-delete.test`,
      phoneNumber: uniqueTestPhone(),
      password,
    });
  expect(registered.status).toBe(201);
  ids.push(registered.body.data.user.id);
  normal = registered.body.data.token;
});
afterAll(async () => {
  await prisma.trip.deleteMany({ where: { creatorId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  env.ADMIN_PORTAL_USERNAME = oldUsername;
  env.ADMIN_PORTAL_PASSWORD_HASH = oldHash;
  await prisma.$disconnect();
});
test('ordinary users and anonymous callers cannot review or delete', async () => {
  const u = await user();
  expect((await request(app).post(path('USER', u.id, 'preview'))).status).toBe(401);
  expect(
    (
      await request(app)
        .post(path('USER', u.id, 'preview'))
        .set('Authorization', `Bearer ${normal}`)
    ).status,
  ).toBe(403);
  expect(
    (
      await request(app)
        .post(path('USER', u.id, 'confirm'))
        .set('Authorization', `Bearer ${normal}`)
    ).status,
  ).toBe(403);
  expect(await prisma.user.count({ where: { id: u.id } })).toBe(1);
});
test('requires exact typed confirmation, password, and a valid reviewed target', async () => {
  const u = await user();
  const other = await user();
  const preview = await request(app)
    .post(path('USER', u.id, 'preview'))
    .set(auth());
  expect(preview.status).toBe(200);
  expect(preview.headers['cache-control']).toBe('no-store');
  const ticket = preview.body.data.ticket;
  expect(
    (
      await request(app)
        .post(path('USER', u.id, 'confirm'))
        .set(auth())
        .send({ ticket, confirmation: 'DELETE', password })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(app)
        .post(path('USER', u.id, 'confirm'))
        .set(auth())
        .send({ ticket, confirmation: `DELETE ${u.id}`, password: 'wrong' })
    ).status,
  ).toBe(401);
  expect(
    (
      await request(app)
        .post(path('USER', other.id, 'confirm'))
        .set(auth())
        .send({ ticket, confirmation: `DELETE ${other.id}`, password })
    ).status,
  ).toBe(409);
  expect(
    (
      await request(app)
        .post(path('USER', u.id, 'confirm'))
        .set(auth())
        .send({ ticket: `${ticket}bad`, confirmation: `DELETE ${u.id}`, password })
    ).status,
  ).toBe(409);
  expect(await prisma.user.count({ where: { id: { in: [u.id, other.id] } } })).toBe(2);
});
test('a changed record invalidates the review; a fresh confirmed deletion is audited and clears Demo permissions', async () => {
  const u = await user();
  const preview = await request(app)
    .post(path('USER', u.id, 'preview'))
    .set(auth());
  await prisma.user.update({ where: { id: u.id }, data: { email: `${randomUUID()}@changed.test` } });
  expect(
    (
      await request(app)
        .post(path('USER', u.id, 'confirm'))
        .set(auth())
        .send({ ticket: preview.body.data.ticket, confirmation: `DELETE ${u.id}`, password })
    ).status,
  ).toBe(409);
  await prisma.demoEntity.create({ data: { entityType: 'USER', entityId: u.id, createdBy: 'portal-owner' } });
  const fresh = await request(app)
    .post(path('USER', u.id, 'preview'))
    .set(auth());
  const deleted = await request(app)
    .post(path('USER', u.id, 'confirm'))
    .set(auth())
    .send({ ticket: fresh.body.data.ticket, confirmation: `DELETE ${u.id}`, password });
  expect(deleted.status).toBe(200);
  expect(deleted.body.data.deleted).toBe(true);
  expect(await prisma.user.findUnique({ where: { id: u.id } })).toBeNull();
  expect(await prisma.demoEntity.count({ where: { entityType: 'USER', entityId: u.id } })).toBe(0);
  expect(await prisma.portalAdminLog.count({ where: { action: `ADMIN_ENTITY_DELETED:USER:${u.id}` } })).toBe(1);
});
test('financial history, wallet value and administrator accounts block deletion', async () => {
  const u = await user();
  await prisma.wallet.create({ data: { userId: u.id, balance: 12, rewardPoints: 0 } });
  let p = await request(app)
    .post(path('USER', u.id, 'preview'))
    .set(auth());
  expect(p.body.data.canDelete).toBe(false);
  expect(p.body.data.ticket).toBeNull();
  await prisma.wallet.update({ where: { userId: u.id }, data: { balance: 0 } });
  await prisma.user.update({ where: { id: u.id }, data: { role: 'ADMIN' } });
  p = await request(app)
    .post(path('USER', u.id, 'preview'))
    .set(auth());
  expect(p.body.data.canDelete).toBe(false);
});
test('empty trips can be deleted but payment orders and other travellers prevent it', async () => {
  const owner = await user();
  const traveller = await user();
  const trip = await prisma.trip.create({
    data: {
      creatorId: owner.id,
      name: 'Delete fixture',
      description: '',
      cities: ['Jaipur'],
      startDate: new Date(),
      endDate: new Date(),
      durationDays: 1,
      budget: 100,
      availableSeats: 2,
      totalSeats: 2,
      meetingPoint: 'Station',
      languages: [],
    },
  });
  let p = await prisma.$transaction((tx) => deletionPreview(tx, 'TRIP', trip.id));
  expect(p.canDelete).toBe(true);
  const jr = await prisma.joinRequest.create({ data: { tripId: trip.id, userId: traveller.id, status: 'REJECTED' } });
  await prisma.tripPaymentOrder.create({
    data: {
      joinRequestId: jr.id,
      userId: traveller.id,
      amount: 100,
      gateway: 'RAZORPAY',
      status: 'REFUNDED',
      idempotencyKey: randomUUID(),
    },
  });
  p = await prisma.$transaction((tx) => deletionPreview(tx, 'TRIP', trip.id));
  expect(p.canDelete).toBe(false);
  const booking = await prisma.$transaction((tx) => deletionPreview(tx, 'TRIP_BOOKING', jr.id));
  expect(booking.canDelete).toBe(false);
});
test('tickets are short lived and bound to the admin session', async () => {
  const u = await user();
  const p = await prisma.$transaction((tx) => deletionPreview(tx, 'USER', u.id));
  const ticket = deletionTicket(p, 'session-one');
  expect(() => readDeletionTicket(ticket, 'session-two', 'USER', u.id)).toThrow();
  const decoded = jwt.decode(ticket) as jwt.JwtPayload;
  const claims = { type: decoded.type, id: decoded.id, fingerprint: decoded.fingerprint, session: decoded.session };
  const expired = jwt.sign(claims, portalDeletionKey(), { audience: 'admin-deletion', expiresIn: -1, jwtid: randomUUID() });
  expect(() => readDeletionTicket(expired, 'session-one', 'USER', u.id)).toThrow();
  const forged = jwt.sign(claims, portalMediaVersion(), { audience: 'admin-deletion', expiresIn: 300, jwtid: randomUUID() });
  expect(() => readDeletionTicket(forged, 'session-one', 'USER', u.id)).toThrow();
});
test('deletes empty listings and content without deleting their owner', async () => {
  const owner = await user();
  const trip = await prisma.trip.create({
    data: {
      creatorId: owner.id,
      name: 'Empty trip',
      description: '',
      cities: ['Jaipur'],
      startDate: new Date(),
      endDate: new Date(),
      durationDays: 1,
      budget: 0,
      availableSeats: 1,
      totalSeats: 1,
      meetingPoint: 'Station',
      languages: [],
    },
  });
  const guide = await prisma.guideProfile.create({
    data: {
      userId: owner.id,
      experienceYears: 1,
      expertisePlaces: ['Jaipur'],
      languagesSpoken: ['English'],
      hourlyRate: 0,
      dailyRate: 0,
      availability: {},
    },
  });
  const story = await prisma.travelStory.create({
    data: {
      userId: owner.id,
      authorName: 'Synthetic',
      title: 'Deletion test story',
      content: 'Synthetic',
      location: 'Jaipur',
    },
  });
  const destination = await prisma.destination.create({
    data: { name: 'Delete fixture destination', tags: '', image: 'https://example.com/test.png' },
  });
  const targets: Array<[DeletionType, string]> = [
    ['TRIP', trip.id],
    ['GUIDE', guide.id],
    ['STORY', story.id],
    ['DESTINATION', destination.id],
  ];
  for (const [type, id] of targets) {
    const p = await prisma.$transaction((tx) => deletionPreview(tx, type, id));
    expect(p.canDelete).toBe(true);
    await prisma.$transaction((tx) => deleteReviewedEntity(tx, type, id, p.fingerprint, randomUUID(), 'portal-owner'), {
      isolationLevel: 'Serializable',
    });
    await expect(prisma.$transaction((tx) => deletionPreview(tx, type, id))).rejects.toThrow('no longer exists');
  }
  expect(await prisma.user.count({ where: { id: owner.id } })).toBe(1);
});
