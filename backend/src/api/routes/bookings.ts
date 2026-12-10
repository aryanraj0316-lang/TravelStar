import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { ApiError } from '../../lib/http';
import prisma from '../../services/db';
import { logger } from '../../lib/logger';
import { requireUserId, isAdmin } from '../../lib/auth-context';
import { sendPushToUsers } from '../../lib/push';
import { hasGuideBookingEnded } from '../../services/guide-reviews';
import { buildPage, cursorFilter, cursorPageQuerySchema, takeWithLookahead } from '../../lib/pagination';
import { canAccessDemoComponent, canAccessDemoEntity, emitDemoAwareUserEvent, hiddenDemoEntityIds, isDemoAdministrator } from '../../services/demo-visibility';
import { requireApprovedGuide } from '../../services/guide-identity';
import { assertGuideAvailable } from '../../services/guide-engagements';

const router = Router();

router.param('id', (req, res, next, id) => {
  void (async () => {
    const booking = await prisma.booking.findUnique({
      where: { id },
      select: { id: true, type: true, guideProfileId: true, tripId: true, userId: true, guide: { select: { userId: true } } },
    });
    if (!booking) return next();
    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    const accessible = booking.type !== 'GUIDE' || (
      await canAccessDemoEntity('GUIDE_BOOKING', id, userId, admin) &&
      (!booking.guideProfileId || await canAccessDemoEntity('GUIDE', booking.guideProfileId, userId, admin)) &&
      (!booking.guide?.userId || await canAccessDemoEntity('USER', booking.guide.userId, userId, admin)) &&
      (!booking.userId || await canAccessDemoEntity('USER', booking.userId, userId, admin)) &&
      (!booking.tripId || await canAccessDemoEntity('TRIP', booking.tripId, userId, admin))
    );
    if (!accessible) return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Booking not found.' } });
    return next();
  })().catch(next);
});

async function createGuideBooking(data: Prisma.BookingUncheckedCreateInput & { guideProfileId: string; travelDate: Date; endDate?: Date | null }) {
  return prisma.$transaction(async (tx) => {
    if (data.tripId) {
      await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${data.tripId} FOR UPDATE`;
      if ((await tx.trip.findUnique({ where: { id: data.tripId }, select: { archivedAt: true } }))?.archivedAt) throw new ApiError(409, 'CONFLICT', 'This trip is archived and cannot accept new guide bookings.');
    }
    await requireApprovedGuide(tx, data.guideProfileId);
    await assertGuideAvailable(tx, data.guideProfileId, data.travelDate, data.endDate ?? data.travelDate, data.tripId);
    const clash = await tx.booking.findFirst({ where: {
      guideProfileId: data.guideProfileId,
      travelDate: { lte: data.endDate ?? data.travelDate },
      AND: [
        { OR: [{ endDate: { gte: data.travelDate } }, { endDate: null, travelDate: { gte: data.travelDate } }] },
        { OR: [{ status: 'CONFIRMED' }, { userId: data.userId, status: 'PENDING' }] },
      ],
    }, select: { id: true } });
    if (clash) throw new ApiError(409, 'CONFLICT', 'This guide is already booked, or you already have a pending request for these dates.');
    return tx.booking.create({ data });
  });
}

/**
 * Guide bookings.
 *
 * Until now nothing in the API could create a Booking row: the model was
 * only ever read (the earnings aggregation in guides.ts, and the
 * `activeGuiding` block on GET /guides/:id/live-status), so a traveller
 * could browse a guide's packages and then had nowhere to go, and a guide's
 * earnings screen could only ever show zero.
 *
 * v1 has no payment provider (payments/wallet were removed — see the note
 * in trips.ts), so this is deliberately a *request → the guide accepts or
 * declines* flow, the same shape as a trip join-request, rather than
 * pretending money moved. `paymentStatus` stays PENDING throughout; nothing
 * here claims a payment was taken.
 */

function toClientBooking(b: {
  id: string;
  userId: string;
  guideProfileId: string | null;
  travelDate: Date;
  bookingDate: Date;
  amount: { toString(): string };
  status: string;
  paymentStatus: string;
  endDate?: Date | null;
  scope?: string | null;
  tripId?: string | null;
  tripTimelineStopId?: string | null;
  note?: string | null;
}) {
  return {
    id: b.id,
    userId: b.userId,
    guideProfileId: b.guideProfileId,
    travelDate: b.travelDate.toISOString().split('T')[0],
    // Null on a single-day booking; callers read endDate ?? travelDate.
    endDate: b.endDate ? b.endDate.toISOString().split('T')[0] : null,
    scope: b.scope ?? null,
    tripId: b.tripId ?? null,
    tripTimelineStopId: b.tripTimelineStopId ?? null,
    note: b.note ?? null,
    bookingDate: b.bookingDate.toISOString(),
    // Money crosses the wire as a string (docs/CONVENTIONS.md §3).
    amount: b.amount.toString(),
    status: b.status,
    paymentStatus: b.paymentStatus,
  };
}

const createBookingSchema = z.object({
  packageId: z.string().uuid(),
  travelDate: z.coerce.date().refine((d) => d.getTime() > Date.now(), {
    message: 'travelDate must be in the future',
  }),
});

// Book a guide package. The price is read from the package server-side and
// never taken from the request body — same rule as the midway-join pricing
// in interactions.ts.
router.post('/', async (req, res) => {
  const parsed = createBookingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the booking details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  const userId = requireUserId(req);
  const { packageId, travelDate } = parsed.data;

  try {
    const pkg = await prisma.guidePackage.findUnique({
      where: { id: packageId },
      include: { guide: { select: { id: true, userId: true, identitySubmittedAt: true, verifiedStatus: true } } },
    });
    if (!pkg) {
      return res
        .status(404)
        .json({ ok: false, error: { code: 'PACKAGE_NOT_FOUND', message: 'That package is no longer available.' } });
    }
    if (pkg.guide.verifiedStatus !== 'VERIFIED' || !pkg.guide.identitySubmittedAt) {
      return res.status(409).json({
        ok: false,
        error: { code: 'GUIDE_REVIEW_PENDING', message: 'This guide is not available for bookings yet.' },
      });
    }
    if (pkg.guide.userId === userId) {
      return res
        .status(400)
        .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'You cannot book your own package.' } });
    }
    if (!(await canAccessDemoComponent('guide.publicListings', userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('GUIDE', pkg.guide.id, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', pkg.guide.userId, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'PACKAGE_NOT_FOUND', message: 'That package is no longer available.' } });
    }

    const booking = await createGuideBooking({
        userId,
        type: 'GUIDE',
        guideProfileId: pkg.guideProfileId,
        travelDate,
        amount: pkg.price,
        status: 'PENDING',
        paymentStatus: 'PENDING',
    });

    const traveller = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
    const travellerName = traveller?.profile
      ? `${traveller.profile.firstName} ${traveller.profile.lastName}`.trim()
      : (traveller?.email?.split('@')[0] ?? 'A traveller');

    // NotificationCategory has no BOOKING member yet, and adding one is a
    // schema migration rather than something to smuggle into this change —
    // so this lands as a plain TRIP-type notification, which is what the
    // bell already renders.
    const title = 'New booking request';
    const content = `${travellerName} requested ${pkg.title} for ${booking.travelDate.toISOString().split('T')[0]}.`;
    await prisma.notification.create({
      data: { userId: pkg.guide.userId, bookingId: booking.id, type: 'TRIP', title, content, time: 'Just now' },
    });
    await sendPushToUsers([pkg.guide.userId], 'TRIP', {
      title,
      body: content,
      data: { screen: 'bookings', bookingId: booking.id },
    });

    return res.status(201).json({ ok: true, data: toClientBooking(booking) });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('[Bookings] Create error:', err);
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Could not request this booking.' } });
  }
});

/**
 * Hire a guide directly, outside the package flow.
 *
 * The package route above answers "book this listed offering on this day".
 * This one answers the organizer's actual question: "come with us for these
 * dates / for this checkpoint / for the whole journey", which has no
 * package behind it and may span days.
 *
 * A hire never touches Trip.availableSeats. Seats are the travelling party's
 * capacity (services/trip-membership.ts owns that count); a hired guide is
 * staff, not a member taking someone's place — hiring one must not shrink
 * the group. There is deliberately no seat claim anywhere in this handler.
 */
const hireGuideSchema = z
  .object({
    guideProfileId: z.string().uuid(),
    tripId: z.string().uuid().optional(),
    tripTimelineStopId: z.string().uuid().optional(),
    scope: z.enum(['WHOLE_TRIP', 'CHECKPOINT', 'CUSTOM_DATES']),
    startDate: z.coerce.date().refine(d => d.getTime() >= new Date().setHours(0, 0, 0, 0), 'Choose today or a future date'),
    endDate: z.coerce.date().optional(),
    /// Agreed fee for the hire. Unlike a package booking (where the price is
    /// the package's own), a direct hire is negotiated, so the organizer
    /// states it and the guide accepts or declines that number.
    amount: z.number().nonnegative().max(9_999_999_999.99),
    note: z.string().trim().max(1000).optional(),
  })
  .refine((v) => !v.endDate || v.endDate.getTime() >= v.startDate.getTime(), {
    message: 'endDate cannot be before startDate.',
  })
  .refine((v) => v.scope !== 'CHECKPOINT' || !!v.tripTimelineStopId, {
    message: 'A checkpoint hire needs the checkpoint it is for.',
  })
  .refine((v) => v.scope !== 'WHOLE_TRIP' || !!v.tripId, {
    message: 'A whole-trip hire needs the trip it is for.',
  });

router.post('/hire', async (req, res) => {
  const parsed = hireGuideSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the hire details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  const userId = requireUserId(req);
  const { guideProfileId, tripId, tripTimelineStopId, scope, startDate, endDate, amount, note } = parsed.data;
  const lastDay = endDate ?? startDate;

  try {
    const guide = await prisma.guideProfile.findUnique({
      where: { id: guideProfileId },
      select: { id: true, userId: true, identitySubmittedAt: true, verifiedStatus: true },
    });
    if (!guide) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide not found.' } });
    }
    if (guide.verifiedStatus !== 'VERIFIED' || !guide.identitySubmittedAt) {
      return res.status(409).json({
        ok: false,
        error: { code: 'GUIDE_REVIEW_PENDING', message: 'This guide is not available for bookings yet.' },
      });
    }
    if (!(await canAccessDemoComponent('guide.publicListings', userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('GUIDE', guideProfileId, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', guide.userId, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide not found.' } });
    }
    if (guide.userId === userId) {
      return res
        .status(400)
        .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'You cannot hire yourself.' } });
    }

    // Only the organizer can hire for their own trip — a member cannot
    // commit the group to a guide.
    if (tripId) {
      const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
      if (!trip) {
        return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
      }
      if (!(await canAccessDemoEntity('TRIP', tripId, userId, isDemoAdministrator(req))) ||
          !(await canAccessDemoEntity('USER', trip.creatorId, userId, isDemoAdministrator(req)))) {
        return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
      }
      if (trip.creatorId !== userId) {
        return res.status(403).json({
          ok: false,
          error: { code: 'FORBIDDEN', message: "Only this trip's organizer can hire a guide for it." },
        });
      }
    }

    if (tripTimelineStopId) {
      const stop = await prisma.tripTimelineStop.findUnique({
        where: { id: tripTimelineStopId },
        select: { tripId: true },
      });
      if (!stop || (tripId && stop.tripId !== tripId)) {
        return res
          .status(400)
          .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'That checkpoint is not on this trip.' } });
      }
    }

    // A guide already committed to overlapping dates cannot be hired again
    // for them — two organizers would each believe they had the same person.
    const clash = await prisma.booking.findFirst({
      where: {
        guideProfileId,
        status: 'CONFIRMED',
        travelDate: { lte: lastDay },
        OR: [{ endDate: { gte: startDate } }, { endDate: null, travelDate: { gte: startDate } }],
      },
      select: { id: true, travelDate: true, endDate: true, status: true },
    });
    if (clash && clash.status === 'CONFIRMED') {
      return res.status(409).json({
        ok: false,
        error: { code: 'GUIDE_UNAVAILABLE', message: 'This guide is already booked for those dates.' },
      });
    }

    const booking = await createGuideBooking({
        userId,
        type: 'GUIDE',
        guideProfileId,
        tripId: tripId ?? null,
        tripTimelineStopId: tripTimelineStopId ?? null,
        scope,
        travelDate: startDate,
        endDate: endDate ?? null,
        amount,
        note: note ?? null,
        status: 'PENDING',
        paymentStatus: 'PENDING',
    });

    const organizer = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
    const organizerName = organizer?.profile
      ? `${organizer.profile.firstName} ${organizer.profile.lastName || ''}`.trim()
      : (organizer?.email?.split('@')[0] ?? 'An organizer');

    const title = 'New hire request';
    const content = `${organizerName} wants to hire you from ${startDate.toISOString().split('T')[0]} to ${lastDay.toISOString().split('T')[0]}.`;
    await prisma.notification.create({
      data: { userId: guide.userId, bookingId: booking.id, type: 'TRIP', title, content, time: 'Just now' },
    });
    await sendPushToUsers([guide.userId], 'TRIP', {
      title,
      body: content,
      data: { screen: 'bookings', bookingId: booking.id },
    });

    // Live, so the guide's dashboard shows it without a refetch.
    const io = req.app.get('socketio');
    await emitDemoAwareUserEvent(io, [guide.userId], 'bookingReceived', {
      bookingId: booking.id,
      guideProfileId,
      status: booking.status,
      tripId: booking.tripId,
      startDate: booking.travelDate.toISOString(),
      endDate: booking.endDate?.toISOString() ?? null,
    }, { bookingId: booking.id });

    return res.status(201).json({ ok: true, data: toClientBooking(booking) });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('[Bookings] Hire error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not request this hire.' } });
  }
});

// The caller's own bookings, as the traveller who made them.
router.get('/mine', async (req, res) => {
  const userId = requireUserId(req);
  const parsedQuery = cursorPageQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit or cursor.' } });
  }
  const { limit, cursor } = parsedQuery.data;

  try {
    const [hiddenBookings, hiddenGuides, hiddenTrips, hiddenUsers] = await Promise.all([
      hiddenDemoEntityIds('GUIDE_BOOKING', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('GUIDE', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', userId, isDemoAdministrator(req)),
    ]);
    const rows = await prisma.booking.findMany({
      where: { userId, ...cursorFilter(cursor), id: { notIn: hiddenBookings },
        AND: [{ OR: [{ guideProfileId: null }, { guideProfileId: { notIn: hiddenGuides } }] },
          { OR: [{ guide: { is: null } }, { guide: { is: { userId: { notIn: hiddenUsers } } } }] },
          { OR: [{ tripId: null }, { tripId: { notIn: hiddenTrips } }] }] },
      orderBy: { createdAt: 'desc' },
      take: takeWithLookahead(limit),
      include: { guide: { include: { user: { include: { profile: true } } } } },
    });
    const { items, nextCursor } = buildPage(rows, limit);

    const data = items.map((b) => ({
      ...toClientBooking(b),
      guideName: b.guide?.user?.profile
        ? `${b.guide.user.profile.firstName} ${b.guide.user.profile.lastName}`.trim()
        : 'Guide',
    }));
    return res.status(200).json({ ok: true, data, meta: { cursor: nextCursor } });
  } catch (err) {
    logger.error('[Bookings] List mine error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not load your bookings.' } });
  }
});

// Bookings made against the guide profile the caller owns.
router.get('/incoming', async (req, res) => {
  const userId = requireUserId(req);
  const parsedQuery = cursorPageQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit or cursor.' } });
  }
  const { limit, cursor } = parsedQuery.data;

  try {
    const guide = await prisma.guideProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!guide) {
      return res.status(404).json({
        ok: false,
        error: { code: 'GUIDE_PROFILE_NOT_FOUND', message: 'No guide profile yet. Apply to become a guide first.' },
      });
    }
    if (!(await canAccessDemoEntity('GUIDE', guide.id, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', userId, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'GUIDE_PROFILE_NOT_FOUND', message: 'No guide profile yet.' } });
    }
    const [hiddenBookings, hiddenUsers, hiddenTrips] = await Promise.all([
      hiddenDemoEntityIds('GUIDE_BOOKING', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req)),
    ]);

    const rows = await prisma.booking.findMany({
      where: { guideProfileId: guide.id, ...cursorFilter(cursor), id: { notIn: hiddenBookings },
        userId: { notIn: hiddenUsers }, OR: [{ tripId: null }, { tripId: { notIn: hiddenTrips } }] },
      orderBy: { createdAt: 'desc' },
      take: takeWithLookahead(limit),
      include: { user: { include: { profile: true } } },
    });
    const { items, nextCursor } = buildPage(rows, limit);

    const data = items.map((b) => ({
      ...toClientBooking(b),
      travellerName: b.user?.profile
        ? `${b.user.profile.firstName} ${b.user.profile.lastName}`.trim()
        : (b.user?.email?.split('@')[0] ?? 'Traveller'),
      travellerAvatar: b.user?.profile?.avatarUrl ?? null,
    }));
    return res.status(200).json({ ok: true, data, meta: { cursor: nextCursor } });
  } catch (err) {
    logger.error('[Bookings] List incoming error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not load your bookings.' } });
  }
});

const statusSchema = z.object({ status: z.enum(['CONFIRMED', 'CANCELLED', 'COMPLETED']) });

/**
 * Move a booking along. Who may do what:
 *  - the guide who owns the profile: CONFIRMED / CANCELLED / COMPLETED
 *  - the traveller who booked: CANCELLED only (they can withdraw, not
 *    confirm their own booking or mark it delivered)
 *  - admins: anything
 * Only a PENDING booking can be confirmed, and a booking that has already
 * been cancelled or completed is terminal.
 */
router.post('/:id/status', async (req, res) => {
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: 'status must be CONFIRMED, CANCELLED or COMPLETED.' },
    });
  }
  const { id } = req.params;
  const userId = requireUserId(req);
  const { status } = parsed.data;

  try {
    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { guide: { select: { userId: true } } },
    });
    if (!booking) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Booking not found.' } });
    }

    const isGuide = booking.guide?.userId === userId;
    const isTraveller = booking.userId === userId;
    if (!isGuide && !isTraveller && !isAdmin(req)) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'This is not your booking.' } });
    }
    if (isTraveller && !isGuide && !isAdmin(req) && status !== 'CANCELLED') {
      return res.status(403).json({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Only the guide can confirm or complete a booking.' },
      });
    }

    if (booking.status === 'CANCELLED' || booking.status === 'COMPLETED') {
      return res.status(400).json({
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `This booking is already ${booking.status.toLowerCase()}.` },
      });
    }
    if (status === 'CONFIRMED' && booking.status !== 'PENDING') {
      return res
        .status(400)
        .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Only a pending booking can be confirmed.' } });
    }
    if (status === 'COMPLETED' && booking.status !== 'CONFIRMED') {
      return res.status(400).json({
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'Only a confirmed booking can be marked completed.' },
      });
    }

    if (status === 'COMPLETED' && !hasGuideBookingEnded(booking)) {
      return res.status(409).json({ ok: false, error: { code: 'CONFLICT', message: 'A booking can be completed after its scheduled final day.' } });
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (status === 'CONFIRMED' && booking.tripId) {
        await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${booking.tripId} FOR UPDATE`;
        if ((await tx.trip.findUnique({ where: { id: booking.tripId }, select: { archivedAt: true } }))?.archivedAt) throw new ApiError(409, 'CONFLICT', 'This trip is archived.');
      }
      if (booking.guideProfileId) {
        if (status === 'CONFIRMED') await requireApprovedGuide(tx, booking.guideProfileId);
        else await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${booking.guideProfileId} FOR UPDATE`;
      }
      if (status === 'CONFIRMED' && booking.guideProfileId) {
        await assertGuideAvailable(tx, booking.guideProfileId, booking.travelDate, booking.endDate ?? booking.travelDate, booking.tripId);
        const clash = await tx.booking.findFirst({ where: {
          id: { not: booking.id }, guideProfileId: booking.guideProfileId, status: 'CONFIRMED',
          travelDate: { lte: booking.endDate ?? booking.travelDate },
          OR: [{ endDate: { gte: booking.travelDate } }, { endDate: null, travelDate: { gte: booking.travelDate } }],
        }, select: { id: true } });
        if (clash) throw new ApiError(409, 'CONFLICT', 'This guide already has a confirmed booking for these dates.');
      }
      const changed = await tx.booking.updateMany({ where: { id, status: booking.status }, data: { status } });
      if (!changed.count) throw new ApiError(409, 'CONFLICT', 'This booking changed. Refresh and try again.');
      return tx.booking.findUniqueOrThrow({ where: { id } });
    });

    // Tell whichever side did not make the change.
    const recipientId = isGuide && !isTraveller ? booking.userId : (booking.guide?.userId ?? null);
    if (recipientId) {
      const title =
        status === 'CONFIRMED'
          ? 'Booking confirmed 🎉'
          : status === 'CANCELLED'
            ? 'Booking cancelled'
            : 'Booking completed';
      const content =
        status === 'CONFIRMED'
          ? `Your guide confirmed your booking for ${updated.travelDate.toISOString().split('T')[0]}.`
          : status === 'CANCELLED'
            ? `A booking for ${updated.travelDate.toISOString().split('T')[0]} was cancelled.`
            : `Your booking on ${updated.travelDate.toISOString().split('T')[0]} was marked complete.`;
      await prisma.notification.create({
        data: { userId: recipientId, bookingId: updated.id, type: 'TRIP', title, content, time: 'Just now' },
      });
      await sendPushToUsers([recipientId], 'TRIP', {
        title,
        body: content,
        data: { screen: 'bookings', bookingId: updated.id },
      });
    }

    // Both dashboards move together: whoever did not make the change sees
    // pending flip to confirmed without refetching.
    const io = req.app.get('socketio');
    if (io) {
      const payload = {
        bookingId: updated.id,
        status: updated.status,
        guideProfileId: updated.guideProfileId,
        tripId: updated.tripId,
      };
      await emitDemoAwareUserEvent(io, [booking.userId], 'bookingStatusChanged', payload, { bookingId: updated.id });
      if (booking.guide?.userId) {
        await emitDemoAwareUserEvent(io, [booking.guide.userId], 'bookingStatusChanged', payload, { bookingId: updated.id });
      }
    }

    return res.status(200).json({ ok: true, data: toClientBooking(updated) });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('[Bookings] Status change error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not update this booking.' } });
  }
});

export default router;
