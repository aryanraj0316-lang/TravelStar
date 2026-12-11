import type { Message, Prisma } from '@prisma/client';
import type { Server } from 'socket.io';
import prisma from './db';
import { canReceiveDemoEvent, emitDemoAwareUserEvent } from './demo-visibility';
import { blockedBetween } from './content-safety';
import { logger } from '../lib/logger';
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
export async function ensureGuideGroup(db: Db, tripId: string, userId: string, announce = false) {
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
  const added = await db.chatRoomMember.createMany({
    data: [{ chatRoomId: room.id, userId, guideOnly: true }],
    skipDuplicates: true,
  });
  let message: Message | null = null;
  if (announce && added.count) {
    const guide = await db.user.findUnique({ where: { id: userId }, select: { profile: true } });
    const name = [guide?.profile?.firstName, guide?.profile?.lastName].filter(Boolean).join(' ') || 'A guide';
    message = await db.message.create({ data: {
      chatRoomId: room.id, senderId: trip.creatorId, subjectUserId: userId,
      content: `${name} joined the group as a guide.`, isSystem: true, unreadForSubject: true, mediaType: 'NONE',
    } });
  }
  return { chatRoomId: room.id, tripId, tripName: trip.name, userId, message };
}

export async function deliverGuideGroupJoin(io: Server | undefined, join: Awaited<ReturnType<typeof ensureGuideGroup>> | null) {
  if (!join?.message || !io) return;
  const { message, chatRoomId, tripId, tripName, userId } = join;
  const timestamp = message.createdAt.toISOString();
  const broadcast = async () => {
    const [guide, members] = await Promise.all([
      prisma.guideProfile.findUnique({ where: { userId }, select: { id: true } }),
      prisma.chatRoomMember.findMany({ where: { chatRoomId }, select: { userId: true } }),
    ]);
    if (!guide) return;
    const context = { chatRoomId, guideProfileId: guide.id, subjectUserId: userId };
    await Promise.all(members.map(async member => {
      if (!(await canReceiveDemoEvent(member.userId, context))) return;
      if (member.userId !== userId && await blockedBetween(member.userId, userId)) return;
      io.to(member.userId).emit('messageReceived', { roomId: chatRoomId, message: {
        id: message.id, senderId: message.senderId, senderName: 'System', senderRole: 'SYSTEM',
        content: message.content, timestamp, createdAt: timestamp, mediaType: 'NONE', isSystem: true,
      } });
    }));
  };
  const results = await Promise.allSettled([
    emitDemoAwareUserEvent(io, [userId], 'addedToChat', { chatRoomId, tripId, tripName }, { chatRoomId, subjectUserId: userId }),
    broadcast(),
  ]);
  if (results.some(result => result.status === 'rejected'))
    logger.warn({ chatRoomId }, '[Guides] Saved group join could not be delivered live.');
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
