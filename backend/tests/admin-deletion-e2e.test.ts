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
import { canReadMedia, issueMediaTicket } from '../src/services/media-access';

const password = 'Synthetic-Admin-Delete-123!';
const oldUsername = env.ADMIN_PORTAL_USERNAME;
const oldHash = env.ADMIN_PORTAL_PASSWORD_HASH;
const oldMediaBase = env.OBJECT_STORAGE_PUBLIC_URL_BASE;
const mediaSources: string[] = [];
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
  await prisma.deletedGuideMedia.deleteMany({ where: { source: { in: mediaSources } } });
  await prisma.deletedGuideBookingLedger.deleteMany({ where: { customerId: { in: ids } } });
  await prisma.booking.deleteMany({ where: { OR: [{ userId: { in: ids } }, { guide: { userId: { in: ids } } }] } });
  await prisma.chatRoom.deleteMany({ where: { trip: { creatorId: { in: ids } } } });
  await prisma.trip.deleteMany({ where: { creatorId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  env.ADMIN_PORTAL_USERNAME = oldUsername;
  env.ADMIN_PORTAL_PASSWORD_HASH = oldHash;
  env.OBJECT_STORAGE_PUBLIC_URL_BASE = oldMediaBase;
  await prisma.$disconnect();
});

test('the owner can delete an engaged guide and remove their guide history while preserving unrelated activity', async () => {
  const organizerId = ids[0]!;
  const guideUser = await user();
  env.OBJECT_STORAGE_PUBLIC_URL_BASE = 'https://guide-deletion-media.invalid';
  const mediaBase = `${env.OBJECT_STORAGE_PUBLIC_URL_BASE}/guide-media/${guideUser.id}`;
  const guideVideo = `${mediaBase}/${randomUUID()}.mp4`;
  const sharedPhoto = `${mediaBase}/${randomUUID()}.jpg`;
  mediaSources.push(guideVideo, sharedPhoto);
  const guide = await prisma.guideProfile.create({ data: {
    userId: guideUser.id, experienceYears: 3, expertisePlaces: ['Jaipur'], languagesSpoken: ['English'],
    hourlyRate: 500, dailyRate: 2500, availability: {}, identitySubmittedAt: new Date(), verifiedStatus: 'VERIFIED',
    identityVerification: { create: {
      documentType: 'AADHAAR', numberLastFour: '8421', payloadEncrypted: 'synthetic',
      consentVersion: 'test', consentedAt: new Date(), purgeAfter: new Date(Date.now() + 86_400_000),
    } },
    packages: { create: { title: 'Day tour', description: '', price: 500, durationDays: 1, citiesIncluded: ['Jaipur'] } },
    reels: { create: { videoUrl: guideVideo, thumbnailUrl: sharedPhoto } },
  } });
  const tripData = {
    creatorId: organizerId, name: 'Guide removal trip', description: '', cities: ['Jaipur'],
    startDate: new Date(Date.now() + 86_400_000), endDate: new Date(Date.now() + 172_800_000),
    durationDays: 2, budget: 0, availableSeats: 3, totalSeats: 3, meetingPoint: 'Station', languages: [],
  };
  const trip = await prisma.trip.create({ data: { ...tripData, timeline: { create: { order: 0, city: 'Jaipur' } } }, include: { timeline: true } });
  const separateTrip = await prisma.trip.create({ data: { ...tripData, name: 'Independent traveler trip', coverImage: sharedPhoto } });
  expect(await canReadMedia(guideVideo, guideUser.id)).toBe(true);
  const mediaTicket = issueMediaTicket(guideVideo, guideUser.id);
  const assignment = await prisma.tripTimelineStopGuide.create({ data: {
    guideProfileId: guide.id, tripTimelineStopId: trip.timeline[0]!.id, status: 'ACCEPTED',
  } });
  const proposal = await prisma.chatRoom.create({ data: {
    guideAssignmentId: assignment.id,
    members: { create: [{ userId: guideUser.id }, { userId: organizerId }] },
  } });
  const group = await prisma.chatRoom.create({ data: {
    tripId: trip.id, isGroup: true,
    members: { create: [{ userId: guideUser.id, guideOnly: true }, { userId: organizerId }] },
  } });
  const separateGroup = await prisma.chatRoom.create({ data: {
    tripId: separateTrip.id, isGroup: true, members: { create: [{ userId: guideUser.id }, { userId: organizerId }] },
  } });
  await prisma.tripMember.create({ data: { tripId: separateTrip.id, userId: guideUser.id } });
  const asset = await prisma.chatAttachment.create({ data: {
    chatRoomId: group.id, ownerId: guideUser.id, bytes: Buffer.from([1]), contentType: 'image/png', attachedAt: new Date(),
  } });
  const guideMessage = await prisma.message.create({ data: {
    chatRoomId: group.id, senderId: guideUser.id, mediaType: 'IMAGE', mediaUrl: `chat-private:${asset.id}`,
  } });
  const privateMessage = await prisma.message.create({ data: {
    chatRoomId: proposal.id, senderId: organizerId, content: 'Guide proposal history',
  } });
  const join = await prisma.message.create({ data: {
    chatRoomId: group.id, senderId: organizerId, subjectUserId: guideUser.id,
    isSystem: true, unreadForSubject: true, content: 'Delete Test joined the group as a guide.',
  } });
  const remainingMessages = await prisma.message.createManyAndReturn({ data: [
    { chatRoomId: group.id, senderId: organizerId, content: 'Regular group message' },
    { chatRoomId: separateGroup.id, senderId: guideUser.id, content: 'Regular traveler message' },
  ] });
  const booking = await prisma.booking.create({ data: {
    userId: organizerId, guideProfileId: guide.id, tripId: trip.id, type: 'GUIDE', travelDate: trip.startDate,
    amount: 500, paymentStatus: 'SUCCESS', status: 'CONFIRMED',
    payments: { create: { gateway: 'SYNTHETIC', gatewayTxnId: randomUUID(), amount: 500, status: 'SUCCESS' } },
  }, include: { payments: true } });
  await prisma.guideQuote.create({ data: { guideProfileId: guide.id, tripId: trip.id, amount: 500 } });
  await prisma.review.create({ data: { guideProfileId: guide.id, bookingId: booking.id, reviewerName: 'Synthetic', rating: 5, comment: 'Synthetic' } });
  await prisma.demoEntity.createMany({ data: [
    { entityType: 'GUIDE', entityId: guide.id, createdBy: 'portal-owner' },
    { entityType: 'GUIDE_BOOKING', entityId: booking.id, createdBy: 'portal-owner' },
  ] });
  const notices = await prisma.notification.createManyAndReturn({ data: [
    { userId: guideUser.id, category: 'GUIDE_REVIEW', type: 'TRIP', title: 'Guide approved', content: '', time: 'Now' },
    { userId: organizerId, guideAssignmentId: assignment.id, chatRoomId: proposal.id, type: 'TRIP', title: 'Guide proposal', content: '', time: 'Now' },
    { userId: organizerId, bookingId: booking.id, type: 'TRIP', title: 'Guide booking', content: '', time: 'Now' },
    { userId: organizerId, guideProfileId: guide.id, tripId: trip.id, type: 'TRIP', title: 'New guide quote', content: '', time: 'Now' },
    { userId: organizerId, tripId: trip.id, type: 'TRIP', title: 'New guide quote', content: 'Delete Test quoted ₹500.00 to guide Guide removal trip.', time: 'Now' },
  ] });
  const ordinaryNotice = await prisma.notification.create({ data: {
    userId: organizerId, tripId: trip.id, subjectUserId: guideUser.id, type: 'TRIP', title: 'Unrelated travel update', content: '', time: 'Now',
  } });

  const review = () => request(app).post(path('GUIDE', guide.id, 'preview')).set(auth());
  const remove = (ticket: string) => request(app).post(path('GUIDE', guide.id, 'confirm')).set(auth())
    .send({ ticket, confirmation: `DELETE ${guide.id}`, password });
  const preview = await review();
  expect(preview.status).toBe(200);
  expect(preview.body.data).toMatchObject({ canDelete: true, blockers: [], title: 'Delete Test' });
  expect(preview.body.data.impact.join(' ')).toContain('1 proposal chats and 3 messages');
  await prisma.message.create({ data: { chatRoomId: proposal.id, senderId: guideUser.id, content: 'Arrived after preview' } });
  expect((await remove(preview.body.data.ticket)).status).toBe(409);
  expect(await prisma.guideProfile.findUnique({ where: { id: guide.id } })).not.toBeNull();
  const deleted = await remove((await review()).body.data.ticket);
  expect(deleted.status).toBe(200);
  expect(deleted.body.data.deleted).toBe(true);

  expect(await prisma.guideProfile.count({ where: { id: guide.id } })).toBe(0);
  expect(await prisma.guideIdentityVerification.count({ where: { guideProfileId: guide.id } })).toBe(0);
  expect(await prisma.guideReel.count({ where: { guideProfileId: guide.id } })).toBe(0);
  expect(await prisma.deletedGuideMedia.count({ where: { source: guideVideo, erasedAt: null } })).toBe(1);
  expect(await prisma.deletedGuideMedia.count({ where: { source: sharedPhoto } })).toBe(0);
  expect(await canReadMedia(sharedPhoto, organizerId)).toBe(true);
  expect((await request(app).get('/api/v1/media/read').query({ ticket: mediaTicket })).status).toBe(404);
  expect(await prisma.tripTimelineStopGuide.count({ where: { guideProfileId: guide.id } })).toBe(0);
  expect(await prisma.chatRoom.count({ where: { id: proposal.id } })).toBe(0);
  expect(await prisma.chatRoomMember.count({ where: { chatRoomId: group.id, userId: guideUser.id } })).toBe(0);
  expect(await prisma.chatAttachment.count({ where: { id: asset.id } })).toBe(0);
  expect(await prisma.message.count({ where: { id: { in: [guideMessage.id, privateMessage.id, join.id] } } })).toBe(0);
  expect(await prisma.notification.count({ where: { id: { in: notices.map(row => row.id) } } })).toBe(0);
  expect(await prisma.booking.count({ where: { id: booking.id } })).toBe(0);
  expect(await prisma.deletedGuideBookingLedger.findUnique({ where: { bookingId: booking.id } })).toMatchObject({
    payments: [expect.objectContaining({ gatewayTxnId: booking.payments[0]!.gatewayTxnId, amount: '500.00' })],
  });
  expect(await prisma.demoEntity.count({ where: { entityId: { in: [guide.id, booking.id] } } })).toBe(0);
  expect(await prisma.message.count({ where: { id: { in: remainingMessages.map(row => row.id) } } })).toBe(2);
  expect(await prisma.tripMember.count({ where: { tripId: separateTrip.id, userId: guideUser.id } })).toBe(1);
  expect(await prisma.notification.count({ where: { id: ordinaryNotice.id } })).toBe(1);
  expect(await prisma.user.count({ where: { id: guideUser.id } })).toBe(1);
  const organizer = { Authorization: `Bearer ${normal}` };
  expect((await request(app).get(`/api/v1/guides/${guide.id}`).set(organizer)).status).toBe(404);
  expect((await request(app).post(`/api/v1/guides/assignments/${assignment.id}/chat`).set(organizer)).status).toBe(404);
  const history = await request(app).get(`/api/v1/chats/${group.id}/messages`).set(organizer);
  expect(history.status).toBe(200);
  expect(JSON.stringify(history.body.data)).toContain('Regular group message');
  expect(JSON.stringify(history.body.data)).not.toContain('joined the group as a guide');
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
