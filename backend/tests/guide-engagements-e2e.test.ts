import request from 'supertest';
import { createServer } from 'node:http';
import { io as connect, type Socket } from 'socket.io-client';
import { createSocketServer } from '../src/socket-server';
import { env } from '../src/config/env';
import { randomUUID } from 'crypto';
import app from '../src/app';
import prisma from '../src/services/db';
import { uniqueTestPhone } from './test-phone';
import { guidePlaceId } from '../src/services/guide-places';
import { canReceiveDemoEvent } from '../src/services/demo-visibility';
import { releaseSeatAndLeave } from '../src/services/trip-membership';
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
  await prisma.demoEntity.deleteMany({ where: { entityType: 'GUIDE', entityId: { in: guides.map((row) => row.id) } } });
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
  const f = await fixture();
  const sent = await f.send();
  await request(app)
    .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
    .set(auth(f.guideUser.token))
    .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' });
  const notice = await prisma.notification.findFirstOrThrow({
    where: { userId: f.owner.id, guideAssignmentId: sent.body.data.id },
  });
  await prisma.demoEntity.create({ data: { entityType: 'GUIDE', entityId: f.guide.id, createdBy: 'portal-owner' } });
  const hidden = await request(app).get('/api/v1/notifications').set(auth(f.owner.token));
  expect(hidden.body.data.some((row: { id: string }) => row.id === notice.id)).toBe(false);
  const count = await request(app).get('/api/v1/notifications/unread-count').set(auth(f.owner.token));
  expect(count.body.data.ids).not.toContain(notice.id);
  expect(await canReceiveDemoEvent(f.owner.id, { guideAssignmentId: sent.body.data.id })).toBe(false);
  await prisma.demoEntityAccess.create({
    data: { entityType: 'GUIDE', entityId: f.guide.id, userId: f.owner.id, grantedBy: 'portal-owner' },
  });
  expect(await canReceiveDemoEvent(f.owner.id, { guideAssignmentId: sent.body.data.id })).toBe(true);
  const allowed = await request(app).get('/api/v1/notifications').set(auth(f.owner.token));
  expect(allowed.body.data.some((row: { id: string }) => row.id === notice.id)).toBe(true);
  await prisma.demoEntityAccess.deleteMany({
    where: { entityType: 'GUIDE', entityId: f.guide.id, userId: f.owner.id },
  });
  expect(await canReceiveDemoEvent(f.owner.id, { guideAssignmentId: sent.body.data.id })).toBe(false);
});
test('expanding a guide service list preserves an accepted assignment that is still covered', async () => {
  const f = await fixture();
  const sent = await f.send();
  expect(
    (
      await request(app)
        .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
        .set(auth(f.guideUser.token))
        .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })
    ).status,
  ).toBe(200);
  expect(
    (
      await request(app)
        .put('/api/v1/guides/profile/places')
        .set(auth(f.guideUser.token))
        .send({ places: ['Jaipur', 'Bengaluru'] })
    ).status,
  ).toBe(200);
  expect((await prisma.tripTimelineStopGuide.findUnique({ where: { id: sent.body.data.id } }))?.status).toBe(
    'ACCEPTED',
  );
});
test('fee offers cannot silently round fractions of a paisa', async () => {
  const f = await fixture();
  expect(
    (await request(app).post(f.path).set(auth(f.owner.token)).send({ guideProfileId: f.guide.id, amount: 1.234 }))
      .status,
  ).toBe(400);
  expect(await prisma.tripTimelineStopGuide.count({ where: { guideProfileId: f.guide.id } })).toBe(0);
});

test('custom rates need organizer approval and add a Guide to the group without consuming seats', async () => {
  const f = await fixture(),
    sent = await f.send();
  const id = sent.body.data.id;
  const ratePath = `/api/v1/guides/assignments/${id}/rate`;
  const approvalPath = `/api/v1/guides/assignments/${id}/rate-decision`;
  const offer = { revision: sent.body.data.revision, amount: 1800.5 };
  expect((await request(app).post(ratePath).set(auth(f.outsider.token)).send(offer)).status).toBe(404);
  expect((await request(app).post(ratePath).set(auth(f.owner.token)).send(offer)).status).toBe(404);
  expect(
    (
      await request(app)
        .post(ratePath)
        .set(auth(f.guideUser.token))
        .send({ ...offer, amount: 1.234 })
    ).status,
  ).toBe(400);
  const custom = await request(app).post(ratePath).set(auth(f.guideUser.token)).send(offer);
  expect(custom.status).toBe(200);
  expect(custom.body.data.status).toBe('PENDING');
  expect(Number(custom.body.data.customAmount)).toBe(1800.5);
  expect((await prisma.guideProfile.findUniqueOrThrow({ where: { id: f.guide.id } })).dailyRate.toFixed(2)).toBe(
    '500.00',
  );
  expect(
    await prisma.chatRoomMember.count({ where: { userId: f.guideUser.id, chatRoom: { tripId: f.trip.id } } }),
  ).toBe(0);
  const decision = { revision: custom.body.data.revision, decision: 'ACCEPTED' };
  expect(
    (await request(app).post(`/api/v1/guides/assignments/${id}/decision`).set(auth(f.guideUser.token)).send(decision))
      .status,
  ).toBe(409);
  expect((await request(app).post(approvalPath).set(auth(f.guideUser.token)).send(decision)).status).toBe(404);
  expect((await request(app).post(approvalPath).set(auth(f.outsider.token)).send(decision)).status).toBe(404);
  expect(
    (
      await request(app)
        .post(approvalPath)
        .set(auth(f.owner.token))
        .send({ ...decision, revision: sent.body.data.revision })
    ).status,
  ).toBe(409);
  const accepted = await request(app).post(approvalPath).set(auth(f.owner.token)).send(decision);
  expect(accepted.status).toBe(200);
  expect(accepted.body.data.status).toBe('ACCEPTED');
  expect(Number(accepted.body.data.offeredAmount)).toBe(1800.5);
  expect((await request(app).post(approvalPath).set(auth(f.owner.token)).send(decision)).status).toBe(409);
  const trip = await prisma.trip.findUniqueOrThrow({ where: { id: f.trip.id }, include: { chatRoom: true } });
  expect(trip.availableSeats).toBe(3);
  expect(await prisma.tripMember.count({ where: { tripId: trip.id, userId: f.guideUser.id } })).toBe(0);
  const roomId = trip.chatRoom!.id;
  const roomForGuide = async () => {
    const inbox = await request(app).get('/api/v1/chats').set(auth(f.guideUser.token));
    expect(inbox.status).toBe(200);
    return inbox.body.data.find((room: { id: string }) => room.id === roomId);
  };
  expect((await roomForGuide()).unreadCount).toBe(1);
  const history = await request(app).get(`/api/v1/chats/${roomId}/messages`).set(auth(f.owner.token));
  expect(history.status).toBe(200);
  expect(history.body.data.filter((message: { content: string }) => message.content.endsWith('joined the group as a guide.'))).toHaveLength(1);
  expect((await request(app).post(`/api/v1/chats/${roomId}/read`).set(auth(f.guideUser.token)).send({})).status).toBe(200);
  expect((await roomForGuide()).unreadCount).toBe(0);
  const details = await request(app).get(`/api/v1/chats/${roomId}`).set(auth(f.guideUser.token));
  expect(details.status).toBe(200);
  expect(details.body.data.members.find((m: { id: string }) => m.id === f.guideUser.id).role).toBe('Guide');
  expect((await request(app).get(`/api/v1/chats/${roomId}`).set(auth(f.outsider.token))).status).toBe(403);
  const roster = await request(app)
    .get(`/api/v1/trips/${trip.id}/members?includeGuides=true`)
    .set(auth(f.guideUser.token));
  expect(roster.status).toBe(200);
  expect(roster.body.data.find((m: { userId: string }) => m.userId === f.guideUser.id).isGuide).toBe(true);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: f.guideUser.id } })).role).toBe('TOURIST');
  expect((await request(app).delete(`${f.path}/${f.guide.id}`).set(auth(f.owner.token))).status).toBe(200);
  expect((await request(app).get(`/api/v1/chats/${roomId}`).set(auth(f.guideUser.token))).status).toBe(403);
  expect((await request(app).get(`/api/v1/chats/${roomId}`).set(auth(f.owner.token))).status).toBe(200);
  expect(await prisma.chatRoomMember.count({ where: { chatRoomId: roomId, userId: f.guideUser.id } })).toBe(0);
});

test('custom rate edits reject stale organizer decisions and allow the organizer to decline', async () => {
  const f = await fixture(),
    sent = await f.send();
  const path = `/api/v1/guides/assignments/${sent.body.data.id}`;
  const first = await request(app)
    .post(path + '/rate')
    .set(auth(f.guideUser.token))
    .send({ revision: sent.body.data.revision, amount: 1200 });
  expect(first.status).toBe(200);
  const changed = await request(app)
    .post(path + '/rate')
    .set(auth(f.guideUser.token))
    .send({ revision: first.body.data.revision, amount: 1500 });
  expect(changed.status).toBe(200);
  expect(
    (
      await request(app)
        .post(path + '/rate-decision')
        .set(auth(f.owner.token))
        .send({ revision: first.body.data.revision, decision: 'ACCEPTED' })
    ).status,
  ).toBe(409);
  expect(
    (
      await request(app)
        .post(path + '/rate-decision')
        .set(auth(f.owner.token))
        .send({ revision: changed.body.data.revision, decision: 'DECLINED' })
    ).status,
  ).toBe(200);
  expect(
    await prisma.chatRoomMember.count({ where: { userId: f.guideUser.id, chatRoom: { tripId: f.trip.id } } }),
  ).toBe(0);
});

test('a normal paid member keeps group access after their guide assignment is cancelled', async () => {
  const f = await fixture(),
    sent = await f.send();
  expect(
    (
      await request(app)
        .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
        .set(auth(f.guideUser.token))
        .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })
    ).status,
  ).toBe(200);
  // Simulate an already-paid, independent traveller membership, not a free seat claim.
  await prisma.tripMember.create({ data: { tripId: f.trip.id, userId: f.guideUser.id } });
  const room = await prisma.chatRoom.findUniqueOrThrow({ where: { tripId: f.trip.id } });
  expect((await request(app).delete(`${f.path}/${f.guide.id}`).set(auth(f.owner.token))).status).toBe(200);
  const details = await request(app).get(`/api/v1/chats/${room.id}`).set(auth(f.guideUser.token));
  expect(details.status).toBe(200);
  expect(details.body.data.members.find((m: { id: string }) => m.id === f.guideUser.id).role).toBe('Member');
  expect(
    (
      await prisma.chatRoomMember.findUniqueOrThrow({
        where: { chatRoomId_userId: { chatRoomId: room.id, userId: f.guideUser.id } },
      })
    ).guideOnly,
  ).toBe(false);
});

test('identity or coverage revocation blocks guide-only group access immediately', async () => {
  const f = await fixture(),
    sent = await f.send();
  expect(
    (
      await request(app)
        .post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`)
        .set(auth(f.guideUser.token))
        .send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })
    ).status,
  ).toBe(200);
  const room = await prisma.chatRoom.findUniqueOrThrow({ where: { tripId: f.trip.id } });
  await prisma.guideProfile.update({ where: { id: f.guide.id }, data: { verifiedStatus: 'PENDING' } });
  expect((await request(app).get(`/api/v1/chats/${room.id}/messages`).set(auth(f.guideUser.token))).status).toBe(404);
  expect(await canReceiveDemoEvent(f.guideUser.id, { chatRoomId: room.id })).toBe(false);
  expect(
    (await request(app).get(`/api/v1/trips/${f.trip.id}/members?includeGuides=true`).set(auth(f.guideUser.token)))
      .status,
  ).toBe(403);
});

test('profile management cannot set verification or role and preserves the account normal role', async () => {
  const f = await fixture();
  const details = {
    experienceYears: 3,
    expertisePlaces: ['Jaipur', 'Delhi'],
    languagesSpoken: ['Hindi'],
    hourlyRate: 150,
    dailyRate: 750,
  };
  expect(
    (
      await request(app)
        .put('/api/v1/guides/profile')
        .set(auth(f.guideUser.token))
        .send({ ...details, verifiedStatus: 'VERIFIED', role: 'ADMIN' })
    ).status,
  ).toBe(400);
  const updated = await request(app).put('/api/v1/guides/profile').set(auth(f.guideUser.token)).send(details);
  expect(updated.status).toBe(200);
  expect(updated.body.data.dailyRate).toBe('750');
  const reloaded = await request(app).get('/api/v1/guides/profile').set(auth(f.guideUser.token));
  expect(reloaded.status).toBe(200);
  expect(reloaded.body.data.hourlyRate).toBe('150');
  expect(reloaded.body.data.dailyRate).toBe('750');
  expect((await prisma.user.findUniqueOrThrow({ where: { id: f.guideUser.id } })).role).toBe('TOURIST');
});

test('proposal chat is private, shared by both parties and follows trip Demo access on every request', async () => {
  const f = await fixture(), sent = await f.send();
  const chatPath = `/api/v1/guides/assignments/${sent.body.data.id}/chat`;
  expect((await request(app).post(chatPath).set(auth(f.outsider.token)).send({})).status).toBe(404);
  const chat = await request(app).post(chatPath).set(auth(f.guideUser.token)).send({});
  expect(chat.status).toBe(200);
  const roomId = chat.body.data.chatRoomId;
  const ownerChat = await request(app).post(chatPath).set(auth(f.owner.token)).send({});
  expect(ownerChat.body.data.chatRoomId).toBe(roomId);
  expect(await prisma.chatRoomMember.count({ where: { chatRoomId: roomId } })).toBe(2);
  expect((await request(app).get(`/api/v1/chats/${roomId}`).set(auth(f.outsider.token))).status).toBe(403);
  const notice = await prisma.notification.create({ data: { userId: f.guideUser.id, type: 'TRIP', title: 'Private guide proposal', content: 'Synthetic private proposal message', chatRoomId: roomId, time: 'Just now' } });
  await prisma.demoEntity.create({ data: { entityType: 'TRIP', entityId: f.trip.id, createdBy: 'portal-owner' } });
  expect((await request(app).get(`/api/v1/chats/${roomId}`).set(auth(f.guideUser.token))).status).toBe(404);
  expect((await request(app).post(chatPath).set(auth(f.guideUser.token)).send({})).status).toBe(404);
  expect(await canReceiveDemoEvent(f.guideUser.id, { chatRoomId: roomId })).toBe(false);
  const hidden = await request(app).get('/api/v1/notifications/unread-count').set(auth(f.guideUser.token));
  expect(hidden.body.data.ids).not.toContain(notice.id);
  await prisma.demoEntityAccess.create({ data: { entityType: 'TRIP', entityId: f.trip.id, userId: f.guideUser.id, grantedBy: 'portal-owner' } });
  expect((await request(app).get(`/api/v1/chats/${roomId}`).set(auth(f.guideUser.token))).status).toBe(200);
  expect(await canReceiveDemoEvent(f.guideUser.id, { chatRoomId: roomId })).toBe(true);
  await prisma.demoEntityAccess.deleteMany({ where: { entityType: 'TRIP', entityId: f.trip.id, userId: f.guideUser.id } });
  expect((await request(app).get(`/api/v1/chats/${roomId}/messages`).set(auth(f.guideUser.token))).status).toBe(404);
  await prisma.demoEntity.deleteMany({ where: { entityType: 'TRIP', entityId: f.trip.id } });
  await prisma.userBlock.create({ data: { blockerId: f.owner.id, blockedId: f.guideUser.id } });
  expect((await request(app).post(chatPath).set(auth(f.guideUser.token)).send({})).status).toBe(403);
});

test('guide proposal messages are unread for the separate organizer account, not the sender, and clear on read', async () => {
  const f = await fixture(), sent = await f.send();
  const opened = await request(app).post(`/api/v1/guides/assignments/${sent.body.data.id}/chat`).set(auth(f.guideUser.token)).send({});
  expect(opened.status).toBe(200);
  const roomId = opened.body.data.chatRoomId;
  const http = createServer(app);
  // Exercise actual WebSocket delivery with a single server. No Redis
  // adapter is needed, so test shutdown cannot race its subscriptions.
  const redisUrl = env.REDIS_URL;
  const io = (() => {
    try {
      env.REDIS_URL = undefined;
      return createSocketServer(http);
    } finally {
      env.REDIS_URL = redisUrl;
    }
  })();
  const clients: Socket[] = [];
  try {
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    const { port } = http.address() as { port: number };
    async function connectAccount(token: string) {
      const socket = connect(`http://127.0.0.1:${port}`, { auth: { token }, transports: ['websocket'], forceNew: true });
      clients.push(socket);
      await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
      return socket;
    }
    const [organizer, guide] = await Promise.all([connectAccount(f.owner.token), connectAccount(f.guideUser.token)]);
    const notice = new Promise<{ category: string; chatRoomId: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Organizer did not receive the guide chat alert')), 5000);
      organizer.once('notificationReceived', data => { clearTimeout(timer); resolve(data); });
    });
    guide.emit('sendMessage', { chatRoomId: roomId, content: 'Synthetic guide proposal reply' });
    expect(await notice).toMatchObject({ category: 'GUIDE_MESSAGE', chatRoomId: roomId });
  } finally {
    clients.forEach(client => client.disconnect());
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
  expect(await prisma.notification.count({ where: { userId: f.owner.id, chatRoomId: roomId, category: 'GUIDE_MESSAGE', unread: true } })).toBe(1);
  expect(await prisma.notification.count({ where: { userId: f.guideUser.id, chatRoomId: roomId, category: 'GUIDE_MESSAGE' } })).toBe(0);
  const recipient = await request(app).get('/api/v1/chats').set(auth(f.owner.token));
  const sender = await request(app).get('/api/v1/chats').set(auth(f.guideUser.token));
  expect(recipient.status).toBe(200);
  expect(sender.status).toBe(200);
  const room = recipient.body.data.find((r: { id: string }) => r.id === roomId);
  expect(room.unreadCount).toBe(1);
  expect(room.isMyOrganizerInquiry).toBe(false);
  expect(sender.body.data.find((r: { id: string }) => r.id === roomId).unreadCount).toBe(0);
  expect((await request(app).post(`/api/v1/chats/${roomId}/read`).set(auth(f.owner.token)).send({})).status).toBe(200);
  const read = await request(app).get('/api/v1/chats').set(auth(f.owner.token));
  expect(read.body.data.find((r: { id: string }) => r.id === roomId).unreadCount).toBe(0);
  expect(await prisma.notification.count({ where: { userId: f.owner.id, chatRoomId: roomId, category: 'GUIDE_MESSAGE', unread: true } })).toBe(0);
});

test('cancelling an independent traveller booking preserves accepted guide access and returns only the traveller seat', async () => {
  const f = await fixture(), sent = await f.send();
  expect((await request(app).post(`/api/v1/guides/assignments/${sent.body.data.id}/decision`).set(auth(f.guideUser.token)).send({ revision: sent.body.data.revision, decision: 'ACCEPTED' })).status).toBe(200);
  const join = await prisma.joinRequest.create({ data: { tripId: f.trip.id, userId: f.guideUser.id, status: 'CONFIRMED' } });
  await prisma.tripMember.create({ data: { tripId: f.trip.id, userId: f.guideUser.id } });
  await prisma.trip.update({ where: { id: f.trip.id }, data: { availableSeats: 2 } });
  const result = await releaseSeatAndLeave(join.id, 'CANCELLED');
  expect(result.ok).toBe(true);
  expect((await prisma.trip.findUniqueOrThrow({ where: { id: f.trip.id } })).availableSeats).toBe(3);
  expect(await prisma.tripMember.count({ where: { tripId: f.trip.id, userId: f.guideUser.id } })).toBe(0);
  const room = await prisma.chatRoom.findUniqueOrThrow({ where: { tripId: f.trip.id } });
  const details = await request(app).get(`/api/v1/chats/${room.id}`).set(auth(f.guideUser.token));
  expect(details.status).toBe(200);
  expect(details.body.data.members.find((m: { id: string }) => m.id === f.guideUser.id).role).toBe('Guide');
});
