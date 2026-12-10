import type { Prisma } from '@prisma/client';
import prisma from './db';
import { guideContextHash } from './guide-assignment-context';
import { guideCoversStop } from './guide-route-matching';

type Db = Prisma.TransactionClient;
export async function acceptedTripGuides(db: Db, tripId: string) {
  const rows = await db.tripTimelineStopGuide.findMany({
    where: { status: 'ACCEPTED', tripTimelineStop: { tripId } },
    include: {
      tripTimelineStop: { include: { trip: true } },
      guideProfile: {
        include: { serviceZones: true, user: { select: { safetyStatus: true } } },
      },
    },
  });
  return rows.filter((row) => {
    const stop = row.tripTimelineStop,
      guide = row.guideProfile;
    if (guide.user.safetyStatus?.suspended) return false;
    if (stop.trip.endDate < new Date()) return true;
    return (
      !stop.trip.archivedAt &&
      stop.trip.status === 'ACTIVE' &&
      !guide.archivedAt &&
      guide.verifiedStatus === 'VERIFIED' &&
      !!guide.identitySubmittedAt &&
      (!guide.licenseNumber || guide.licenseReviewStatus === 'APPROVED') &&
      guideCoversStop(guide, stop) &&
      row.contextHash === guideContextHash(stop, guide.id)
    );
  });
}
export async function ensureGuideGroup(db: Db, tripId: string, userId: string) {
  const trip = await db.trip.findUniqueOrThrow({ where: { id: tripId }, select: { name: true, creatorId: true } });
  const room = await db.chatRoom.upsert({
    where: { tripId },
    create: { tripId, name: trip.name, isGroup: true },
    update: {},
  });
  await db.chatRoomMember.upsert({
    where: { chatRoomId_userId: { chatRoomId: room.id, userId: trip.creatorId } },
    create: { chatRoomId: room.id, userId: trip.creatorId },
    update: {},
  });
  await db.chatRoomMember.upsert({
    where: { chatRoomId_userId: { chatRoomId: room.id, userId } },
    create: { chatRoomId: room.id, userId, guideOnly: true },
    update: {},
  });
  return room.id;
}
export async function guideMembershipAllowed(roomId: string, userId: string) {
  const membership = await prisma.chatRoomMember.findUnique({
    where: { chatRoomId_userId: { chatRoomId: roomId, userId } },
    include: { chatRoom: { select: { tripId: true } } },
  });
  if (!membership?.guideOnly) return true;
  const tripId = membership.chatRoom.tripId;
  if (!tripId) return false;
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { creatorId: true, members: { where: { userId }, select: { id: true } } },
  });
  if (trip?.creatorId === userId || trip?.members.length) return true;
  return (await acceptedTripGuides(prisma, tripId)).some((row) => row.guideProfile.userId === userId);
}
export async function removeUnusedGuideGroup(db: Db, tripId: string, userId: string) {
  if ((await acceptedTripGuides(db, tripId)).some((row) => row.guideProfile.userId === userId)) return;
  const trip = await db.trip.findUnique({
    where: { id: tripId },
    select: {
      creatorId: true,
      members: { where: { userId }, select: { id: true } },
      chatRoom: { select: { id: true } },
    },
  });
  if (!trip?.chatRoom) return;
  const where = { chatRoomId: trip.chatRoom.id, userId, guideOnly: true };
  if (trip.creatorId === userId || trip.members.length)
    await db.chatRoomMember.updateMany({ where, data: { guideOnly: false } });
  else await db.chatRoomMember.deleteMany({ where });
}
