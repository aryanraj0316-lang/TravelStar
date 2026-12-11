import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { ApiError } from '../lib/http';
import { guideCoversStop } from './guide-route-matching';
import { guideContextHash } from './guide-assignment-context';
import { ensureGuideGroup, removeUnusedGuideGroup } from './guide-group';
import { requireApprovedGuide } from './guide-identity';
type Tx = Prisma.TransactionClient;

export async function assignmentContext(tx: Tx, stopId: string, guideId: string) {
  const [stop, guide] = await Promise.all([
    tx.tripTimelineStop.findUnique({ where: { id: stopId }, include: { trip: true } }),
    tx.guideProfile.findUnique({
      where: { id: guideId },
      include: { serviceZones: { orderBy: { id: 'asc' } }, user: { select: { safetyStatus: true } } },
    }),
  ]);
  if (!stop || !guide) throw new ApiError(404, 'NOT_FOUND', 'Guide or trip stop no longer exists.');
  const valid =
    !stop.trip.archivedAt &&
    stop.trip.status === 'ACTIVE' &&
    !guide.archivedAt &&
    !guide.user.safetyStatus?.suspended &&
    guide.verifiedStatus === 'VERIFIED' &&
    !!guide.identitySubmittedAt &&
    (!guide.licenseNumber || guide.licenseReviewStatus === 'APPROVED') &&
    guideCoversStop(guide, stop);
  const hash = guideContextHash(stop, guideId);
  return { stop, guide, hash, valid };
}

export async function revalidateGuideAssignments(tx: Tx, guideId: string) {
  const assignments = await tx.tripTimelineStopGuide.findMany({
    where: { guideProfileId: guideId, status: { in: ['PENDING', 'ACCEPTED'] } },
  });
  for (const row of assignments) {
    const context = await assignmentContext(tx, row.tripTimelineStopId, guideId);
    if (row.status === 'ACCEPTED' && context.stop.trip.endDate < new Date()) continue;
    if (!context.valid || context.hash !== row.contextHash) {
      await tx.tripTimelineStopGuide.update({
        where: { id: row.id },
        data: { status: 'NEEDS_REVIEW', customAmount: null, revision: randomUUID() },
      });
      await removeUnusedGuideGroup(tx, context.stop.tripId, context.guide.userId);
      await tx.notification.createMany({
        data: [context.stop.trip.creatorId, context.guide.userId].map((userId) => ({
          userId,
          tripId: context.stop.tripId,
          guideAssignmentId: row.id,
          type: 'TRIP' as const,
          title: userId === context.guide.userId ? 'Guide request needs review' : 'Guide assignment needs review',
          content:
            'Trip details, approval or service coverage changed. Send and accept a fresh guide request before relying on this assignment.',
          time: 'Just now',
        })),
      });
    }
  }
}
export async function revalidateTripAssignments(tx: Tx, tripId: string) {
  const rows = await tx.tripTimelineStopGuide.findMany({
    where: { tripTimelineStop: { tripId }, status: { in: ['PENDING', 'ACCEPTED'] } },
    select: { guideProfileId: true },
    distinct: ['guideProfileId'],
    orderBy: { guideProfileId: 'asc' },
  });
  for (const row of rows) {
    await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${row.guideProfileId} FOR UPDATE`;
    await revalidateGuideAssignments(tx, row.guideProfileId);
  }
}
function dayBounds(start: Date, end: Date) {
  const startDay = new Date(start.getTime() + 19_800_000);
  const endDay = new Date(end.getTime() + 19_800_000);
  return {
    start: new Date(Date.UTC(startDay.getUTCFullYear(), startDay.getUTCMonth(), startDay.getUTCDate()) - 19_800_000),
    end: new Date(Date.UTC(endDay.getUTCFullYear(), endDay.getUTCMonth(), endDay.getUTCDate() + 1) - 19_800_001),
  };
}
export async function assertGuideAvailable(
  tx: Tx,
  guideId: string,
  startDate: Date,
  endDate: Date,
  sameTripId?: string | null,
) {
  const bounds = dayBounds(startDate, endDate);
  await revalidateGuideAssignments(tx, guideId);
  const booking = await tx.booking.findFirst({
    where: {
      guideProfileId: guideId,
      status: 'CONFIRMED',
      travelDate: { lte: bounds.end },
      OR: [{ endDate: { gte: bounds.start } }, { endDate: null, travelDate: { gte: bounds.start } }],
      ...(sameTripId ? { AND: [{ OR: [{ tripId: null }, { tripId: { not: sameTripId } }] }] } : {}),
    },
    select: { id: true },
  });
  const assignment = await tx.tripTimelineStopGuide.findFirst({
    where: {
      guideProfileId: guideId,
      status: 'ACCEPTED',
      tripTimelineStop: {
        trip: {
          startDate: { lte: bounds.end },
          endDate: { gte: bounds.start },
          ...(sameTripId ? { id: { not: sameTripId } } : {}),
        },
      },
    },
    select: { id: true },
  });
  if (booking || assignment)
    throw new ApiError(409, 'CONFLICT', 'This guide has already accepted work on these dates.');
}
export async function requestGuideAssignment(
  tx: Tx,
  tripId: string,
  stopId: string,
  guideId: string,
  amount?: number,
  note?: string,
) {
  await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
  await requireApprovedGuide(tx, guideId);
  await tx.$queryRaw`SELECT "id" FROM "TripTimelineStop" WHERE "id" = ${stopId} FOR UPDATE`;
  const context = await assignmentContext(tx, stopId, guideId);
  if (context.stop.tripId !== tripId || !context.valid || context.stop.trip.endDate < new Date())
    throw new ApiError(409, 'CONFLICT', 'This guide does not cover this active trip stop.');
  await assertGuideAvailable(tx, guideId, context.stop.trip.startDate, context.stop.trip.endDate, tripId);
  const current = await tx.tripTimelineStopGuide.findUnique({
    where: { tripTimelineStopId_guideProfileId: { tripTimelineStopId: stopId, guideProfileId: guideId } },
  });
  if (current && ['PENDING', 'ACCEPTED'].includes(current.status))
    throw new ApiError(
      409,
      'CONFLICT',
      'A current request or accepted assignment already exists. Cancel it before changing the offer.',
    );
  const offeredAmount =
    amount === undefined
      ? new Decimal(context.guide.dailyRate).mul(Math.max(1, context.stop.stayDays))
      : new Decimal(amount);
  if (offeredAmount.lt(0) || offeredAmount.gt(10_000_000) || offeredAmount.decimalPlaces() > 2)
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      'The fee offer must be between zero and ₹10,000,000, with at most two decimal places.',
    );
  const data = {
    offeredAmount,
    customAmount: null,
    note: note ?? null,
    status: 'PENDING' as const,
    contextHash: context.hash,
    revision: randomUUID(),
    decisionAt: null,
  };
  return tx.tripTimelineStopGuide.upsert({
    where: { tripTimelineStopId_guideProfileId: { tripTimelineStopId: stopId, guideProfileId: guideId } },
    create: { tripTimelineStopId: stopId, guideProfileId: guideId, ...data },
    update: data,
  });
}
export async function decideGuideAssignment(
  tx: Tx,
  assignmentId: string,
  userId: string,
  revision: string,
  decision: 'ACCEPTED' | 'DECLINED',
) {
  const row = await tx.tripTimelineStopGuide.findUnique({
    where: { id: assignmentId },
    include: { guideProfile: { select: { userId: true } }, tripTimelineStop: { select: { tripId: true } } },
  });
  if (!row || row.guideProfile.userId !== userId) throw new ApiError(404, 'NOT_FOUND', 'Guide request not found.');
  await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${row.tripTimelineStop.tripId} FOR UPDATE`;
  await requireApprovedGuide(tx, row.guideProfileId);
  await revalidateGuideAssignments(tx, row.guideProfileId);
  const current = await tx.tripTimelineStopGuide.findUniqueOrThrow({ where: { id: assignmentId } });
  if (current.status !== 'PENDING' || current.revision !== revision)
    throw new ApiError(409, 'CONFLICT', 'The request changed. Reload it before responding.');
  const context = await assignmentContext(tx, row.tripTimelineStopId, row.guideProfileId);
  if (!context.valid || context.hash !== current.contextHash || context.stop.trip.endDate < new Date())
    throw new ApiError(
      409,
      'CONFLICT',
      'The trip or your service area changed. Ask the organizer to send a fresh request.',
    );
  if (decision === 'ACCEPTED' && current.customAmount !== null)
    throw new ApiError(409, 'CONFLICT', 'Wait for the organizer to respond to your custom rate.');
  if (decision === 'ACCEPTED')
    await assertGuideAvailable(
      tx,
      row.guideProfileId,
      context.stop.trip.startDate,
      context.stop.trip.endDate,
      context.stop.tripId,
    );
  const updated = await tx.tripTimelineStopGuide.update({
    where: { id: assignmentId },
    data: { status: decision, ...(decision === 'DECLINED' ? { customAmount: null } : {}), decisionAt: new Date(), revision: randomUUID() },
  });
  const groupJoin = decision === 'ACCEPTED' ? await ensureGuideGroup(tx, context.stop.tripId, userId, true) : null;
  return { updated, groupJoin };
}

export async function changeGuideRate(
  tx: Tx,
  assignmentId: string,
  actorId: string,
  revision: string,
  action: { amount: number } | { decision: 'ACCEPTED' | 'DECLINED' },
) {
  const row = await tx.tripTimelineStopGuide.findUnique({
    where: { id: assignmentId },
    include: { guideProfile: true, tripTimelineStop: { include: { trip: true } } },
  });
  const isGuide = 'amount' in action;
  if (!row || (isGuide ? row.guideProfile.userId !== actorId : row.tripTimelineStop.trip.creatorId !== actorId))
    throw new ApiError(404, 'NOT_FOUND', 'Guide proposal not found.');
  await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${row.tripTimelineStop.tripId} FOR UPDATE`;
  await requireApprovedGuide(tx, row.guideProfileId);
  await revalidateGuideAssignments(tx, row.guideProfileId);
  const current = await tx.tripTimelineStopGuide.findUniqueOrThrow({ where: { id: assignmentId } });
  const context = await assignmentContext(tx, row.tripTimelineStopId, row.guideProfileId);
  if (
    current.status !== 'PENDING' ||
    current.revision !== revision ||
    !context.valid ||
    current.contextHash !== context.hash ||
    context.stop.trip.endDate < new Date()
  )
    throw new ApiError(409, 'CONFLICT', 'This proposal changed. Refresh before responding.');
  if (isGuide) {
    const amount = new Decimal(action.amount);
    if (amount.lt(0) || amount.gt(10_000_000) || amount.decimalPlaces() > 2)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Enter a valid trip fee with at most two decimal places.');
    const updated = await tx.tripTimelineStopGuide.update({
      where: { id: assignmentId },
      data: { customAmount: amount, revision: randomUUID() },
    });
    return { updated, groupJoin: null };
  }
  if (current.customAmount === null)
    throw new ApiError(409, 'CONFLICT', 'There is no custom rate awaiting your decision.');
  if (action.decision === 'ACCEPTED')
    await assertGuideAvailable(
      tx,
      row.guideProfileId,
      context.stop.trip.startDate,
      context.stop.trip.endDate,
      context.stop.tripId,
    );
  const updated = await tx.tripTimelineStopGuide.update({
    where: { id: assignmentId },
    data: {
      status: action.decision,
      ...(action.decision === 'ACCEPTED' ? { offeredAmount: current.customAmount } : {}),
      customAmount: null,
      revision: randomUUID(),
      decisionAt: new Date(),
    },
  });
  const groupJoin = action.decision === 'ACCEPTED' ? await ensureGuideGroup(tx, context.stop.tripId, row.guideProfile.userId, true) : null;
  return { updated, groupJoin };
}
