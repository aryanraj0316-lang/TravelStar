import { guideMembershipAllowed } from './guide-group';
import type { Request } from 'express';
import type { Prisma } from '@prisma/client';
import prisma from './db';
import { archivedEntityIds, canReadArchivedEntity } from './entity-lifecycle';

/** Entity kinds supported by the centralized demo restriction registry. */
export const DEMO_ENTITY_TYPES = [
  'TRIP',
  'USER',
  'GUIDE',
  'TRIP_BOOKING',
  'GUIDE_BOOKING',
  'DESTINATION',
  'STORY',
  'APP_COMPONENT',
] as const;

export type DemoEntityType = (typeof DEMO_ENTITY_TYPES)[number];

export const DEMO_COMPONENTS = [
  'home.trendingDestinations',
  'home.travelFeed',
  'trip.publicListings',
  'guide.publicListings',
  'map.livePeople',
  'map.tripPins',
  'stories.publicFeed',
  'alerts.publicFeed',
] as const;

export const DEMO_COMPONENT_LABELS: Record<(typeof DEMO_COMPONENTS)[number], string> = {
  'home.trendingDestinations': 'Home · Trending destinations',
  'home.travelFeed': 'Home · Travel feed',
  'trip.publicListings': 'Trip discovery and listings',
  'guide.publicListings': 'Guide discovery and listings',
  'map.livePeople': 'Map · Live people',
  'map.tripPins': 'Map · Trip pins',
  'stories.publicFeed': 'Stories · Public feed',
  'alerts.publicFeed': 'Alerts · Public feed',
};

export function isDemoAdministrator(req: Request): boolean {
  return req.user?.portalAdmin === true || req.user?.role === 'ADMIN';
}

async function ownedDemoEntityIds(entityType: DemoEntityType, userId: string | null | undefined): Promise<Set<string>> {
  if (!userId) return new Set();
  switch (entityType) {
    case 'USER': return new Set([userId]);
    case 'TRIP': return new Set((await prisma.trip.findMany({ where: { creatorId: userId }, select: { id: true } })).map((row) => row.id));
    case 'GUIDE': return new Set((await prisma.guideProfile.findMany({ where: { userId }, select: { id: true } })).map((row) => row.id));
    case 'TRIP_BOOKING': return new Set((await prisma.joinRequest.findMany({ where: { OR: [{ userId }, { trip: { creatorId: userId } }] }, select: { id: true } })).map((row) => row.id));
    case 'GUIDE_BOOKING': return new Set((await prisma.booking.findMany({ where: { type: 'GUIDE', OR: [{ userId }, { guide: { userId } }] }, select: { id: true } })).map((row) => row.id));
    case 'STORY': return new Set((await prisma.travelStory.findMany({ where: { userId }, select: { id: true } })).map((row) => row.id));
    case 'DESTINATION':
    case 'APP_COMPONENT': return new Set();
  }
}

/**
 * IDs in this set must be excluded in the database query, before ordering,
 * pagination, and counts. No result is cached, so a grant revocation is
 * effective on the next API request.
 */
export async function hiddenDemoEntityIds(
  entityType: DemoEntityType,
  userId: string | null | undefined,
  administrator = false,
): Promise<string[]> {
  if (administrator) return [];
  const archived = await archivedEntityIds(entityType);
  const rows = await prisma.demoEntity.findMany({
    where: { entityType },
    select: {
      entityId: true,
      access: {
        where: userId ? { userId } : { userId: { in: [] } },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!rows.length) return archived;
  const ownedIds = await ownedDemoEntityIds(entityType, userId);
  return [...new Set([...archived, ...rows.filter((row) => row.access.length === 0 && !ownedIds.has(row.entityId)).map((row) => row.entityId)])];
}

/** Aggregate reviews only across records the caller is allowed to discover.
 * This keeps rating averages and counts from becoming a side channel for
 * hidden users, trips, guide bookings, or guide profiles. */
export async function demoReviewVisibilityWhere(
  userId: string | null | undefined,
  administrator = false,
): Promise<Prisma.ReviewWhereInput> {
  if (administrator) return {};
  const [hiddenUsers, hiddenTrips, hiddenGuideBookings, hiddenGuides] = await Promise.all([
    hiddenDemoEntityIds('USER', userId),
    hiddenDemoEntityIds('TRIP', userId),
    hiddenDemoEntityIds('GUIDE_BOOKING', userId),
    hiddenDemoEntityIds('GUIDE', userId),
  ]);
  const hiddenTripsOwnedByRestrictedUsers = hiddenUsers.length
    ? await prisma.trip.findMany({ where: { creatorId: { in: hiddenUsers } }, select: { id: true } })
    : [];
  const allHiddenTrips = [...new Set([...hiddenTrips, ...hiddenTripsOwnedByRestrictedUsers.map((trip) => trip.id)])];
  const linkedHiddenGuideBookings = hiddenUsers.length || hiddenGuides.length || allHiddenTrips.length
    ? await prisma.booking.findMany({
        where: { type: 'GUIDE', OR: [
          ...(hiddenUsers.length ? [{ userId: { in: hiddenUsers } }, { guide: { userId: { in: hiddenUsers } } }] : []),
          ...(hiddenGuides.length ? [{ guideProfileId: { in: hiddenGuides } }] : []),
          ...(allHiddenTrips.length ? [{ tripId: { in: allHiddenTrips } }] : []),
        ] },
        select: { id: true },
      })
    : [];
  const allHiddenGuideBookings = [...new Set([...hiddenGuideBookings, ...linkedHiddenGuideBookings.map((booking) => booking.id)])];
  return { AND: [
    { guideProfileId: { notIn: hiddenGuides } },
    { guide: { is: { userId: { notIn: hiddenUsers } } } },
    { OR: [{ reviewerId: null }, { reviewerId: { notIn: hiddenUsers } }] },
    { OR: [{ tripId: null }, { tripId: { notIn: allHiddenTrips } }] },
    { OR: [{ bookingId: null }, { bookingId: { notIn: allHiddenGuideBookings } }] },
  ] };
}

/** Additional gate only. Callers still perform their normal ownership,
 * privacy, membership, role, and booking checks independently. */
export async function canAccessDemoEntity(
  entityType: DemoEntityType,
  entityId: string,
  userId: string | null | undefined,
  administrator = false,
): Promise<boolean> {
  if (administrator) return true;
  if (!(await canReadArchivedEntity(entityType, entityId, userId))) return false;
  const restriction = await prisma.demoEntity.findUnique({
    where: { entityType_entityId: { entityType, entityId } },
    select: { id: true },
  });
  if (!restriction) return true;
  if ((await ownedDemoEntityIds(entityType, userId)).has(entityId)) return true;
  if (!userId) return false;
  const grant = await prisma.demoEntityAccess.findUnique({
    where: { entityType_entityId_userId: { entityType, entityId, userId } },
    select: { id: true },
  });
  return Boolean(grant);
}

export async function canAccessDemoComponent(
  componentId: (typeof DEMO_COMPONENTS)[number],
  userId: string | null | undefined,
  administrator = false,
): Promise<boolean> {
  return canAccessDemoEntity('APP_COMPONENT', componentId, userId, administrator);
}

/** Chat is a related-entity surface: guard its linked trip and every account
 * whose identity or messages would be disclosed through the room. */
export async function canAccessDemoChatRoom(roomId: string, userId: string, administrator = false): Promise<boolean> {
  if (administrator) return true;
  const account = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, safetyStatus: { select: { suspended: true } } } });
  if (account?.safetyStatus?.suspended) return false;
  if (account?.role === 'ADMIN') return true;
  const room = await prisma.chatRoom.findUnique({
    where: { id: roomId },
    select: {
      tripId: true, trip: { select: { creatorId: true } },
      guideAssignment: { select: { guideProfileId: true, guideProfile: { select: { userId: true } }, tripTimelineStop: { select: { tripId: true, trip: { select: { creatorId: true } } } } } },
      inquiryTripId: true, inquiryTrip: { select: { creatorId: true } },
      inquiryUserId: true, dmUserAId: true, dmUserBId: true,
      members: { select: { userId: true, guideOnly: true } },
    },
  });
  if (!room) return false;
  if (room.guideAssignment) {
    const proposal = room.guideAssignment;
    if (!(await canAccessDemoEntity('TRIP', proposal.tripTimelineStop.tripId, userId)) ||
        !(await canAccessDemoEntity('GUIDE', proposal.guideProfileId, userId)) ||
        !(await canAccessDemoEntity('USER', proposal.guideProfile.userId, userId)) ||
        !(await canAccessDemoEntity('USER', proposal.tripTimelineStop.trip.creatorId, userId))) return false;
  }
  if (room.members.some(member => member.userId === userId && member.guideOnly) &&
      !(await guideMembershipAllowed(roomId, userId))) return false;
  const guideUsers = room.members.filter(member => member.guideOnly).map(member => member.userId);
  if (guideUsers.length) {
    const profiles = await prisma.guideProfile.findMany({ where: { userId: { in: guideUsers } }, select: { id: true } });
    if (!(await Promise.all(profiles.map(guide => canAccessDemoEntity('GUIDE', guide.id, userId)))).every(Boolean)) return false;
  }
  const tripIds = [...new Set([room.tripId, room.inquiryTripId].filter((id): id is string => Boolean(id)))];
  const accountIds = [...new Set([
    room.trip?.creatorId, room.inquiryTrip?.creatorId, room.inquiryUserId,
    room.dmUserAId, room.dmUserBId, ...room.members.map((member) => member.userId),
  ].filter((id): id is string => Boolean(id)))];
  const [tripsAllowed, usersAllowed] = await Promise.all([
    Promise.all(tripIds.map((id) => canAccessDemoEntity('TRIP', id, userId))),
    Promise.all(accountIds.map((id) => canAccessDemoEntity('USER', id, userId))),
  ]);
  return tripsAllowed.every(Boolean) && usersAllowed.every(Boolean);
}

export async function emitDemoAwareChatRoomEvent<TPayload extends object>(
  io: { to: (room: string) => { emit: (event: string, payload: unknown) => unknown } } | null | undefined,
  roomId: string,
  event: string,
  payload: TPayload,
  excludeUserId?: string,
): Promise<void> {
  if (!io) return;
  const members = await prisma.chatRoomMember.findMany({ where: { chatRoomId: roomId }, select: { userId: true } });
  for (const member of members) {
    if (member.userId !== excludeUserId && await canAccessDemoChatRoom(roomId, member.userId)) {
      io.to(member.userId).emit(event, payload);
    }
  }
}

export async function emitDemoAwareUserEvent<TPayload extends object>(
  io: { to: (room: string) => { emit: (event: string, payload: unknown) => unknown } } | null | undefined,
  userIds: string[],
  event: string,
  payload: TPayload,
  context: Record<string, unknown> = {},
): Promise<void> {
  if (!io) return;
  const tripIds = Array.isArray(context.tripIds) ? context.tripIds.filter((id): id is string => typeof id === 'string') : [];
  for (const userId of [...new Set(userIds)]) {
    const allowed = tripIds.length
      ? (await Promise.all(tripIds.map((tripId) => canReceiveDemoEvent(userId, { ...context, tripId })))).every(Boolean)
      : await canReceiveDemoEvent(userId, context);
    if (allowed) io.to(userId).emit(event, payload);
  }
}

export async function canReceiveDemoEvent(userId: string, context: Record<string, unknown> = {}): Promise<boolean> {
  const account = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, safetyStatus: { select: { suspended: true } } } });
  if (account?.safetyStatus?.suspended) return false;
  if (account?.role === 'ADMIN') return true;
  let eventContext = context;
  const hasEntityContext = ['tripId', 'joinRequestId', 'bookingId', 'guideProfileId', 'guideAssignmentId', 'subjectUserId', 'chatRoomId', 'componentId', 'demoComponentId']
    .some((key) => typeof context[key] === 'string' && context[key]);
  const notificationId = typeof context.notificationId === 'string' ? context.notificationId :
    (typeof context.id === 'string' ? context.id : null);
  if (!hasEntityContext && notificationId) {
    const notification = await prisma.notification.findUnique({
      where: { id: notificationId },
      select: { guideProfileId: true, guideAssignmentId: true, tripId: true, joinRequestId: true, bookingId: true, subjectUserId: true, chatRoomId: true, demoComponentId: true },
    });
    if (notification) eventContext = {
      ...context,
      ...notification,
      componentId: notification.demoComponentId ?? context.componentId ?? context.demoComponentId,
    };
  }
  const id = (key: string) => typeof eventContext[key] === 'string' && eventContext[key] ? eventContext[key] as string : null;
  let tripId = id('tripId');
  let subjectUserId = id('subjectUserId');

  const joinRequestId = id('joinRequestId');
  if (joinRequestId) {
    const request = await prisma.joinRequest.findUnique({
      where: { id: joinRequestId },
      select: { id: true, userId: true, tripId: true, trip: { select: { creatorId: true } } },
    });
    if (!request) return false;
    const [bookingAllowed, tripAllowed, travellerAllowed, organizerAllowed] = await Promise.all([
      canAccessDemoEntity('TRIP_BOOKING', request.id, userId),
      canAccessDemoEntity('TRIP', request.tripId, userId),
      canAccessDemoEntity('USER', request.userId, userId),
      canAccessDemoEntity('USER', request.trip.creatorId, userId),
    ]);
    if (!bookingAllowed || !tripAllowed || !travellerAllowed || !organizerAllowed) return false;
    tripId = request.tripId;
    subjectUserId = request.userId;
  }

  const guideBookingId = id('bookingId');
  if (guideBookingId) {
    const booking = await prisma.booking.findUnique({
      where: { id: guideBookingId },
      select: { id: true, userId: true, tripId: true, guideProfileId: true, guide: { select: { userId: true } } },
    });
    if (!booking) return false;
    const checks = [
      canAccessDemoEntity('GUIDE_BOOKING', booking.id, userId),
      canAccessDemoEntity('USER', booking.userId, userId),
      ...(booking.guideProfileId ? [canAccessDemoEntity('GUIDE', booking.guideProfileId, userId)] : []),
      ...(booking.guide?.userId ? [canAccessDemoEntity('USER', booking.guide.userId, userId)] : []),
      ...(booking.tripId ? [canAccessDemoEntity('TRIP', booking.tripId, userId)] : []),
    ];
    if (!(await Promise.all(checks)).every(Boolean)) return false;
    if (booking.tripId) tripId = booking.tripId;
    subjectUserId = booking.userId;
  }

  const guideAssignmentId = id('guideAssignmentId');
  if (guideAssignmentId) {
    const assignment = await prisma.tripTimelineStopGuide.findUnique({ where: { id: guideAssignmentId }, select: { guideProfileId: true, guideProfile: { select: { userId: true } }, tripTimelineStop: { select: { tripId: true } } } });
    if (!assignment || !(await canAccessDemoEntity('GUIDE', assignment.guideProfileId, userId)) || !(await canAccessDemoEntity('USER', assignment.guideProfile.userId, userId))) return false;
    tripId = assignment.tripTimelineStop.tripId;
  }
  const guideProfileId = id('guideProfileId');
  if (guideProfileId) {
    const [profileAllowed, guide] = await Promise.all([
      canAccessDemoEntity('GUIDE', guideProfileId, userId),
      prisma.guideProfile.findUnique({ where: { id: guideProfileId }, select: { userId: true } }),
    ]);
    if (!profileAllowed || !guide || !(await canAccessDemoEntity('USER', guide.userId, userId))) return false;
  }

  if (tripId) {
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip || !(await canAccessDemoEntity('TRIP', tripId, userId)) ||
        !(await canAccessDemoEntity('USER', trip.creatorId, userId))) return false;
  }
  if (subjectUserId && !(await canAccessDemoEntity('USER', subjectUserId, userId))) return false;
  const componentId = id('componentId') ?? id('demoComponentId');
  const componentIds = [...new Set([
    componentId,
    ...(Array.isArray(eventContext.componentIds) ? eventContext.componentIds.filter((value): value is string => typeof value === 'string') : []),
  ].filter((value): value is string => Boolean(value)))];
  const supportedComponentIds = componentIds.filter((value) => (DEMO_COMPONENTS as readonly string[]).includes(value));
  if (!(await Promise.all(supportedComponentIds.map((value) =>
    canAccessDemoComponent(value as (typeof DEMO_COMPONENTS)[number], userId),
  ))).every(Boolean)) return false;
  const chatRoomId = id('chatRoomId');
  if (chatRoomId && !(await canAccessDemoChatRoom(chatRoomId, userId))) return false;
  return true;
}

/** Emit a live notification only after the same entity checks used by REST. */
export async function emitDemoAwareNotification<TPayload extends object>(
  io: { to: (room: string) => { emit: (event: string, payload: unknown) => unknown } } | null | undefined,
  userId: string,
  payload: TPayload,
): Promise<boolean> {
  if (!io || !(await canReceiveDemoEvent(userId, payload as Record<string, unknown>))) return false;
  io.to(userId).emit('notificationReceived', payload);
  return true;
}

/** A SQL-level visibility filter shared by the notification list and badges. */
export async function demoNotificationVisibilityWhere(userId: string, administrator = false): Promise<Prisma.NotificationWhereInput> {
  if (administrator) return {};
  const account = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (account?.role === 'ADMIN') return {};
  const [hiddenTrips, hiddenUsers, hiddenTripBookings, hiddenGuideBookings, hiddenGuides, hiddenComponents] = await Promise.all([
    hiddenDemoEntityIds('TRIP', userId),
    hiddenDemoEntityIds('USER', userId),
    hiddenDemoEntityIds('TRIP_BOOKING', userId),
    hiddenDemoEntityIds('GUIDE_BOOKING', userId),
    hiddenDemoEntityIds('GUIDE', userId),
    hiddenDemoEntityIds('APP_COMPONENT', userId),
  ]);
  const tripsOwnedByHiddenUsers = hiddenUsers.length ? await prisma.trip.findMany({
    where: { creatorId: { in: hiddenUsers } }, select: { id: true },
  }) : [];
  const allHiddenTrips = [...new Set([...hiddenTrips, ...tripsOwnedByHiddenUsers.map((trip) => trip.id)])];
  const [relatedJoinRequests, userJoinRequests, linkedGuideBookings, hiddenRooms] = await Promise.all([
    allHiddenTrips.length ? prisma.joinRequest.findMany({ where: { tripId: { in: allHiddenTrips } }, select: { id: true } }) : [],
    hiddenUsers.length ? prisma.joinRequest.findMany({ where: { userId: { in: hiddenUsers } }, select: { id: true } }) : [],
    hiddenUsers.length || hiddenGuides.length ? prisma.booking.findMany({
      where: { type: 'GUIDE', OR: [
        ...(hiddenUsers.length ? [{ userId: { in: hiddenUsers } }, { guide: { userId: { in: hiddenUsers } } }] : []),
        ...(hiddenGuides.length ? [{ guideProfileId: { in: hiddenGuides } }] : []),
      ] },
      select: { id: true },
    }) : [],
    allHiddenTrips.length || hiddenUsers.length || hiddenGuides.length ? prisma.chatRoom.findMany({
      where: { OR: [
        ...(allHiddenTrips.length ? [{ tripId: { in: allHiddenTrips } }, { inquiryTripId: { in: allHiddenTrips } }] : []),
        ...(allHiddenTrips.length ? [{ guideAssignment: { tripTimelineStop: { tripId: { in: allHiddenTrips } } } }] : []),
        ...(hiddenGuides.length ? [{ guideAssignment: { guideProfileId: { in: hiddenGuides } } }] : []),
        ...(hiddenUsers.length ? [
          { inquiryUserId: { in: hiddenUsers } }, { dmUserAId: { in: hiddenUsers } }, { dmUserBId: { in: hiddenUsers } },
          { members: { some: { userId: { in: hiddenUsers } } } },
        ] : []),
      ] },
      select: { id: true },
    }) : [],
  ]);
  const hiddenRequestIds = [...new Set([
    ...hiddenTripBookings,
    ...relatedJoinRequests.map((request) => request.id),
    ...userJoinRequests.map((request) => request.id),
  ])];
  const hiddenGuideBookingIds = [...new Set([...hiddenGuideBookings, ...linkedGuideBookings.map((booking) => booking.id)])];
  const hiddenAssignments = hiddenGuides.length || hiddenUsers.length || allHiddenTrips.length ? await prisma.tripTimelineStopGuide.findMany({ where: { OR: [
    ...(hiddenGuides.length ? [{ guideProfileId: { in: hiddenGuides } }] : []),
    ...(hiddenUsers.length ? [{ guideProfile: { userId: { in: hiddenUsers } } }] : []),
    ...(allHiddenTrips.length ? [{ tripTimelineStop: { tripId: { in: allHiddenTrips } } }] : []),
  ] }, select: { id: true } }) : [];
  return { AND: [
    { OR: [{ guideProfileId: null }, { guideProfileId: { notIn: hiddenGuides } }] },
    { OR: [{ guideAssignmentId: null }, { guideAssignmentId: { notIn: hiddenAssignments.map(row => row.id) } }] },
    { OR: [{ tripId: null }, { tripId: { notIn: allHiddenTrips } }] },
    { OR: [{ joinRequestId: null }, { joinRequestId: { notIn: hiddenRequestIds } }] },
    { OR: [{ bookingId: null }, { bookingId: { notIn: hiddenGuideBookingIds } }] },
    { OR: [{ subjectUserId: null }, { subjectUserId: { notIn: hiddenUsers } }] },
    { OR: [{ chatRoomId: null }, { chatRoomId: { notIn: hiddenRooms.map((room) => room.id) } }] },
    { OR: [{ demoComponentId: null }, { demoComponentId: { notIn: hiddenComponents } }] },
  ] };
}
