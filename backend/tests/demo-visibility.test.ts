jest.mock('../src/services/entity-lifecycle', () => ({ archivedEntityIds: jest.fn().mockResolvedValue([]), canReadArchivedEntity: jest.fn().mockResolvedValue(true) }));
jest.mock('../src/services/db', () => ({
  __esModule: true,
  default: {
    demoEntity: { findMany: jest.fn(), findUnique: jest.fn() },
    demoEntityAccess: { findUnique: jest.fn() },
    trip: { findMany: jest.fn(), findUnique: jest.fn() },
    guideProfile: { findMany: jest.fn() },
    joinRequest: { findMany: jest.fn() },
    booking: { findMany: jest.fn() },
    review: { groupBy: jest.fn() },
    travelStory: { findMany: jest.fn() },
    chatRoom: { findMany: jest.fn() },
    user: { findUnique: jest.fn() },
    notification: { findUnique: jest.fn() },
    tripTimelineStopGuide: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import prisma from '../src/services/db';
import { canAccessDemoComponent, canAccessDemoEntity, canReceiveDemoEvent, demoNotificationVisibilityWhere, demoReviewVisibilityWhere, emitDemoAwareUserEvent, hiddenDemoEntityIds } from '../src/services/demo-visibility';

const db = prisma as unknown as {
  demoEntity: { findMany: jest.Mock; findUnique: jest.Mock };
  demoEntityAccess: { findUnique: jest.Mock };
  trip: { findMany: jest.Mock; findUnique: jest.Mock };
  guideProfile: { findMany: jest.Mock };
  joinRequest: { findMany: jest.Mock };
  booking: { findMany: jest.Mock };
  review: { groupBy: jest.Mock };
  travelStory: { findMany: jest.Mock };
  chatRoom: { findMany: jest.Mock };
  user: { findUnique: jest.Mock };
  notification: { findUnique: jest.Mock };
  tripTimelineStopGuide: { findMany: jest.Mock };
};

beforeEach(() => {
  Object.values(db).forEach((delegate) => Object.values(delegate).forEach((method) => (method as jest.Mock).mockReset()));
  db.demoEntity.findMany.mockResolvedValue([]);
  db.demoEntity.findUnique.mockResolvedValue(null);
  db.demoEntityAccess.findUnique.mockResolvedValue(null);
  db.trip.findMany.mockResolvedValue([]);
  db.trip.findUnique.mockResolvedValue({ creatorId: 'organizer-1' });
  db.guideProfile.findMany.mockResolvedValue([]);
  db.joinRequest.findMany.mockResolvedValue([]);
  db.booking.findMany.mockResolvedValue([]);
  db.review.groupBy.mockResolvedValue([]);
  db.travelStory.findMany.mockResolvedValue([]);
  db.chatRoom.findMany.mockResolvedValue([]);
  db.user.findUnique.mockResolvedValue({ role: 'TOURIST' });
  db.notification.findUnique.mockResolvedValue(null);
  db.tripTimelineStopGuide.findMany.mockResolvedValue([]);
});

it('leaves existing records public when no Demo Mode registry row exists', async () => {
  db.demoEntity.findMany.mockResolvedValue([]);
  await expect(hiddenDemoEntityIds('TRIP', 'traveller-1')).resolves.toEqual([]);
  expect(db.trip.findMany).not.toHaveBeenCalled();
});

it('hides a restricted trip before the listing query can return it', async () => {
  db.demoEntity.findMany.mockResolvedValue([{ entityId: 'trip-1', access: [] }]);
  db.trip.findMany.mockResolvedValue([]);
  await expect(hiddenDemoEntityIds('TRIP', 'traveller-1')).resolves.toEqual(['trip-1']);
});

it('keeps an explicitly allowed user out of the hidden-ID set', async () => {
  db.demoEntity.findMany.mockResolvedValue([{ entityId: 'trip-1', access: [{ id: 'grant-1' }] }]);
  db.trip.findMany.mockResolvedValue([]);
  await expect(hiddenDemoEntityIds('TRIP', 'allowed-user')).resolves.toEqual([]);
  expect(db.demoEntity.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { entityType: 'TRIP' },
    select: expect.objectContaining({ access: expect.objectContaining({ where: { userId: 'allowed-user' } }) }),
  }));
});

it('allows a normal owner of a restricted trip to retain ordinary access', async () => {
  db.demoEntity.findMany.mockResolvedValue([{ entityId: 'trip-1', access: [] }]);
  db.trip.findMany.mockResolvedValue([{ id: 'trip-1' }]);
  await expect(hiddenDemoEntityIds('TRIP', 'organizer-1')).resolves.toEqual([]);
});

it('lets an administrator bypass entity and component restrictions without database reads', async () => {
  await expect(canAccessDemoEntity('TRIP', 'trip-1', 'admin-1', true)).resolves.toBe(true);
  await expect(canAccessDemoComponent('home.travelFeed', 'admin-1', true)).resolves.toBe(true);
  expect(db.demoEntity.findUnique).not.toHaveBeenCalled();
});

it.each([
  ['USER', 'user-entity-1'],
  ['GUIDE', 'guide-entity-1'],
  ['TRIP_BOOKING', 'trip-booking-1'],
  ['GUIDE_BOOKING', 'guide-booking-1'],
  ['DESTINATION', 'destination-1'],
  ['STORY', 'story-1'],
] as const)('requires an explicit grant for restricted %s records', async (entityType, entityId) => {
  db.demoEntity.findUnique.mockResolvedValue({ id: 'restriction-1' });
  db.demoEntityAccess.findUnique.mockResolvedValue(null);
  await expect(canAccessDemoEntity(entityType, entityId, 'ordinary-user')).resolves.toBe(false);
  expect(db.demoEntityAccess.findUnique).toHaveBeenCalledWith(expect.objectContaining({
    where: { entityType_entityId_userId: { entityType, entityId, userId: 'ordinary-user' } },
  }));
});

it('allows a selected user to access a restricted application component', async () => {
  db.demoEntity.findUnique.mockResolvedValue({ id: 'restriction-1' });
  db.demoEntityAccess.findUnique.mockResolvedValue({ id: 'grant-1' });
  await expect(canAccessDemoComponent('home.trendingDestinations', 'allowed-user')).resolves.toBe(true);
});

it('filters live trip notifications with the same trip and organizer allowlist rules', async () => {
  db.demoEntity.findUnique.mockImplementation(async ({ where }: { where: { entityType_entityId: { entityType: string } } }) =>
    where.entityType_entityId.entityType === 'TRIP' ? { id: 'trip-restriction' } : null);
  db.demoEntityAccess.findUnique.mockResolvedValue(null);
  await expect(canReceiveDemoEvent('ordinary-user', { tripId: 'trip-1' })).resolves.toBe(false);

  db.demoEntityAccess.findUnique.mockImplementation(async ({ where }: { where: { entityType_entityId_userId: { entityType: string } } }) =>
    where.entityType_entityId_userId.entityType === 'TRIP' ? { id: 'grant' } : null);
  await expect(canReceiveDemoEvent('allowed-user', { tripId: 'trip-1' })).resolves.toBe(true);
});

it('does not send an aggregate live event when any related trip is restricted', async () => {
  db.demoEntity.findUnique.mockImplementation(async ({ where }: { where: { entityType_entityId: { entityType: string; entityId: string } } }) =>
    where.entityType_entityId.entityType === 'TRIP' && where.entityType_entityId.entityId === 'trip-hidden'
      ? { id: 'restriction-1' }
      : null);
  const io = { to: jest.fn(() => ({ emit: jest.fn() })) };

  await emitDemoAwareUserEvent(io, ['recipient-1'], 'sosReceived', { alertId: 'alert-1' }, {
    tripIds: ['trip-public', 'trip-hidden'],
    subjectUserId: 'alert-owner',
  });

  expect(io.to).not.toHaveBeenCalled();
});

it('excludes broadcasts linked to a hidden app component from notification queries', async () => {
  db.demoEntity.findMany.mockImplementation(async ({ where }: { where: { entityType: string } }) =>
    where.entityType === 'APP_COMPONENT' ? [{ entityId: 'alerts.publicFeed', access: [] }] : []);

  const where = await demoNotificationVisibilityWhere('viewer-1');

  expect(where).toEqual(expect.objectContaining({
    AND: expect.arrayContaining([
      { OR: [{ demoComponentId: null }, { demoComponentId: { notIn: ['alerts.publicFeed'] } }] },
    ]),
  }));
});

it('blocks realtime and push delivery for a hidden component, including persisted notification context', async () => {
  db.demoEntity.findUnique.mockResolvedValue({ id: 'component-restriction' });
  db.demoEntityAccess.findUnique.mockResolvedValue(null);
  db.notification.findUnique.mockResolvedValue({
    tripId: null,
    joinRequestId: null,
    bookingId: null,
    subjectUserId: null,
    chatRoomId: null,
    demoComponentId: 'alerts.publicFeed',
  });

  await expect(canReceiveDemoEvent('ordinary-user', { demoComponentId: 'alerts.publicFeed' })).resolves.toBe(false);
  await expect(canReceiveDemoEvent('ordinary-user', { notificationId: 'alert-notification' })).resolves.toBe(false);
  expect(db.notification.findUnique).toHaveBeenCalledWith(expect.objectContaining({
    select: expect.objectContaining({ demoComponentId: true }),
  }));
});

it('hides trip notifications and related chat rooms when the trip owner is restricted', async () => {
  db.demoEntity.findMany.mockImplementation(async ({ where }: { where: { entityType: string } }) =>
    where.entityType === 'USER' ? [{ entityId: 'hidden-owner', access: [] }] : []);
  db.trip.findMany.mockResolvedValue([{ id: 'trip-owned-by-hidden-user' }]);
  db.joinRequest.findMany.mockImplementation(async ({ where }: { where: { tripId?: { in: string[] } } }) =>
    where.tripId?.in.includes('trip-owned-by-hidden-user') ? [{ id: 'hidden-trip-booking' }] : []);
  db.chatRoom.findMany.mockResolvedValue([{ id: 'hidden-trip-room' }]);

  const where = await demoNotificationVisibilityWhere('viewer-1');

  expect(where).toEqual(expect.objectContaining({
    AND: expect.arrayContaining([
      { OR: [{ tripId: null }, { tripId: { notIn: ['trip-owned-by-hidden-user'] } }] },
      { OR: [{ chatRoomId: null }, { chatRoomId: { notIn: ['hidden-trip-room'] } }] },
    ]),
  }));
});

it('hides notifications and chat-linked broadcasts involving a restricted user', async () => {
  db.demoEntity.findMany.mockImplementation(async ({ where }: { where: { entityType: string } }) =>
    where.entityType === 'USER' ? [{ entityId: 'hidden-user', access: [] }] : []);
  db.joinRequest.findMany.mockImplementation(async ({ where }: { where: { userId?: { in: string[] } } }) =>
    where.userId?.in.includes('hidden-user') ? [{ id: 'hidden-join-request' }] : []);
  db.chatRoom.findMany.mockResolvedValue([{ id: 'hidden-chat-room' }]);

  const where = await demoNotificationVisibilityWhere('viewer-1');

  expect(where).toEqual(expect.objectContaining({
    AND: expect.arrayContaining([
      { OR: [{ joinRequestId: null }, { joinRequestId: { notIn: ['hidden-join-request'] } }] },
      { OR: [{ subjectUserId: null }, { subjectUserId: { notIn: ['hidden-user'] } }] },
      { OR: [{ chatRoomId: null }, { chatRoomId: { notIn: ['hidden-chat-room'] } }] },
    ]),
  }));
});

it('excludes hidden users, trips and guide bookings from review aggregates', async () => {
  db.demoEntity.findMany.mockImplementation(async ({ where }: { where: { entityType: string } }) => {
    const restrictedIds: Record<string, string> = {
      USER: 'hidden-user', TRIP: 'hidden-trip', GUIDE_BOOKING: 'hidden-booking', GUIDE: 'hidden-guide',
    };
    const entityId = restrictedIds[where.entityType];
    return entityId ? [{ entityId, access: [] }] : [];
  });
  db.trip.findMany.mockImplementation(async ({ where }: { where: { creatorId?: { in?: string[] } } }) =>
    where.creatorId?.in?.includes('hidden-user') ? [{ id: 'hidden-owner-trip' }] : []);
  db.booking.findMany.mockImplementation(async ({ where }: { where: object }) =>
    JSON.stringify(where).includes('hidden-user') ? [{ id: 'linked-hidden-booking' }] : []);

  const where = await demoReviewVisibilityWhere('viewer-1');

  expect(where).toEqual({ AND: [
    { guideProfileId: { notIn: ['hidden-guide'] } },
    { guide: { is: { userId: { notIn: ['hidden-user'] } } } },
    { OR: [{ reviewerId: null }, { reviewerId: { notIn: ['hidden-user'] } }] },
    { OR: [{ tripId: null }, { tripId: { notIn: ['hidden-trip', 'hidden-owner-trip'] } }] },
    { OR: [{ bookingId: null }, { bookingId: { notIn: ['hidden-booking', 'linked-hidden-booking'] } }] },
  ] });
});
