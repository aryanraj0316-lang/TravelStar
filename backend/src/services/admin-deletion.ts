import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Prisma } from '@prisma/client';
import { portalDeletionKey } from './admin-portal-session';
import { eraseAccount } from './account-erasure';
import { guideDeletionScope, removeGuideListing } from './admin-guide-deletion';
import { ApiError } from '../lib/http';

export const DELETABLE_TYPES = [
  'USER',
  'TRIP',
  'GUIDE',
  'STORY',
  'DESTINATION',
  'TRIP_BOOKING',
  'GUIDE_BOOKING',
] as const;
export type DeletionType = (typeof DELETABLE_TYPES)[number];
type Tx = Prisma.TransactionClient;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function deletionPreview(tx: Tx, type: DeletionType, id: string, deletingGuide = false) {
  const blockers: string[] = [];
  const impact: string[] = [];
  let row: unknown;
  let title = id;
  let guideScope: Awaited<ReturnType<typeof guideDeletionScope>> = null;
  if (type === 'TRIP') {
    const trip = await tx.trip.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            requests: true,
            bookings: true,
            expenses: true,
            quotes: true,
            reviews: true,
            inquiryRooms: true,
            members: true,
          },
        },
      },
    });
    row = trip;
    if (trip) {
      title = trip.name;
      const others = await tx.tripMember.count({ where: { tripId: id, userId: { not: trip.creatorId } } });
      const assignments = await tx.tripTimelineStopGuide.count({ where: { tripTimelineStop: { tripId: id } } });
      row = { trip, others, assignments };
      if (
        others ||
        assignments ||
        trip._count.requests ||
        trip._count.bookings ||
        trip._count.expenses ||
        trip._count.quotes ||
        trip._count.reviews ||
        trip._count.inquiryRooms
      )
        blockers.push(
          'This trip has travellers, requests, bookings, expenses, guide assignments, quotes, reviews or enquiries. Preserve its history; use Demo Mode instead.',
        );
      impact.push('Permanently removes the trip, route, checklist, likes, organizer agreement and its group chat.');
    }
  } else if (type === 'USER') {
    const user = await tx.user.findUnique({
      where: { id },
      include: {
        wallet: true,
        guideProfile: {
          include: {
            _count: { select: { bookings: true, quotes: true, reviews: true, timelineStopAssignments: true } },
          },
        },
        _count: {
          select: {
            createdTrips: true,
            createdGroups: true,
            joinRequests: true,
            tripMemberships: true,
            bookings: true,
            transactions: true,
            tripPaymentOrders: true,
            expensesPaid: true,
            tripExpensesPaid: true,
            tripExpenseShares: true,
          },
        },
      },
    });
    row = user
      ? {
          id: user.id,
          updatedAt: user.updatedAt,
          role: user.role,
          counts: user._count,
          wallet: user.wallet,
          guideUpdatedAt: user.guideProfile?.updatedAt,
          guideCounts: user.guideProfile?._count,
        }
      : null;
    if (user) {
      title = user.email || user.phoneNumber || user.id;
      if (user.role === 'ADMIN') blockers.push('Administrator accounts cannot be deleted here.');
      if (
        Object.values(user._count).some((n) => n > 0) ||
        (user.guideProfile && Object.values(user.guideProfile._count).some((n) => n > 0))
      )
        blockers.push(
          'This account has trips, travel participation, financial history or guide engagements. Those records must be preserved; use Demo Mode instead.',
        );
      if (user.wallet && (Number(user.wallet.balance) !== 0 || user.wallet.rewardPoints !== 0))
        blockers.push('This account has a wallet balance or reward points.');
      impact.push(
        'Permanently erases the account, profile, guide listing and private ID documents, posts and personal messages. Signs the account out. Uploaded-media erasure is queued.',
      );
    }
  } else if (type === 'GUIDE') {
    guideScope = await guideDeletionScope(tx, id, deletingGuide);
    row = guideScope;
    if (guideScope) {
      const { guide, assignments, bookings, quotes, proposalRoomIds, messageCount, financialBookings } = guideScope;
      title = [guide.user.profile?.firstName, guide.user.profile?.lastName].filter(Boolean).join(' ') || 'Guide listing';
      impact.push(
        'Permanently removes this listing, its packages, reels, service areas and private identity documents.',
        `${assignments.length} trip assignments, ${bookings.length} guide bookings, ${quotes.length} quotes and ${guide._count.reviews} reviews will disappear from guide, organizer and customer records.`,
        `${proposalRoomIds.length} proposal chats and ${messageCount} messages will be erased, including this guide’s messages and guide-join announcements in affected trip groups. Guide-only group access will be removed.`,
        'The user account, independent trip memberships and unrelated chats are kept.',
      );
      if (financialBookings.length) impact.push(
        `${financialBookings.length} guide bookings have financial history. Their payment references are retained privately for reconciliation. Deletion does not issue a refund.`,
      );
    }
  } else if (type === 'TRIP_BOOKING') {
    const booking = await tx.joinRequest.findUnique({
      where: { id },
      include: { _count: { select: { paymentOrders: true } } },
    });
    row = booking;
    if (booking) {
      if (!['CANCELLED', 'REJECTED'].includes(booking.status) || booking._count.paymentOrders)
        blockers.push('Only cancelled or rejected requests with no payment-order history can be deleted.');
      impact.push(
        'Permanently removes this cancelled/rejected request. Payment history is never deleted by this control.',
      );
    }
  } else if (type === 'GUIDE_BOOKING') {
    const booking = await tx.booking.findFirst({
      where: { id, type: 'GUIDE' },
      include: { _count: { select: { payments: true, reviews: true } } },
    });
    row = booking;
    if (booking) {
      if (
        booking.status !== 'CANCELLED' ||
        booking.paymentStatus !== 'PENDING' ||
        booking._count.payments ||
        booking._count.reviews
      )
        blockers.push('Only cancelled, unpaid guide bookings without payment or review history can be deleted.');
      impact.push('Permanently removes this cancelled, unpaid guide booking.');
    }
  } else if (type === 'STORY') {
    const story = await tx.travelStory.findUnique({ where: { id } });
    row = story;
    if (story) {
      title = story.title;
      impact.push('Removes the story, likes and views. Shared media is not deleted from other records.');
    }
  } else {
    const destination = await tx.destination.findUnique({ where: { id } });
    row = destination;
    if (destination) {
      title = destination.name;
      impact.push('Removes the destination and its saved-destination bookmarks.');
    }
  }
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'The selected record no longer exists.');
  return {
    entityType: type,
    entityId: id,
    title,
    blockers,
    impact,
    canDelete: blockers.length === 0,
    confirmation: `DELETE ${id}`,
    fingerprint: digest(row),
    ...(deletingGuide ? { guideScope } : {}),
  };
}

export function deletionTicket(preview: Awaited<ReturnType<typeof deletionPreview>>, bearer: string) {
  return jwt.sign(
    { type: preview.entityType, id: preview.entityId, fingerprint: preview.fingerprint, session: digest(bearer) },
    portalDeletionKey(),
    { algorithm: 'HS256', audience: 'admin-deletion', expiresIn: '5m', jwtid: randomUUID() },
  );
}
export function readDeletionTicket(ticket: string, bearer: string, type: DeletionType, id: string) {
  try {
    const payload = jwt.verify(ticket, portalDeletionKey(), { algorithms: ['HS256'], audience: 'admin-deletion' });
    if (
      typeof payload === 'string' ||
      payload.type !== type ||
      payload.id !== id ||
      payload.session !== digest(bearer) ||
      typeof payload.fingerprint !== 'string' ||
      !payload.jti
    )
      throw Error();
    return { fingerprint: payload.fingerprint, jti: payload.jti };
  } catch {
    throw new ApiError(409, 'CONFLICT', 'Deletion review expired or changed. Review the record again.');
  }
}

export async function deleteReviewedEntity(
  tx: Tx,
  type: DeletionType,
  id: string,
  fingerprint: string,
  jti: string,
  adminId: string,
) {
  if (type === 'TRIP') await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${id} FOR UPDATE`;
  if (type === 'GUIDE') await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${id} FOR UPDATE`;
  if (type === 'USER') await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR UPDATE`;
  if (type === 'TRIP') await tx.$queryRaw`SELECT "id" FROM "TripTimelineStop" WHERE "tripId" = ${id} ORDER BY "id" FOR UPDATE`;
  if (type === 'USER') {
    const guide = await tx.guideProfile.findUnique({ where: { userId: id }, select: { id: true } });
    if (guide) await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guide.id} FOR UPDATE`;
  }
  const preview = await deletionPreview(tx, type, id, type === 'GUIDE');
  if (preview.fingerprint !== fingerprint)
    throw new ApiError(409, 'CONFLICT', 'The record changed. Review its current details before deleting.');
  if (!preview.canDelete) throw new ApiError(409, 'CONFLICT', preview.blockers.join(' '));
  if (await tx.portalAdminLog.count({ where: { action: `ADMIN_DELETE_USED:${jti}` } }))
    throw new ApiError(409, 'CONFLICT', 'This deletion review has already been used.');
  const related: Array<{ entityType: string; entityId: string }> = [{ entityType: type, entityId: id }];
  if (type === 'USER') {
    const guide = await tx.guideProfile.findUnique({ where: { userId: id }, select: { id: true } });
    if (guide) related.push({ entityType: 'GUIDE', entityId: guide.id });
    const stories = await tx.travelStory.findMany({ where: { userId: id }, select: { id: true } });
    related.push(...stories.map((s) => ({ entityType: 'STORY', entityId: s.id })));
    await eraseAccount(id, tx);
  } else if (type === 'TRIP') {
    await tx.chatRoom.deleteMany({ where: { OR: [{ tripId: id }, { inquiryTripId: id }] } });
    await tx.notification.deleteMany({ where: { tripId: id } });
    await tx.mapPin.deleteMany({ where: { type: 'GROUP', targetId: id } });
    await tx.trip.delete({ where: { id } });
  } else if (type === 'GUIDE' && preview.guideScope) {
    await removeGuideListing(tx, preview.guideScope);
  } else if (type === 'STORY') await tx.travelStory.delete({ where: { id } });
  else if (type === 'DESTINATION') await tx.destination.delete({ where: { id } });
  else if (type === 'TRIP_BOOKING') {
    await tx.notification.deleteMany({ where: { joinRequestId: id } });
    await tx.joinRequest.delete({ where: { id } });
  } else await tx.booking.delete({ where: { id } });
  await tx.demoEntity.deleteMany({ where: { OR: related } });
  await tx.portalAdminLog.createMany({
    data: [
      { adminId, action: `ADMIN_DELETE_USED:${jti}` },
      { adminId, action: `ADMIN_ENTITY_DELETED:${type}:${id}` },
    ],
  });
}
