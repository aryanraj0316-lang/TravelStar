import { Prisma } from '@prisma/client';
import { legacyChatKey } from '../lib/object-storage';
import { managedMediaSource, mediaLinks } from './media-access';

type Tx = Prisma.TransactionClient;

export async function guideDeletionScope(tx: Tx, id: string, lockRooms = false) {
  const guide = await tx.guideProfile.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      updatedAt: true,
      licensePhotoUrl: true,
      reels: { orderBy: { id: 'asc' }, select: { videoUrl: true, thumbnailUrl: true } },
      user: { select: { profile: { select: { firstName: true, lastName: true } } } },
      identityVerification: { select: { revision: true } },
      _count: { select: { reviews: true, packages: true, reels: true, serviceZones: true } },
    },
  });
  if (!guide) return null;
  const userId = guide.userId;
  if (lockRooms)
    await tx.$queryRaw`
    SELECT "id" FROM "Booking" WHERE "guideProfileId" = ${id} AND "type" = 'GUIDE' ORDER BY "id" FOR UPDATE
  `;
  const [assignments, bookings, quotes] = await Promise.all([
    tx.tripTimelineStopGuide.findMany({
      where: { guideProfileId: id },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        updatedAt: true,
        tripTimelineStop: { select: { tripId: true } },
      },
    }),
    tx.booking.findMany({
      where: { guideProfileId: id, type: 'GUIDE' },
      orderBy: { id: 'asc' },
      include: {
        payments: { orderBy: { id: 'asc' } },
      },
    }),
    tx.guideQuote.findMany({
      where: { guideProfileId: id },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        updatedAt: true,
        trip: { select: { id: true, name: true, creatorId: true } },
      },
    }),
  ]);
  const assignmentIds = assignments.map((row) => row.id);
  const bookingIds = bookings.map((row) => row.id);
  const rooms = await tx.chatRoom.findMany({
    where: {
      OR: [
        { guideAssignmentId: { in: assignmentIds } },
        { tripId: { in: [...new Set(assignments.map((row) => row.tripTimelineStop.tripId))] } },
        { isGroup: true, members: { some: { userId, guideOnly: true } } },
      ],
    },
    orderBy: { id: 'asc' },
    select: { id: true, guideAssignmentId: true },
  });
  // Serialize against message and attachment writes and proposals recreating rooms.
  if (lockRooms && rooms.length)
    await tx.$queryRaw`
    SELECT "id" FROM "ChatRoom" WHERE "id" IN (${Prisma.join(rooms.map((room) => room.id))}) ORDER BY "id" FOR UPDATE
  `;
  const proposalRoomIds = rooms.filter((room) => room.guideAssignmentId).map((room) => room.id);
  const groupRoomIds = rooms.filter((room) => !room.guideAssignmentId).map((room) => room.id);
  const groupMembership = { chatRoomId: { in: groupRoomIds }, userId, guideOnly: true };
  const messageWhere: Prisma.MessageWhereInput = {
    OR: [
      { chatRoomId: { in: proposalRoomIds } },
      {
        chatRoomId: { in: groupRoomIds },
        OR: [
          { senderId: userId },
          { subjectUserId: userId, isSystem: true, content: { endsWith: ' joined the group as a guide.' } },
        ],
      },
    ],
  };
  const guideName = guide.user.profile?.firstName
    ? `${guide.user.profile.firstName} ${guide.user.profile.lastName || ''}`.trim()
    : 'A guide';
  const conflictingQuotes = quotes.length
    ? await tx.guideQuote.findMany({
        where: {
          tripId: { in: quotes.map((quote) => quote.trip.id) },
          guideProfileId: { not: id },
          guide: {
            user:
              guideName === 'A guide'
                ? { OR: [{ profile: null }, { profile: { firstName: '' } }] }
                : { profile: { firstName: guide.user.profile!.firstName, lastName: guide.user.profile!.lastName } },
          },
        },
        select: { tripId: true },
      })
    : [];
  const ambiguousTrips = new Set(conflictingQuotes.map((quote) => quote.tripId));
  const notices: Prisma.NotificationWhereInput = {
    OR: [
      { guideProfileId: id },
      { userId, category: 'GUIDE_REVIEW' },
      { guideAssignmentId: { in: assignmentIds } },
      { chatRoomId: { in: proposalRoomIds } },
      { bookingId: { in: bookingIds } },
      {
        guideProfileId: null,
        userId,
        tripId: { in: quotes.map((quote) => quote.trip.id) },
        title: { in: ['Your quote was accepted', 'Your quote was declined'] },
      },
      ...quotes
        .filter((quote) => !ambiguousTrips.has(quote.trip.id))
        .map(({ trip }) => ({
          guideProfileId: null,
          title: 'New guide quote',
          userId: trip.creatorId,
          tripId: trip.id,
          content: { startsWith: `${guideName} quoted ₹` },
        })),
    ],
  };
  const attachments: Prisma.ChatAttachmentWhereInput = {
    OR: [{ chatRoomId: { in: proposalRoomIds } }, { chatRoomId: { in: groupRoomIds }, ownerId: userId }],
  };
  const [messageCount, membershipCount, noticeCount, attachmentCount] = await Promise.all([
    tx.message.count({ where: messageWhere }),
    tx.chatRoomMember.count({ where: groupMembership }),
    tx.notification.count({ where: notices }),
    tx.chatAttachment.count({ where: attachments }),
  ]);
  const financialBookings = bookings.filter(
    (booking) => booking.payments.length || booking.paymentStatus !== 'PENDING',
  );
  return {
    guide,
    assignments,
    bookings,
    quotes,
    bookingIds,
    proposalRoomIds,
    groupRoomIds,
    groupMembership,
    messageWhere,
    notices,
    attachments,
    messageCount,
    membershipCount,
    noticeCount,
    attachmentCount,
    financialBookings,
  };
}

export async function removeGuideListing(tx: Tx, scope: NonNullable<Awaited<ReturnType<typeof guideDeletionScope>>>) {
  const { id, userId } = scope.guide;
  const legacyKeys = new Set<string>();
  for (const asset of await tx.chatAttachment.findMany({
    where: { AND: [scope.attachments, { legacyKey: { not: null } }] },
    select: { legacyKey: true },
  }))
    if (asset.legacyKey) legacyKeys.add(asset.legacyKey);
  for (const message of await tx.message.findMany({
    where: { AND: [scope.messageWhere, { mediaUrl: { startsWith: 'https://' } }] },
    select: { mediaUrl: true },
  })) {
    const key = message.mediaUrl && legacyChatKey(message.mediaUrl);
    if (key) legacyKeys.add(key);
  }
  if (legacyKeys.size)
    await tx.legacyChatMediaErasure.createMany({
      data: [...legacyKeys].map((key) => ({ key })),
      skipDuplicates: true,
    });

  if (scope.financialBookings.length)
    await tx.deletedGuideBookingLedger.createMany({
      data: scope.financialBookings.map((booking) => ({
        bookingId: booking.id,
        guideProfileId: id,
        customerId: booking.userId,
        amount: booking.amount,
        paymentStatus: booking.paymentStatus,
        bookedAt: booking.bookingDate,
        payments: booking.payments.map((payment) => ({
          id: payment.id,
          gateway: payment.gateway,
          gatewayTxnId: payment.gatewayTxnId,
          amount: payment.amount.toFixed(2),
          status: payment.status,
          couponCode: payment.couponCode,
          gstInvoiceId: payment.gstInvoiceId,
          createdAt: payment.createdAt.toISOString(),
          updatedAt: payment.updatedAt.toISOString(),
        })),
      })),
    });

  await tx.notification.deleteMany({ where: scope.notices });
  await tx.message.deleteMany({ where: scope.messageWhere });
  await tx.chatAttachment.deleteMany({ where: scope.attachments });
  await tx.chatRoomMember.updateMany({
    where: {
      ...scope.groupMembership,
      chatRoom: { trip: { OR: [{ creatorId: userId }, { members: { some: { userId } } }] } },
    },
    data: { guideOnly: false },
  });
  await tx.chatRoomMember.deleteMany({ where: scope.groupMembership });
  await tx.demoEntity.deleteMany({ where: { entityType: 'GUIDE_BOOKING', entityId: { in: scope.bookingIds } } });
  await tx.booking.deleteMany({ where: { guideProfileId: id, type: 'GUIDE' } });
  await tx.mapPin.deleteMany({ where: { type: 'GUIDE', targetId: { in: [id, userId] } } });
  // The profile lock also serializes with in-flight location writes. Leave the
  // user's ordinary sharing preference and any independent location alone.
  await tx.$queryRaw`SELECT "id" FROM "Profile" WHERE "userId" = ${userId} FOR UPDATE`;
  const active = await tx.profile.updateMany({
    where: { userId, guideLocationActive: true },
    data: { guideLocationActive: false },
  });
  if (active.count) await tx.liveLocation.deleteMany({ where: { userId } });
  await tx.guideProfile.delete({ where: { id } });
  const guideSources = new Set([
    scope.guide.licensePhotoUrl,
    ...scope.guide.reels.flatMap((reel) => [reel.videoUrl, reel.thumbnailUrl]),
  ]);
  for (const source of guideSources) {
    const media = source && managedMediaSource(source);
    if (
      source &&
      media &&
      !media.local &&
      media.key.startsWith(`guide-media/${userId}/`) &&
      !(await mediaLinks(source, tx)).length
    )
      await tx.deletedGuideMedia.upsert({
        where: { source },
        update: {},
        create: { source, eraseAfter: new Date(Date.now() + 10 * 60_000) },
      });
  }
}
