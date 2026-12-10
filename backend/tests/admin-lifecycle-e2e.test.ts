import request from 'supertest';
import { randomUUID } from 'crypto';
import app from '../src/app';
import prisma from '../src/services/db';
import { env } from '../src/config/env';
import { hashPassword } from '../src/services/password';
import { issuePortalAdminToken } from '../src/services/admin-portal-session';
import { applyLifecycle, lifecyclePreview, type LifecycleType } from '../src/services/admin-lifecycle';
import { uniqueTestPhone } from './test-phone';
import { socketAuthMiddleware } from '../src/lib/socket-auth';
import type { Socket } from 'socket.io';
const password = 'Synthetic-Admin-Lifecycle-123!';
const ids: string[] = [];
const oldUsername = env.ADMIN_PORTAL_USERNAME,
  oldHash = env.ADMIN_PORTAL_PASSWORD_HASH;
let admin: string;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
async function account() {
  const phone = uniqueTestPhone();
  const r = await request(app)
    .post('/api/v1/auth/register')
    .send({
      termsAccepted: true,
      name: 'Synthetic Lifecycle',
      email: `${randomUUID()}@lifecycle.test`,
      phoneNumber: phone,
      password,
    });
  expect(r.status).toBe(201);
  ids.push(r.body.data.user.id);
  return {
    id: r.body.data.user.id as string,
    token: r.body.data.token as string,
    refresh: r.body.data.refreshToken as string,
    phone,
  };
}
const endpoint = (type: string, id: string, action: string) =>
  `/api/v1/payouts/admin/delete/lifecycle/${type}/${id}/${action}`;
async function lifecycle(type: LifecycleType, id: string) {
  const preview = await prisma.$transaction((tx) => lifecyclePreview(tx, type, id));
  return prisma.$transaction((tx) => applyLifecycle(tx, type, id, preview.fingerprint, 'portal-owner'), {
    isolationLevel: 'ReadCommitted',
  });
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
    throw Error('Lifecycle tests require isolated database.');
  env.ADMIN_PORTAL_USERNAME = 'lifecycle-owner';
  env.ADMIN_PORTAL_PASSWORD_HASH = await hashPassword(password);
  admin = issuePortalAdminToken();
});
afterAll(async () => {
  await prisma.booking.deleteMany({ where: { OR: [{ userId: { in: ids } }, { guide: { userId: { in: ids } } }] } });
  await prisma.trip.deleteMany({ where: { creatorId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  env.ADMIN_PORTAL_USERNAME = oldUsername;
  env.ADMIN_PORTAL_PASSWORD_HASH = oldHash;
  await prisma.$disconnect();
});
test('suspension requires owner review and password, revokes sessions and remains separate from deletion', async () => {
  const user = await account();
  expect(
    (
      await request(app)
        .post(endpoint('USER', user.id, 'preview'))
        .set(auth(user.token))
    ).status,
  ).toBe(403);
  const review = await request(app)
    .post(endpoint('USER', user.id, 'preview'))
    .set(auth(admin));
  expect(review.status).toBe(200);
  expect(review.body.data.confirmation).toBe(`SUSPEND ${user.id}`);
  const data = { ticket: review.body.data.ticket, confirmation: review.body.data.confirmation, password };
  expect(
    (
      await request(app)
        .post(endpoint('USER', user.id, 'confirm'))
        .set(auth(admin))
        .send({ ...data, password: 'wrong' })
    ).status,
  ).toBe(401);
  expect(
    (
      await request(app)
        .post(endpoint('USER', user.id, 'confirm'))
        .set(auth(admin))
        .send(data)
    ).status,
  ).toBe(200);
  expect((await request(app).get('/api/v1/auth/profile').set(auth(user.token))).status).toBe(403);
  expect((await request(app).post('/api/v1/auth/login').send({ phoneNumber: user.phone, password })).status).toBe(403);
  expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: user.refresh })).status).toBe(401);
  expect(await prisma.user.count({ where: { id: user.id } })).toBe(1);
  const restore = await request(app)
    .post(endpoint('USER', user.id, 'preview'))
    .set(auth(admin));
  expect(
    (
      await request(app)
        .post(endpoint('USER', user.id, 'confirm'))
        .set(auth(admin))
        .send({ ticket: restore.body.data.ticket, confirmation: restore.body.data.confirmation, password })
    ).status,
  ).toBe(200);
  expect((await request(app).get('/api/v1/auth/profile').set(auth(user.token))).status).toBe(401);
  const login = await request(app).post('/api/v1/auth/login').send({ phoneNumber: user.phone, password });
  expect(login.status).toBe(200);
  expect((await request(app).get('/api/v1/auth/profile').set(auth(login.body.data.token))).status).toBe(200);
  const handshake = (token:string) => new Promise<Error | undefined>(resolve => socketAuthMiddleware({ handshake:{auth:{token}},data:{} } as unknown as Socket,resolve));
  expect(await handshake(user.token)).toBeInstanceOf(Error);
  expect(await handshake(login.body.data.token)).toBeUndefined();
});
test('archiving removes a trip from discovery but retains paid history and existing participant access', async () => {
  const owner = await account(),
    traveller = await account();
  const trip = await prisma.trip.create({
    data: {
      creatorId: owner.id,
      name: 'Archived history fixture',
      description: '',
      cities: ['Jaipur'],
      startDate: new Date(Date.now() + 30 * 86_400_000),
      endDate: new Date(Date.now() + 35 * 86_400_000),
      durationDays: 5,
      budget: 100,
      availableSeats: 3,
      totalSeats: 3,
      meetingPoint: 'Station',
      languages: [],
    },
  });
  const jr = await prisma.joinRequest.create({ data: { tripId: trip.id, userId: traveller.id, status: 'REJECTED' } });
  const order = await prisma.tripPaymentOrder.create({
    data: {
      userId: traveller.id,
      joinRequestId: jr.id,
      amount: 100,
      gateway: 'RAZORPAY',
      status: 'REFUNDED',
      idempotencyKey: randomUUID(),
    },
  });
  await lifecycle('TRIP', trip.id);
  expect((await request(app).get(`/api/v1/trips/${trip.id}`)).status).toBe(404);
  expect((await request(app).get(`/api/v1/trips/${trip.id}`).set(auth(traveller.token))).status).toBe(200);
  expect(await prisma.tripPaymentOrder.count({ where: { id: order.id } })).toBe(1);
  expect(
    (await request(app).get(`/api/v1/trips?search=${trip.id}`)).body.data.some(
      (row: { id: string }) => row.id === trip.id,
    ),
  ).toBe(false);
  await lifecycle('TRIP', trip.id);
  expect((await request(app).get(`/api/v1/trips/${trip.id}`)).status).toBe(200);
  expect(await prisma.tripPaymentOrder.count({ where: { id: order.id } })).toBe(1);
});
test('active guide work blocks archival; archived guides cannot receive new bookings', async () => {
  const owner = await account(),
    buyer = await account();
  const guide = await prisma.guideProfile.create({
    data: {
      userId: owner.id,
      experienceYears: 2,
      expertisePlaces: ['Jaipur'],
      languagesSpoken: ['English'],
      hourlyRate: 100,
      dailyRate: 500,
      availability: {},
      verifiedStatus: 'VERIFIED',
      identitySubmittedAt: new Date(),
    },
  });
  const pkg = await prisma.guidePackage.create({
    data: {
      guideProfileId: guide.id,
      title: 'Archive package fixture',
      description: '',
      price: 500,
      durationDays: 1,
      citiesIncluded: ['Jaipur'],
    },
  });
  const date = new Date(Date.now() + 30 * 86_400_000);
  const booking = await prisma.booking.create({
    data: {
      userId: buyer.id,
      guideProfileId: guide.id,
      type: 'GUIDE',
      amount: 500,
      travelDate: date,
      status: 'CONFIRMED',
    },
  });
  expect((await prisma.$transaction((tx) => lifecyclePreview(tx, 'GUIDE', guide.id))).canDelete).toBe(false);
  await prisma.booking.update({ where: { id: booking.id }, data: { status: 'CANCELLED' } });
  await lifecycle('GUIDE', guide.id);
  const result = await request(app)
    .post('/api/v1/bookings')
    .set(auth(buyer.token))
    .send({ packageId: pkg.id, travelDate: date.toISOString() });
  expect(result.status).toBe(409);
  expect(await prisma.booking.count({ where: { id: booking.id } })).toBe(1);
  await lifecycle('GUIDE', guide.id);
  expect(
    (
      await request(app)
        .post('/api/v1/bookings')
        .set(auth(buyer.token))
        .send({ packageId: pkg.id, travelDate: date.toISOString() })
    ).status,
  ).toBe(201);
});
