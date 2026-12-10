import request from 'supertest';
import { randomUUID } from 'crypto';
import app from '../src/app';
import prisma from '../src/services/db';
import { uniqueTestPhone } from './test-phone';
import { guidePlaceId } from '../src/services/guide-places';
import { canReceiveDemoEvent } from '../src/services/demo-visibility';
const users: string[] = [];
let index = 0;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
async function account() {
  const r = await request(app)
    .post('/api/v1/auth/register')
    .send({
      termsAccepted: true,
      name: 'Synthetic Guide Workflow',
      email: `${randomUUID()}@guide-flow.test`,
      phoneNumber: uniqueTestPhone(),
      password: 'Synthetic-Guide-Flow-123!',
    });
  expect(r.status).toBe(201);
  users.push(r.body.data.user.id);
  return { id: r.body.data.user.id as string, token: r.body.data.token as string };
}
async function fixture(city = 'Jaipur') {
  const owner = await account(),
    guideUser = await account(),
    outsider = await account();
  const guide = await prisma.guideProfile.create({
    data: {
      userId: guideUser.id,
      experienceYears: 2,
      expertisePlaces: [city],
      languagesSpoken: ['English'],
      hourlyRate: 100,
      dailyRate: 500,
      availability: {},
      identitySubmittedAt: new Date(),
      verifiedStatus: 'VERIFIED',
    },
  });
  const start = new Date(Date.now() + (40 + index++ * 10) * 86_400_000),
    end = new Date(start.getTime() + 4 * 86_400_000);
  const trip = await prisma.trip.create({
    data: {
      creatorId: owner.id,
      name: 'Workflow fixture',
      description: 'Synthetic',
      cities: [city],
      startDate: start,
      endDate: end,
      durationDays: 4,
      budget: 0,
      totalSeats: 3,
      availableSeats: 3,
      meetingPoint: 'Station',
      languages: [],
      timeline: { create: { order: 0, city, stayDays: 2, latitude: 26.9124, longitude: 75.7873 } },
    },
    include: { timeline: true },
  });
  const path = `/api/v1/trips/${trip.id}/timeline/${trip.timeline[0]!.id}/guide`;
  const send = () => request(app).post(path).set(auth(owner.token)).send({ guideProfileId: guide.id, amount: 1000 });
  return { owner, guideUser, outsider, guide, trip, path, send };
}
beforeAll(() => {
  const db = new URL(process.env.DATABASE_URL!);
  if (!(
    (db.hostname === '127.0.0.1' && db.port === '55439') ||
    (process.env.CI === 'true' &&
      db.hostname === 'localhost' &&
      db.port === '5432' &&
      db.pathname === '/travelstar_test')
  ))
    throw Error('Guide workflow tests require isolated database.');
});
afterAll(async () => {
  const guides = await prisma.guideProfile.findMany({ where: { userId: { in: users } }, select: { id: true } });
  await prisma.demoEntity.deleteMany({ where: { entityType: 'GUIDE', entityId: { in: guides.map(row => row.id) } } });
  await prisma.booking.deleteMany({ where: { OR: [{ userId: { in: users } }, { guide: { userId: { in: users } } }] } });
  await prisma.chatRoom.deleteMany({ where: { trip: { creatorId: { in: users } } } });
  await prisma.trip.deleteMany({ where: { creatorId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});
test('a request is private pending consent; only the selected guide can accept the reviewed fee and dates', async () => {
  const f = await fixture();
  const sent = await f.send();
  expect(sent.status).toBe(201);
  expect(sent.body.data.status).toBe('PENDING');
  expect(Number(sent.body.data.offeredAmount)).toBe(1000);
  const publicTrip = await request(app).get(`/api/v1/trips/${f.trip.id}`);
  expect(publicTrip.body.data.timeline[0].assignedGuides).toEqual([]);
  const endpoint = `/api/v1/guides/assignments/${sent.body.data.id}/decision`;
  expect(
    (
      await request(app)
        .post(endpoint)
        .set(auth(f.outsider.token))
        .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })
    ).status,
  ).toBe(404);
  expect(
    (
      await request(app)
        .post(endpoint)
        .set(auth(f.guideUser.token))
        .send({ revision: randomUUID(), decision: 'ACCEPTED' })
    ).status,
  ).toBe(409);
  const accepted = await request(app)
    .post(endpoint)
    .set(auth(f.guideUser.token))
    .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' });
  expect(accepted.status).toBe(200);
  const after = await request(app).get(`/api/v1/trips/${f.trip.id}`);
  expect(after.body.data.timeline[0].assignedGuides[0].status).toBe('ACCEPTED');
  expect(after.body.data.timeline[0].assignedGuides[0].amount).toBeUndefined();
  expect(await prisma.notification.count({ where: { userId: f.owner.id, title: 'Guide request accepted' } })).toBe(1);
});
test('only one overlapping request can be accepted, including concurrent responses', async () => {
  const f = await fixture();
  const first = await f.send();
  const secondTrip = await prisma.trip.create({
    data: {
      creatorId: f.owner.id,
      name: 'Overlapping fixture',
      description: '',
      cities: ['Jaipur'],
      startDate: f.trip.startDate,
      endDate: f.trip.endDate,
      durationDays: 4,
      budget: 0,
      totalSeats: 3,
      availableSeats: 3,
      meetingPoint: 'Station',
      languages: [],
      timeline: { create: { order: 0, city: 'Jaipur', stayDays: 2 } },
    },
    include: { timeline: true },
  });
  const second = await request(app)
    .post(`/api/v1/trips/${secondTrip.id}/timeline/${secondTrip.timeline[0]!.id}/guide`)
    .set(auth(f.owner.token))
    .send({ guideProfileId: f.guide.id });
  expect(second.status).toBe(201);
  const results = await Promise.all(
    [first, second].map((row) =>
      request(app)
        .post(`/api/v1/guides/assignments/${row.body.data.id}/decision`)
        .set(auth(f.guideUser.token))
        .send({ revision: row.body.data.revision, decision: 'ACCEPTED' }),
    ),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await prisma.tripTimelineStopGuide.count({ where: { guideProfileId: f.guide.id, status: 'ACCEPTED' } })).toBe(
    1,
  );
});
test('coverage edits invalidate future consent and cannot revive an old request', async () => {
  const f = await fixture();
  const sent = await f.send();
  const endpoint = `/api/v1/guides/assignments/${sent.body.data.id}/decision`;
  expect(
    (
      await request(app)
        .put('/api/v1/guides/profile/places')
        .set(auth(f.guideUser.token))
        .send({ places: ['Udaipur'] })
    ).status,
  ).toBe(200);
  expect((await prisma.tripTimelineStopGuide.findUnique({ where: { id: sent.body.data.id } }))?.status).toBe(
    'NEEDS_REVIEW',
  );
  expect(
    (
      await request(app)
        .post(endpoint)
        .set(auth(f.guideUser.token))
        .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })
    ).status,
  ).toBe(409);
  expect((await f.send()).status).toBe(409);
  expect(
    (
      await request(app)
        .put('/api/v1/guides/profile/places')
        .set(auth(f.guideUser.token))
        .send({ places: ['Jaipur'] })
    ).status,
  ).toBe(200);
  expect((await prisma.tripTimelineStopGuide.findUnique({ where: { id: sent.body.data.id } }))?.status).toBe(
    'NEEDS_REVIEW',
  );
  const fresh = await f.send();
  expect(fresh.status).toBe(201);
  expect(fresh.body.data.revision).not.toBe(sent.body.data.revision);
});
test('trip location edits are revalidated before the assignment is displayed', async () => {
  const f = await fixture();
  const sent = await f.send();
  await request(app)
    .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
    .set(auth(f.guideUser.token))
    .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' });
  await prisma.tripTimelineStop.update({ where: { id: f.trip.timeline[0]!.id }, data: { city: 'Kolkata' } });
  const viewed = await request(app).get(`/api/v1/trips/${f.trip.id}`);
  expect(viewed.body.data.timeline[0].assignedGuides).toEqual([]);
  expect((await prisma.tripTimelineStopGuide.findUnique({ where: { id: sent.body.data.id } }))?.status).toBe(
    'NEEDS_REVIEW',
  );
});
test('organizer cancellation prevents a stale guide acceptance', async () => {
  const f = await fixture();
  const sent = await f.send();
  expect((await request(app).delete(`${f.path}/${f.guide.id}`).set(auth(f.owner.token))).status).toBe(200);
  expect(
    (
      await request(app)
        .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
        .set(auth(f.guideUser.token))
        .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })
    ).status,
  ).toBe(409);
});
test('known aliases use the same stable place ID without fuzzy matching', () => {
  expect(guidePlaceId('Bangalore')).toBe(guidePlaceId('Bengaluru'));
  expect(guidePlaceId('Gurgaon')).toBe(guidePlaceId('Gurugram'));
  expect(guidePlaceId('Jaipur Road')).not.toBe(guidePlaceId('Jaipur'));
});
test('confirmed bookings prevent acceptance and accepted assignments prevent new package bookings', async () => {
  const f = await fixture();
  const sent = await f.send();
  const blocker = await prisma.booking.create({
    data: {
      userId: f.outsider.id,
      type: 'GUIDE',
      guideProfileId: f.guide.id,
      travelDate: f.trip.startDate,
      endDate: f.trip.endDate,
      amount: 200,
      status: 'CONFIRMED',
    },
  });
  const decide = () =>
    request(app)
      .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
      .set(auth(f.guideUser.token))
      .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' });
  expect((await decide()).status).toBe(409);
  await prisma.booking.update({ where: { id: blocker.id }, data: { status: 'CANCELLED' } });
  expect((await decide()).status).toBe(200);
  const pkg = await prisma.guidePackage.create({
    data: {
      guideProfileId: f.guide.id,
      title: 'Synthetic package',
      description: '',
      price: 500,
      durationDays: 1,
      citiesIncluded: ['Jaipur'],
    },
  });
  expect(
    (
      await request(app)
        .post('/api/v1/bookings')
        .set(auth(f.outsider.token))
        .send({ packageId: pkg.id, travelDate: f.trip.startDate.toISOString() })
    ).status,
  ).toBe(409);
});
test('declined requests remain unassigned and the guide can see their own decision', async () => {
  const f = await fixture();
  const sent = await f.send();
  const decision = await request(app)
    .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
    .set(auth(f.guideUser.token))
    .send({ revision: sent.body.data.revision, decision: 'DECLINED' });
  expect(decision.status).toBe(200);
  const incoming = await request(app).get('/api/v1/guides/assignments').set(auth(f.guideUser.token));
  expect(incoming.body.data.find((row: { id: string }) => row.id === sent.body.data.id).status).toBe('DECLINED');
});
test('guide Demo restrictions hide related assignment notifications and counts until explicitly authorized', async () => {
  const f = await fixture(); const sent = await f.send();
  await request(app).post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`).set(auth(f.guideUser.token)).send({ revision: sent.body.data.revision, decision: 'ACCEPTED' });
  const notice = await prisma.notification.findFirstOrThrow({ where: { userId: f.owner.id, guideAssignmentId: sent.body.data.id } });
  await prisma.demoEntity.create({ data: { entityType: 'GUIDE', entityId: f.guide.id, createdBy: 'portal-owner' } });
  const hidden = await request(app).get('/api/v1/notifications').set(auth(f.owner.token));
  expect(hidden.body.data.some((row: { id: string }) => row.id === notice.id)).toBe(false);
  const count = await request(app).get('/api/v1/notifications/unread-count').set(auth(f.owner.token));
  expect(count.body.data.ids).not.toContain(notice.id);
  expect(await canReceiveDemoEvent(f.owner.id, { guideAssignmentId: sent.body.data.id })).toBe(false);
  await prisma.demoEntityAccess.create({ data: { entityType: 'GUIDE', entityId: f.guide.id, userId: f.owner.id, grantedBy: 'portal-owner' } });
  expect(await canReceiveDemoEvent(f.owner.id, { guideAssignmentId: sent.body.data.id })).toBe(true);
  const allowed = await request(app).get('/api/v1/notifications').set(auth(f.owner.token));
  expect(allowed.body.data.some((row: { id: string }) => row.id === notice.id)).toBe(true);
  await prisma.demoEntityAccess.deleteMany({ where: { entityType: 'GUIDE', entityId: f.guide.id, userId: f.owner.id } });
  expect(await canReceiveDemoEvent(f.owner.id, { guideAssignmentId: sent.body.data.id })).toBe(false);
});
test('expanding a guide service list preserves an accepted assignment that is still covered', async () => {
  const f = await fixture(); const sent = await f.send();
  expect((await request(app).post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`).set(auth(f.guideUser.token)).send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })).status).toBe(200);
  expect((await request(app).put('/api/v1/guides/profile/places').set(auth(f.guideUser.token)).send({ places: ['Jaipur', 'Bengaluru'] })).status).toBe(200);
  expect((await prisma.tripTimelineStopGuide.findUnique({ where: { id: sent.body.data.id } }))?.status).toBe('ACCEPTED');
});
test('fee offers cannot silently round fractions of a paisa', async () => {
  const f = await fixture();
  expect((await request(app).post(f.path).set(auth(f.owner.token)).send({ guideProfileId: f.guide.id, amount: 1.234 })).status).toBe(400);
  expect(await prisma.tripTimelineStopGuide.count({ where: { guideProfileId: f.guide.id } })).toBe(0);
});
