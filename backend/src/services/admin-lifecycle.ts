import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { ApiError } from '../lib/http';
import { revalidateGuideAssignments, revalidateTripAssignments } from './guide-engagements';
type Tx = Prisma.TransactionClient;
export type LifecycleType = 'USER' | 'TRIP' | 'GUIDE';
export async function lifecyclePreview(tx: Tx, type: LifecycleType, id: string) {
  let title = id;
  let restricted = false;
  let state: unknown;
  const blockers: string[] = [];
  if (type === 'USER') {
    const user = await tx.user.findUnique({ where: { id }, include: { safetyStatus: true } });
    if (!user) throw new ApiError(404, 'NOT_FOUND', 'Account not found.');
    if (user.role === 'ADMIN') blockers.push('Administrator accounts cannot be suspended here.');
    title = user.email || user.phoneNumber || id;
    restricted = !!user.safetyStatus?.suspended;
    state = [user.updatedAt, user.role, user.safetyStatus];
  } else if (type === 'TRIP') {
    const trip = await tx.trip.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            requests: {
              where: { status: { in: ['PAYMENT_PENDING', 'PAYMENT_COMPLETED', 'ALLOCATION_PENDING', 'CONFIRMED'] } },
            },
            bookings: { where: { status: { in: ['PENDING', 'CONFIRMED'] } } },
          },
        },
      },
    });
    if (!trip) throw new ApiError(404, 'NOT_FOUND', 'Trip not found.');
    restricted = !!trip.archivedAt;
    title = trip.name;
    const assignments = await tx.tripTimelineStopGuide.count({
      where: { status: { in: ['PENDING', 'ACCEPTED'] }, tripTimelineStop: { tripId: id } },
    });
    if (!restricted && trip.endDate > new Date() && (trip._count.requests || trip._count.bookings || assignments))
      blockers.push(
        'Resolve active traveller bookings and guide requests or wait until this trip ends before archiving it. Payment and refund records will remain.',
      );
    state = [trip.updatedAt, trip.archivedAt, trip._count, assignments];
  } else {
    const guide = await tx.guideProfile.findUnique({ where: { id } });
    if (!guide) throw new ApiError(404, 'NOT_FOUND', 'Guide listing not found.');
    const bookings = await tx.booking.count({
      where: {
        guideProfileId: id,
        status: { in: ['PENDING', 'CONFIRMED'] },
        OR: [
          { endDate: { gte: new Date(Date.now() - 86_400_000) } },
          { endDate: null, travelDate: { gte: new Date(Date.now() - 86_400_000) } },
        ],
      },
    });
    const assignments = await tx.tripTimelineStopGuide.count({
      where: {
        guideProfileId: id,
        status: { in: ['PENDING', 'ACCEPTED'] },
        tripTimelineStop: { trip: { endDate: { gte: new Date() } } },
      },
    });
    restricted = !!guide.archivedAt;
    title = `Guide listing ${id}`;
    if (!restricted && (bookings || assignments))
      blockers.push('Resolve pending requests and upcoming guide engagements before archiving.');
    state = [guide.updatedAt, guide.archivedAt, bookings, assignments];
  }
  const action = restricted ? 'RESTORE' : type === 'USER' ? 'SUSPEND' : 'ARCHIVE';
  const fingerprint = `lifecycle:${action}:` + createHash('sha256').update(JSON.stringify(state)).digest('hex');
  return {
    entityType: type,
    entityId: id,
    title,
    actionLabel: action === 'RESTORE' ? 'Restore access' : action === 'SUSPEND' ? 'Suspend account' : 'Archive listing',
    action,
    restricted,
    canDelete: blockers.length === 0,
    confirmation: `${action} ${id}`,
    blockers,
    impact: [
      type === 'USER'
        ? 'Suspension blocks sign-in, API access and realtime activity. Existing sessions are revoked. Restoring requires the user to sign in again.'
        : 'Archiving removes this listing from public discovery and prevents new bookings. Existing records remain available to the admin and relevant participants.',
      'This action is reversible. Bookings, payments, refunds and audit history are retained.',
    ],
    fingerprint,
  };
}
export async function applyLifecycle(tx: Tx, type: LifecycleType, id: string, fingerprint: string, adminId: string) {
  if (type === 'TRIP') await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${id} FOR UPDATE`;
  if (type === 'TRIP')
    await tx.$queryRaw`SELECT "id" FROM "TripTimelineStop" WHERE "tripId" = ${id} ORDER BY "id" FOR UPDATE`;
  if (type === 'GUIDE') await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${id} FOR UPDATE`;
  if (type === 'USER') await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR UPDATE`;
  const preview = await lifecyclePreview(tx, type, id);
  if (preview.fingerprint !== fingerprint || !preview.canDelete)
    throw new ApiError(409, 'CONFLICT', preview.blockers.join(' ') || 'This record changed. Review it again.');
  const restricted = !preview.restricted;
  if (type === 'USER') {
    await tx.userSafetyStatus.upsert({
      where: { userId: id },
      create: { userId: id, suspended: restricted, reason: 'Owner admin lifecycle review', sessionVersion: 1 },
      update: { suspended: restricted, reason: 'Owner admin lifecycle review', sessionVersion: { increment: 1 } },
    });
    await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    const guide = await tx.guideProfile.findUnique({ where: { userId: id }, select: { id: true } });
    if (guide) {
      await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guide.id} FOR UPDATE`;
      await revalidateGuideAssignments(tx, guide.id);
    }
  } else if (type === 'TRIP') {
    await tx.trip.update({ where: { id }, data: { archivedAt: restricted ? new Date() : null } });
    await revalidateTripAssignments(tx, id);
  } else {
    await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${id} FOR UPDATE`;
    await tx.guideProfile.update({ where: { id }, data: { archivedAt: restricted ? new Date() : null } });
    await revalidateGuideAssignments(tx, id);
  }
  await tx.portalAdminLog.create({ data: { adminId, action: `ADMIN_${preview.action}:${type}:${id}` } });
  return { restricted, action: preview.action };
}
