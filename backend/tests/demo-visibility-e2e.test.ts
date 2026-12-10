import request from 'supertest';
import { randomUUID } from 'crypto';
import app from '../src/app';
import { invalidateTrendingDestinations } from '../src/api/routes/destinations';
import prisma from '../src/services/db';
import { uniqueTestPhone } from './test-phone';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import { env } from '../src/config/env';
import { assertDemoMediaPrivate, issueMediaTicket } from '../src/services/media-access';
import { issuePortalAdminToken } from '../src/services/admin-portal-session';
import * as storage from '../src/lib/object-storage';
import { Readable } from 'stream';

const password = 'Demo-Visibility-Test-Password-123!';
const userIds: string[] = [];
const tripIds: string[] = [];
const guideIds: string[] = [];
const storyIds: string[] = [];
const destinationIds: string[] = [];
const bookingIds: string[] = [];
const componentIds: string[] = [];
let isolatedDatabase = false;

function assertIsolatedDatabase() {
  const url = new URL(process.env.DATABASE_URL!);
  const local = url.hostname === '127.0.0.1' && url.port === '55439';
  const ci = process.env.CI === 'true' && url.hostname === 'localhost' && url.port === '5432' && url.pathname === '/travelstar_test';
  if (!local && !ci) throw new Error('Demo Mode integration tests require the isolated test database on 127.0.0.1:55439 or CI travelstar_test.');
  isolatedDatabase = true;
}

async function account(label: string) {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({
      termsAccepted: true,
      name: `Demo ${label}`,
      email: `${randomUUID()}@demo-visibility.test`,
      phoneNumber: uniqueTestPhone(),
      password,
    });
  expect(res.status).toBe(201);
  const id = res.body.data.user.id as string;
  userIds.push(id);
  return { id, token: res.body.data.token as string };
}

async function publicTrip(creatorId: string, name: string) {
  const startDate = new Date(Date.now() + 30 * 86_400_000);
  const trip = await prisma.trip.create({
    data: {
      creatorId,
      name,
      description: 'Demo visibility fixture',
      cities: ['Jaipur'],
      startDate,
      endDate: new Date(startDate.getTime() + 86_400_000),
      durationDays: 2,
      budget: 5000,
      availableSeats: 4,
      totalSeats: 4,
      meetingPoint: 'Jaipur Junction',
      languages: ['English'],
      privacy: 'PUBLIC',
    },
  });
  tripIds.push(trip.id);
  return trip;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

beforeAll(assertIsolatedDatabase);

afterEach(async () => {
  if (isolatedDatabase && componentIds.length) {
    await prisma.demoEntity.deleteMany({ where: { entityType: 'APP_COMPONENT', entityId: { in: componentIds.splice(0) } } });
  }
});

afterAll(async () => {
  if (!isolatedDatabase) {
    await prisma.$disconnect();
    return;
  }
  await prisma.demoEntity.deleteMany({ where: { entityId: { in: [...userIds, ...tripIds, ...guideIds, ...storyIds, ...destinationIds, ...bookingIds, ...componentIds] } } });
  await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
  await prisma.travelStory.deleteMany({ where: { id: { in: storyIds } } });
  await prisma.guideProfile.deleteMany({ where: { id: { in: guideIds } } });
  await prisma.destination.deleteMany({ where: { id: { in: destinationIds } } });
  await prisma.trip.deleteMany({ where: { id: { in: tripIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

it('applies trip and user restrictions to listing, direct detail, booking, revocation and restoration', async () => {
  const organizer = await account('organizer');
  const allowed = await account('allowed');
  const ordinary = await account('ordinary');
  const visibleTrip = await publicTrip(organizer.id, `Visible ${randomUUID()}`);
  const restrictedTrip = await publicTrip(organizer.id, `Restricted ${randomUUID()}`);

  const restricted = await prisma.demoEntity.create({
    data: { entityType: 'TRIP', entityId: restrictedTrip.id, createdBy: organizer.id },
  });
  await prisma.demoEntityAccess.create({
    data: { entityType: 'TRIP', entityId: restrictedTrip.id, userId: allowed.id, grantedBy: organizer.id },
  });

  const publicList = await request(app).get('/api/v1/trips?limit=50');
  expect(publicList.status).toBe(200);
  expect(publicList.body.data.map((trip: { id: string }) => trip.id)).toContain(visibleTrip.id);
  expect(publicList.body.data.map((trip: { id: string }) => trip.id)).not.toContain(restrictedTrip.id);
  const allowedList = await request(app).get('/api/v1/trips?limit=50').set(auth(allowed.token));
  expect(allowedList.body.data.map((trip: { id: string }) => trip.id)).toContain(restrictedTrip.id);

  const deniedDetail = await request(app).get(`/api/v1/trips/${restrictedTrip.id}`).set(auth(ordinary.token));
  expect(deniedDetail.status).toBe(404);
  const allowedDetail = await request(app).get(`/api/v1/trips/${restrictedTrip.id}`).set(auth(allowed.token));
  expect(allowedDetail.status).toBe(200);
  const ownerDetail = await request(app).get(`/api/v1/trips/${restrictedTrip.id}`).set(auth(organizer.token));
  expect(ownerDetail.status).toBe(200);

  const deniedBooking = await request(app)
    .post('/api/v1/interactions/join-request')
    .set(auth(ordinary.token))
    .send({
      tripId: restrictedTrip.id,
      travellerDetails: [{
        fullName: 'Ordinary Traveller', age: 24, gender: 'Other', phone: '+919876543210',
        emergencyContactName: 'Emergency Contact', emergencyContactPhone: '+919876543211',
        idType: 'AADHAAR', idNumber: '123456789012',
      }],
    });
  expect(deniedBooking.status).toBe(404);

  await prisma.demoEntityAccess.deleteMany({
    where: { entityType: 'TRIP', entityId: restrictedTrip.id, userId: allowed.id },
  });
  expect((await request(app).get(`/api/v1/trips/${restrictedTrip.id}`).set(auth(allowed.token))).status).toBe(404);

  await prisma.demoEntity.delete({ where: { id: restricted.id } });
  expect((await request(app).get(`/api/v1/trips/${restrictedTrip.id}`).set(auth(ordinary.token))).status).toBe(200);

  const hiddenOrganizer = await prisma.demoEntity.create({
    data: { entityType: 'USER', entityId: organizer.id, createdBy: organizer.id },
  });
  const requestToHiddenOrganizerTrip = await prisma.joinRequest.create({
    data: { tripId: visibleTrip.id, userId: ordinary.id, status: 'PAYMENT_PENDING', partySize: 1 },
  });
  await prisma.userBlock.create({ data: { blockerId: ordinary.id, blockedId: organizer.id } });
  const blockedUsers = await request(app).get('/api/v1/moderation/blocks').set(auth(ordinary.token));
  expect(blockedUsers.status).toBe(200);
  expect(blockedUsers.body.data.map((row: { userId: string }) => row.userId)).not.toContain(organizer.id);
  expect((await request(app).post('/api/v1/moderation/blocks').set(auth(ordinary.token)).send({ userId: organizer.id })).status).toBe(404);
  expect((await request(app).delete(`/api/v1/moderation/blocks/${organizer.id}`).set(auth(ordinary.token))).status).toBe(404);
  expect((await request(app).get(`/api/v1/trips/${visibleTrip.id}`).set(auth(ordinary.token))).status).toBe(404);
  const ownRequests = await request(app).get('/api/v1/interactions/join-requests').set(auth(ordinary.token));
  expect(ownRequests.body.data.map((row: { id: string }) => row.id)).not.toContain(requestToHiddenOrganizerTrip.id);
  expect((await request(app).get(`/api/v1/map/trips/${visibleTrip.id}/route`).set(auth(ordinary.token))).status).toBe(404);
  expect((await request(app).get(`/api/v1/trips/${visibleTrip.id}`).set(auth(organizer.token))).status).toBe(200);
  await prisma.demoEntityAccess.create({
    data: { entityType: 'USER', entityId: organizer.id, userId: allowed.id, grantedBy: organizer.id },
  });
  expect((await request(app).get(`/api/v1/trips/${visibleTrip.id}`).set(auth(allowed.token))).status).toBe(200);
  await prisma.demoEntity.delete({ where: { id: hiddenOrganizer.id } });
  // Demo Mode removal must not override the independent user block.
  expect((await request(app).get(`/api/v1/trips/${visibleTrip.id}`).set(auth(ordinary.token))).status).toBe(404);
  await prisma.userBlock.deleteMany({ where: { blockerId: ordinary.id, blockedId: organizer.id } });
  expect((await request(app).get(`/api/v1/trips/${visibleTrip.id}`).set(auth(ordinary.token))).status).toBe(200);
});

it('applies allowlist checks to guide, story, destination, and related guide-booking surfaces', async () => {
  const guideOwner = await account('guide-owner');
  const allowed = await account('content-allowed');
  const ordinary = await account('content-ordinary');
  const guide = await prisma.guideProfile.create({ data: { identitySubmittedAt: new Date(),
    userId: guideOwner.id,
    licenseNumber: `DEMO-${randomUUID()}`,
    verifiedStatus: 'VERIFIED',
    licenseReviewStatus: 'APPROVED',
    experienceYears: 4,
    expertisePlaces: ['Jaipur'],
    languagesSpoken: ['English'],
    hourlyRate: 100,
    dailyRate: 500,
    availability: {},
  } });
  guideIds.push(guide.id);
  const restrictedReviewer = await account('restricted-reviewer');
  await prisma.demoEntity.create({ data: { entityType: 'USER', entityId: restrictedReviewer.id, createdBy: guideOwner.id } });
  await prisma.review.createMany({ data: [
    { guideProfileId: guide.id, reviewerId: restrictedReviewer.id, reviewerName: 'Restricted reviewer', rating: 1, comment: 'Hidden review' },
    { guideProfileId: guide.id, reviewerId: ordinary.id, reviewerName: 'Ordinary traveller', rating: 4, comment: 'Visible review' },
  ] });
  const visibleGuideList = await request(app).get('/api/v1/guides?limit=50').set(auth(ordinary.token));
  const visibleGuide = visibleGuideList.body.data.find((row: { id: string }) => row.id === guide.id);
  expect(visibleGuide.reviewCount).toBe(1);
  expect(visibleGuide.rating).toBe(4);

  const story = await prisma.travelStory.create({ data: {
    userId: guideOwner.id,
    authorName: 'Demo Guide',
    title: `Restricted ${randomUUID()}`,
    content: 'Restricted story fixture',
    location: 'Jaipur',
  } });
  storyIds.push(story.id);
  await prisma.storyLike.createMany({ data: [
    { storyId: story.id, userId: restrictedReviewer.id },
    { storyId: story.id, userId: ordinary.id },
  ] });
  await prisma.storyView.createMany({ data: [
    { storyId: story.id, userId: restrictedReviewer.id },
    { storyId: story.id, userId: ordinary.id },
  ] });
  const storyInteractions = await request(app).get(`/api/v1/stories/${story.id}/interactions`).set(auth(guideOwner.token));
  expect(storyInteractions.body.data.totalLikes).toBe(1);
  expect(storyInteractions.body.data.totalViews).toBe(1);
  expect(storyInteractions.body.data.viewers.map((viewer: { userId: string }) => viewer.userId)).toEqual([ordinary.id]);

  const componentStory = await prisma.travelStory.create({ data: {
    userId: guideOwner.id,
    authorName: 'Demo Guide',
    title: `Component restricted ${randomUUID()}`,
    content: 'Story feed component fixture',
    location: 'Jaipur',
  } });
  storyIds.push(componentStory.id);
  const destination = await prisma.destination.create({ data: {
    name: `Restricted ${randomUUID()}`,
    tags: 'Demo fixture',
    image: 'https://images.example.com/demo-visibility.jpg',
    rank: 999,
    trending: true,
  } });
  destinationIds.push(destination.id);
  const componentTrip = await publicTrip(guideOwner.id, `Alert component trip ${randomUUID()}`);
  const bookingRestrictedTrip = await publicTrip(guideOwner.id, `Booking restricted trip ${randomUUID()}`);
  const bookingRestrictedRequest = await prisma.joinRequest.create({
    data: {
      tripId: bookingRestrictedTrip.id,
      userId: ordinary.id,
      status: 'PAYMENT_PENDING',
      partySize: 1,
      travellerDetails: [{
        fullName: 'Ordinary Traveller', age: 24, gender: 'Other', phone: '+919876543210',
        emergencyContactName: 'Emergency Contact', emergencyContactPhone: '+919876543211',
        idType: 'AADHAAR', idNumber: '123456789012',
      }],
    },
  });
  bookingIds.push(bookingRestrictedRequest.id);
  const componentDestination = await prisma.destination.create({ data: {
    name: `Component restricted ${randomUUID()}`,
    tags: 'Demo fixture',
    image: 'https://images.example.com/demo-component.jpg',
    rank: 1000,
    trending: true,
  } });
  destinationIds.push(componentDestination.id);
  const guideBooking = await prisma.booking.create({ data: {
    userId: ordinary.id,
    type: 'GUIDE',
    guideProfileId: guide.id,
    travelDate: new Date(Date.now() + 14 * 86_400_000),
    amount: 1000,
  } });
  bookingIds.push(guideBooking.id);

  for (const [entityType, entityId] of [
    ['GUIDE', guide.id], ['STORY', story.id], ['DESTINATION', destination.id],
  ] as const) {
    await prisma.demoEntity.create({ data: { entityType, entityId, createdBy: guideOwner.id } });
    await prisma.demoEntityAccess.create({ data: { entityType, entityId, userId: allowed.id, grantedBy: guideOwner.id } });
  }

  await prisma.demoEntity.create({ data: { entityType: 'TRIP_BOOKING', entityId: bookingRestrictedRequest.id, createdBy: guideOwner.id } });
  await prisma.demoEntityAccess.create({ data: { entityType: 'TRIP_BOOKING', entityId: bookingRestrictedRequest.id, userId: allowed.id, grantedBy: guideOwner.id } });
  // The booking's traveller retains their ordinary ownership access; an
  // allowlist grant does not bypass the endpoint's normal owner-only rule.
  expect((await request(app).get(`/api/v1/trips/${bookingRestrictedTrip.id}/my-booking`).set(auth(ordinary.token))).status).toBe(200);
  expect((await request(app).get(`/api/v1/trips/${bookingRestrictedTrip.id}/my-booking`).set(auth(allowed.token))).status).toBe(404);
  expect((await request(app).get(`/api/v1/trip-payments/order/${bookingRestrictedRequest.id}`).set(auth(ordinary.token))).status).toBe(200);
  expect((await request(app).put(`/api/v1/interactions/join-request/${bookingRestrictedRequest.id}/traveller-details`).set(auth(ordinary.token)).send({
    travellerDetails: [{ fullName: 'Ordinary Traveller', age: 24, gender: 'Other', phone: '+919876543210',
      emergencyContactName: 'Emergency Contact', emergencyContactPhone: '+919876543211', idType: 'AADHAAR', idNumber: '123456789012' }],
  })).status).toBe(200);
  expect((await request(app).delete(`/api/v1/interactions/join-request/${bookingRestrictedTrip.id}`).set(auth(ordinary.token))).status).toBe(200);

  const ordinaryGuides = await request(app).get('/api/v1/guides?limit=50');
  const allowedGuides = await request(app).get('/api/v1/guides?limit=50').set(auth(allowed.token));
  expect(ordinaryGuides.body.data.map((row: { id: string }) => row.id)).not.toContain(guide.id);
  expect(allowedGuides.body.data.map((row: { id: string }) => row.id)).toContain(guide.id);
  expect((await request(app).get(`/api/v1/guides/${guide.id}/packages`).set(auth(ordinary.token))).status).toBe(404);
  expect((await request(app).get(`/api/v1/guides/${guide.id}/packages`).set(auth(allowed.token))).status).toBe(200);

  const ordinaryStories = await request(app).get('/api/v1/stories?limit=50');
  const allowedStories = await request(app).get('/api/v1/stories?limit=50').set(auth(allowed.token));
  expect(ordinaryStories.body.data.map((row: { id: string }) => row.id)).not.toContain(story.id);
  expect(allowedStories.body.data.map((row: { id: string }) => row.id)).toContain(story.id);
  expect((await request(app).get(`/api/v1/stories/${story.id}/interactions`).set(auth(ordinary.token))).status).toBe(404);

  const storyComponentId = 'stories.publicFeed';
  componentIds.push(storyComponentId);
  await prisma.demoEntity.create({ data: { entityType: 'APP_COMPONENT', entityId: storyComponentId, createdBy: guideOwner.id } });
  await prisma.demoEntityAccess.create({ data: { entityType: 'APP_COMPONENT', entityId: storyComponentId, userId: allowed.id, grantedBy: guideOwner.id } });
  expect((await request(app).get(`/api/v1/stories/${componentStory.id}/interactions`).set(auth(ordinary.token))).status).toBe(404);
  expect((await request(app).get(`/api/v1/stories/${componentStory.id}/interactions`).set(auth(allowed.token))).status).toBe(200);
  const ordinaryUnifiedFeed = await request(app).get('/api/v1/feed').set(auth(ordinary.token));
  const allowedUnifiedFeed = await request(app).get('/api/v1/feed').set(auth(allowed.token));
  expect(ordinaryUnifiedFeed.body.data.map((row: { id: string }) => row.id)).not.toContain(componentStory.id);
  expect(allowedUnifiedFeed.body.data.map((row: { id: string }) => row.id)).toContain(componentStory.id);
  const ordinarySafetyTargets = await request(app).get('/api/v1/moderation/targets').query({ kind: 'STORY', q: 'Component restricted' }).set(auth(ordinary.token));
  const allowedSafetyTargets = await request(app).get('/api/v1/moderation/targets').query({ kind: 'STORY', q: 'Component restricted' }).set(auth(allowed.token));
  expect(ordinarySafetyTargets.body.data.map((row: { id: string }) => row.id)).not.toContain(componentStory.id);
  expect(allowedSafetyTargets.body.data.map((row: { id: string }) => row.id)).toContain(componentStory.id);
  expect((await request(app).get('/api/v1/moderation/target').query({ kind: 'STORY', targetId: componentStory.id }).set(auth(ordinary.token))).status).toBe(404);
  expect((await request(app).get('/api/v1/moderation/target').query({ kind: 'STORY', targetId: componentStory.id }).set(auth(allowed.token))).status).toBe(200);
  expect((await request(app).post('/api/v1/stories').set(auth(ordinary.token)).send({ title: 'Hidden story feed', content: 'No publish' })).status).toBe(404);
  expect((await request(app).post('/api/v1/stories/media-upload-url').set(auth(ordinary.token)).send({ contentType: 'image/jpeg' })).status).toBe(404);

  const destinationComponentId = 'home.trendingDestinations';
  componentIds.push(destinationComponentId);
  await prisma.demoEntity.create({ data: { entityType: 'APP_COMPONENT', entityId: destinationComponentId, createdBy: guideOwner.id } });
  await prisma.demoEntityAccess.create({ data: { entityType: 'APP_COMPONENT', entityId: destinationComponentId, userId: allowed.id, grantedBy: guideOwner.id } });
  await prisma.savedDestination.create({ data: { userId: ordinary.id, destinationId: componentDestination.id } });
  await prisma.savedDestination.create({ data: { userId: allowed.id, destinationId: componentDestination.id } });
  expect((await request(app).get('/api/v1/destinations/saved').set(auth(ordinary.token))).body.data).toHaveLength(0);
  expect((await request(app).get('/api/v1/destinations/saved').set(auth(allowed.token))).body.data.map((row: { id: string }) => row.id)).toContain(componentDestination.id);
  expect((await request(app).get(`/api/v1/destinations/${componentDestination.id}`).set(auth(ordinary.token))).status).toBe(404);
  expect((await request(app).put(`/api/v1/destinations/${componentDestination.id}/saved`).set(auth(ordinary.token))).status).toBe(404);

  const tripsComponentId = 'trip.publicListings';
  componentIds.push(tripsComponentId);
  await prisma.demoEntity.create({ data: { entityType: 'APP_COMPONENT', entityId: tripsComponentId, createdBy: guideOwner.id } });
  await prisma.demoEntityAccess.create({ data: { entityType: 'APP_COMPONENT', entityId: tripsComponentId, userId: allowed.id, grantedBy: guideOwner.id } });
  expect((await request(app).post('/api/v1/interactions/join-request').set(auth(ordinary.token)).send({
    tripId: componentTrip.id,
    travellerDetails: [{ fullName: 'Ordinary Traveller', age: 24, gender: 'Other', phone: '+919876543210',
      emergencyContactName: 'Emergency Contact', emergencyContactPhone: '+919876543211', idType: 'AADHAAR', idNumber: '123456789012' }],
  })).status).toBe(404);

  const alertsComponentId = 'alerts.publicFeed';
  componentIds.push(alertsComponentId);
  await prisma.demoEntity.create({ data: { entityType: 'APP_COMPONENT', entityId: alertsComponentId, createdBy: guideOwner.id } });
  await prisma.demoEntityAccess.create({ data: { entityType: 'APP_COMPONENT', entityId: alertsComponentId, userId: allowed.id, grantedBy: guideOwner.id } });
  expect((await request(app).get('/api/v1/map/hazards').set(auth(ordinary.token))).body.data).toHaveLength(0);
  expect((await request(app).get(`/api/v1/map/trips/${componentTrip.id}/hazards`).set(auth(ordinary.token))).status).toBe(404);

  const livePeopleComponentId = 'map.livePeople';
  componentIds.push(livePeopleComponentId);
  await prisma.demoEntity.create({ data: { entityType: 'APP_COMPONENT', entityId: livePeopleComponentId, createdBy: guideOwner.id } });
  await prisma.demoEntityAccess.create({ data: { entityType: 'APP_COMPONENT', entityId: livePeopleComponentId, userId: allowed.id, grantedBy: guideOwner.id } });
  expect((await request(app).get(`/api/v1/guides/${guide.id}/live-status`).set(auth(ordinary.token))).status).toBe(404);
  expect((await request(app).get(`/api/v1/guides/${guide.id}/live-status`).set(auth(allowed.token))).status).toBe(200);

  await prisma.sOSAlert.create({ data: {
    userId: guideOwner.id,
    latitude: 26.9124,
    longitude: 75.7873,
    audienceUserIds: [ordinary.id, allowed.id],
  } });
  const hiddenGuideOwner = await prisma.demoEntity.create({
    data: { entityType: 'USER', entityId: guideOwner.id, createdBy: guideOwner.id },
  });
  await prisma.demoEntityAccess.create({ data: { entityType: 'USER', entityId: guideOwner.id, userId: allowed.id, grantedBy: guideOwner.id } });
  const ordinarySos = await request(app).get('/api/v1/safety/sos').set(auth(ordinary.token));
  const allowedSos = await request(app).get('/api/v1/safety/sos').set(auth(allowed.token));
  expect(ordinarySos.body.data).toHaveLength(0);
  expect(allowedSos.body.data.some((row: { userId: string }) => row.userId === guideOwner.id)).toBe(true);
  await prisma.demoEntity.delete({ where: { id: hiddenGuideOwner.id } });

  await invalidateTrendingDestinations();
  const ordinaryDestinationList = await request(app).get('/api/v1/destinations');
  const allowedDestinationList = await request(app).get('/api/v1/destinations').set(auth(allowed.token));
  expect(ordinaryDestinationList.body.data.map((row: { id: string }) => row.id)).not.toContain(destination.id);
  expect(allowedDestinationList.body.data.map((row: { id: string }) => row.id)).toContain(destination.id);
  const ordinaryDestination = await request(app).get(`/api/v1/destinations/${destination.id}`);
  const allowedDestination = await request(app).get(`/api/v1/destinations/${destination.id}`).set(auth(allowed.token));
  expect(ordinaryDestination.status).toBe(404);
  expect(allowedDestination.status).toBe(200);

  const hiddenGuideBookings = await request(app).get('/api/v1/bookings/mine').set(auth(ordinary.token));
  expect(hiddenGuideBookings.body.data.map((row: { id: string }) => row.id)).not.toContain(guideBooking.id);
});

it('rechecks media tickets, old raw URLs, revocation, normal privacy and deleted accounts', async () => {
  const owner = await account('media-owner');
  const allowed = await account('media-allowed');
  const ordinary = await account('media-ordinary');
  const filename = `story-${owner.id}-${randomUUID()}.png`;
  const directory = path.join(process.cwd(), 'uploads');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, filename);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j22kAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(file, bytes);
  const source = `http://localhost:5000/uploads/${filename}`;
  const story = await prisma.travelStory.create({ data: { userId: owner.id, authorName: 'Media owner', title: 'Protected media test', content: 'Fixture', location: 'Jaipur', mediaUrl: source, coverImg: source } });
  storyIds.push(story.id);
  const endpoint = (ticket: string) => `/api/v1/media/read?ticket=${encodeURIComponent(ticket)}`;
  const anonymousTicket = issueMediaTicket(source, null);
  const allowedTicket = issueMediaTicket(source, allowed.id);
  try {
    expect((await request(app).get(`/uploads/${filename}`)).status).toBe(200);
    expect((await request(app).get(endpoint(anonymousTicket))).status).toBe(200);
    const restricted = await prisma.demoEntity.create({ data: { entityType: 'STORY', entityId: story.id, createdBy: owner.id } });
    await prisma.demoEntityAccess.create({ data: { entityType: 'STORY', entityId: story.id, userId: allowed.id, grantedBy: owner.id } });
    await expect(assertDemoMediaPrivate('STORY', story.id)).resolves.toBeUndefined();
    expect((await request(app).get(`/uploads/${filename}`)).status).toBe(404);
    expect((await request(app).get(endpoint(anonymousTicket))).status).toBe(404);
    expect((await request(app).get(endpoint(issueMediaTicket(source, ordinary.id)))).status).toBe(404);
    const media = await request(app).get(endpoint(allowedTicket));
    expect(media.status).toBe(200);
    expect(media.body).toEqual(bytes);
    expect(media.headers['cache-control']).toContain('no-store');
    const feed = await request(app).get('/api/v1/stories?limit=50').set(auth(allowed.token));
    const visible = feed.body.data.find((row: { id: string }) => row.id === story.id);
    expect(visible.mediaUrl).toContain('/api/v1/media/read?ticket=');
    const displayUrl = new URL(visible.mediaUrl);
    expect((await request(app).get(displayUrl.pathname + displayUrl.search)).status).toBe(200);
    await prisma.demoEntityAccess.deleteMany({ where: { entityType: 'STORY', entityId: story.id, userId: allowed.id } });
    expect((await request(app).get(endpoint(allowedTicket))).status).toBe(404);
    await prisma.demoEntity.delete({ where: { id: restricted.id } });
    expect((await request(app).get(endpoint(anonymousTicket))).status).toBe(200);
    const privateTrip = await publicTrip(owner.id, 'Private media trip');
    await prisma.trip.update({ where: { id: privateTrip.id }, data: { privacy: 'PRIVATE', coverImage: source } });
    expect((await request(app).get(endpoint(anonymousTicket))).status).toBe(404);
    expect((await request(app).get(endpoint(allowedTicket))).status).toBe(404);
    expect((await request(app).get(endpoint(issueMediaTicket(source, owner.id)))).status).toBe(200);
    const tripRestriction = await prisma.demoEntity.create({ data: { entityType: 'TRIP', entityId: privateTrip.id, createdBy: owner.id } });
    const rejectedEdit = await request(app).patch(`/api/v1/trips/${privateTrip.id}`).set(auth(owner.token)).send({ coverImage: 'https://external.example.com/public.jpg' });
    expect(rejectedEdit.status).toBe(409);
    expect(rejectedEdit.body.error.code).toBe('MEDIA_NOT_PRIVATE');
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: privateTrip.id } })).coverImage).toBe(source);
    await prisma.demoEntity.delete({ where: { id: tripRestriction.id } });
    const expired = jwt.sign({ source, viewer: owner.id, portal: false }, env.JWT_SECRET, { algorithm: 'HS256', audience: 'yatrenzo-media-read', expiresIn: -1 });
    expect((await request(app).get(endpoint(expired))).status).toBe(404);
    expect((await request(app).get(endpoint(allowedTicket + 'tampered'))).status).toBe(404);
    expect((await request(app).get(endpoint(issueMediaTicket('http://localhost/uploads/../../.env', owner.id)))).status).toBe(404);
    await prisma.user.delete({ where: { id: allowed.id } });
    expect((await request(app).get(endpoint(allowedTicket))).status).toBe(404);
  } finally {
    fs.unlinkSync(file);
  }
});

it('permits only portal admins to change restrictions and fails closed for public external media', async () => {
  const owner = await account('admin-media-owner');
  const allowed = await account('admin-media-allowed');
  const trip = await publicTrip(owner.id, 'Admin media guard');
  const endpoint = `/api/v1/payouts/admin/demo/TRIP/${trip.id}`;
  const input = { demoMode: true, userIds: [allowed.id], expectedUpdatedAt: null };
  expect((await request(app).put(endpoint).set(auth(owner.token)).send(input)).status).toBe(403);
  const oldUsername = env.ADMIN_PORTAL_USERNAME;
  const oldHash = env.ADMIN_PORTAL_PASSWORD_HASH;
  env.ADMIN_PORTAL_USERNAME = 'test-owner';
  env.ADMIN_PORTAL_PASSWORD_HASH = '$argon2id$test-fixture';
  const portalToken = issuePortalAdminToken();
  try {
    await prisma.trip.update({ where: { id: trip.id }, data: { coverImage: 'https://external.example.com/public.jpg' } });
    const rejected = await request(app).put(endpoint).set(auth(portalToken)).send(input);
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe('MEDIA_NOT_PRIVATE');
    expect(await prisma.demoEntity.count({ where: { entityType: 'TRIP', entityId: trip.id } })).toBe(0);
    await prisma.trip.update({ where: { id: trip.id }, data: { coverImage: null } });
    const results = await Promise.all([
      request(app).put(endpoint).set(auth(portalToken)).send(input),
      request(app).put(endpoint).set(auth(portalToken)).send(input),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const state = await request(app).get(endpoint).set(auth(portalToken));
    expect(state.status).toBe(200);
    expect(state.body.data.users.map((u: { id: string }) => u.id)).toEqual([allowed.id]);
    const updated = await request(app).put(endpoint).set(auth(portalToken)).send({ demoMode: false, userIds: [], expectedUpdatedAt: state.body.data.updatedAt });
    expect(updated.status).toBe(200);
    expect(await prisma.demoEntityAccess.count({ where: { entityType: 'TRIP', entityId: trip.id } })).toBe(0);
  } finally { env.ADMIN_PORTAL_USERNAME = oldUsername; env.ADMIN_PORTAL_PASSWORD_HASH = oldHash; }
});

it('denies private attachment downloads after a related user is restricted', async () => {
  const owner = await account('attachment-owner');
  const reader = await account('attachment-reader');
  const trip = await publicTrip(owner.id, 'Attachment restricted trip');
  const room = await prisma.chatRoom.create({ data: { tripId: trip.id, members: { create: [{ userId: owner.id }, { userId: reader.id }] } } });
  const asset = await prisma.chatAttachment.create({ data: { ownerId: owner.id, chatRoomId: room.id, bytes: Buffer.from('fixture'), contentType: 'image/png' } });
  const endpoint = `/api/v1/chats/attachments/${asset.id}`;
  expect((await request(app).get(endpoint).set(auth(reader.token))).status).toBe(200);
  const restriction = await prisma.demoEntity.create({ data: { entityType: 'USER', entityId: owner.id, createdBy: owner.id } });
  expect((await request(app).get(endpoint).set(auth(reader.token))).status).toBe(404);
  await prisma.demoEntityAccess.create({ data: { entityType: 'USER', entityId: owner.id, userId: reader.id, grantedBy: owner.id } });
  expect((await request(app).get(endpoint).set(auth(reader.token))).status).toBe(200);
  await prisma.demoEntityAccess.deleteMany({ where: { entityType: 'USER', entityId: owner.id, userId: reader.id } });
  expect((await request(app).get(endpoint).set(auth(reader.token))).status).toBe(404);
  await prisma.demoEntity.delete({ where: { id: restriction.id } });
});

it('streams private object-storage video ranges without exposing an origin redirect', async () => {
  const owner = await account('video-owner');
  const allowed = await account('video-reader');
  const oldBase = env.OBJECT_STORAGE_PUBLIC_URL_BASE;
  env.OBJECT_STORAGE_PUBLIC_URL_BASE = 'https://private-media.example.com';
  const source = `${env.OBJECT_STORAGE_PUBLIC_URL_BASE}/stories/${owner.id}/${randomUUID()}.mp4`;
  const story = await prisma.travelStory.create({ data: { userId: owner.id, authorName: 'Video owner', title: 'Private video', content: 'Fixture', location: 'Jaipur', mediaUrl: source, mediaType: 'VIDEO' } });
  storyIds.push(story.id);
  await prisma.demoEntity.create({ data: { entityType: 'STORY', entityId: story.id, createdBy: owner.id } });
  await prisma.demoEntityAccess.create({ data: { entityType: 'STORY', entityId: story.id, userId: allowed.id, grantedBy: owner.id } });
  const read = jest.spyOn(storage, 'readManagedMedia').mockResolvedValue({
    Body: Readable.from([Buffer.from('demo')]), ContentLength: 4, ContentType: 'video/mp4', ContentRange: 'bytes 0-3/8', $metadata: {},
  } as Awaited<ReturnType<typeof storage.readManagedMedia>>);
  const endpoint = (viewer: string | null) => `/api/v1/media/read?ticket=${encodeURIComponent(issueMediaTicket(source, viewer))}`;
  try {
    expect((await request(app).get(endpoint(null)).set('Range', 'bytes=0-3')).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    const result = await request(app).get(endpoint(allowed.id)).set('Range', 'bytes=0-3');
    expect(result.status).toBe(206);
    expect(result.headers['content-range']).toBe('bytes 0-3/8');
    expect(result.headers['cache-control']).toContain('no-store');
    expect(result.headers.location).toBeUndefined();
    expect(read).toHaveBeenCalledWith(source.slice(env.OBJECT_STORAGE_PUBLIC_URL_BASE.length + 1), 'bytes=0-3');
    expect((await request(app).get(endpoint(allowed.id)).set('Range', 'bytes=0-1,3-4')).status).toBe(416);
  } finally { read.mockRestore(); env.OBJECT_STORAGE_PUBLIC_URL_BASE = oldBase; }
});
