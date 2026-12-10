import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import prisma from '../../services/db';
import { logger } from '../../lib/logger';
import { cursorPageQuerySchema } from '../../lib/pagination';
import { sendPushToUsers, unreadCountFor } from '../../lib/push';
import { requireUserId } from '../../lib/auth-context';
import { holdSeatsForRequest } from '../../services/trip-membership';
import { amountForRequest, bookingWindowClosed, currentPaymentOrder } from '../../services/trip-payments';
import { cancelBooking, rejectBooking } from '../../services/trip-cancellation';
import { calculateMidwayPrice } from '../../services/midway-pricing';
import { formatTravellerDetails, parseStoredTravellerDetails, travellerDetailsSchema } from '../../lib/traveller-details';
import { saveTravellerDetailsToProfile } from '../../services/traveller-profile';
import { canAccessDemoComponent, canAccessDemoEntity, hiddenDemoEntityIds, isDemoAdministrator } from '../../services/demo-visibility';
import { emitDemoAwareNotification } from '../../services/demo-visibility';

const router = Router();

router.param('tripId', (req, res, next, tripId) => {
  void (async () => {
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { id: true, creatorId: true } });
    if (!trip) return next();
    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    if (!(await canAccessDemoEntity('TRIP', tripId, userId, admin)) ||
        !(await canAccessDemoEntity('USER', trip.creatorId, userId, admin))) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    return next();
  })().catch(next);
});

router.param('id', (req, res, next, id) => {
  void (async () => {
    const request = await prisma.joinRequest.findUnique({ where: { id }, select: { id: true, tripId: true, userId: true, trip: { select: { creatorId: true } } } });
    if (!request) return next();
    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    if (!(await canAccessDemoEntity('TRIP_BOOKING', id, userId, admin)) ||
        !(await canAccessDemoEntity('TRIP', request.tripId, userId, admin)) ||
        !(await canAccessDemoEntity('USER', request.trip.creatorId, userId, admin)) ||
        !(await canAccessDemoEntity('USER', request.userId, userId, admin))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Booking not found.' } });
    }
    return next();
  })().catch(next);
});

function validationError(res: Response, issues: z.ZodIssue[]) {
  return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Please check the submitted data.', details: issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
}

// ──────────────────────────────────────────────────────────
//  TRIP LIKES
// ──────────────────────────────────────────────────────────

const likeSchema = z.object({ tripId: z.string().uuid() });

// Toggle like on a trip
router.post('/like', async (req, res) => {
  const parsed = likeSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error.issues);
  const { tripId } = parsed.data;
  // Identity always comes from the token, never the request body.
  const uid = requireUserId(req);

  try {
    if (!(await canAccessDemoComponent('trip.publicListings', uid, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('TRIP', tripId, uid, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Trip not found.' } });
    }
    const result = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      if (!rows.length) return null;
      const existing = await tx.tripLike.findUnique({ where: { tripId_userId: { tripId, userId: uid } } });
      if (existing) {
        await tx.tripLike.delete({ where: { id: existing.id } });
        return { liked: false, message: 'Trip unliked' };
      }
      await tx.tripLike.create({ data: { tripId, userId: uid } });
      return { liked: true, message: 'Trip liked' };
    });
    if (!result) return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Trip not found.' } });
    return res.status(result.liked ? 201 : 200).json({ ok: true, data: result });
  } catch (err) {
    logger.warn('[Interactions] Like toggle error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to toggle like' } });
  }
});

// Get all trip IDs liked by a user
router.get('/likes', async (req, res) => {
  const userId = requireUserId(req);

  try {
    if (!(await canAccessDemoComponent('trip.publicListings', userId, isDemoAdministrator(req)))) {
      return res.status(200).json({ ok: true, data: [] });
    }
    const hiddenTrips = await hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req));
    const likes = await prisma.tripLike.findMany({
      where: { userId, tripId: { notIn: hiddenTrips } },
      select: { tripId: true },
      orderBy: { createdAt: 'desc' },
    });

    const tripIds = likes.map((l) => l.tripId);
    return res.status(200).json({ ok: true, data: tripIds });
  } catch (err) {
    logger.warn('[Interactions] Get likes error:', err);
    return res.status(200).json({ ok: true, data: [] });
  }
});

// ──────────────────────────────────────────────────────────
//  JOIN REQUESTS
// ──────────────────────────────────────────────────────────

const joinRequestSchema = z.object({
  tripId: z.string().uuid(),
  midway: z.boolean().default(false),
  fromCity: z.string().trim().min(1).max(200).optional(),
  toCity: z.string().trim().min(1).max(200).optional(),
  // No adjustedPrice field: a client-computed price is never trusted
  // (docs/REMEDIATION.md §8.6) — see calculateMidwayPrice below.

  // Companion count is shared by full-route and midway group bookings. It is
  // bounded at 8 so one request cannot silently ask for the whole trip's seats.
  familyMemberCount: z.number().int().min(0).max(8).default(0),
  fromStopId: z.string().uuid().optional(),
  toStopId: z.string().uuid().optional(),
  joiningDate: z.coerce.date().optional(),
  // "I have read and agree to the Trip Rules, Guidelines, and Cancellation
  // Policy." Recorded when given. Optional only so app builds from before
  // the consent step keep working; current clients always send true.
  acceptedTerms: z.boolean().optional(),
  // The traveller details form, one entry per seat (the booker first).
  // Required: it is what the organizer receives with the payment.
  travellerDetails: travellerDetailsSchema,
});

// Statuses after which the same traveller may book the trip again.
const REBOOKABLE_STATUSES = new Set(['REJECTED', 'CANCELLED', 'REFUNDED']);

// Create a join request (a booking). Paid trips go straight to
// PAYMENT_PENDING — the traveller pays first, and the organizer acts on the
// paid booking (verifies the token, allocates). Free trips wait for the
// organizer as PENDING.
router.post('/join-request', async (req, res) => {
  const parsed = joinRequestSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error.issues);
  const { tripId, midway, fromCity, toCity, familyMemberCount, fromStopId, toStopId, joiningDate, acceptedTerms, travellerDetails } =
    parsed.data;
  // Identity always comes from the token — a caller cannot file a request as
  // someone else by putting a userId in the body.
  const userId = requireUserId(req);
  const partySize = 1 + familyMemberCount;
  if (travellerDetails.length !== partySize) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: `Please fill in the details of all ${partySize} travellers.` },
    });
  }

  try {
    if (!(await canAccessDemoComponent('trip.publicListings', userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip || trip.archivedAt || trip.status === 'CANCELLED') {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    if (!(await canAccessDemoEntity('TRIP', tripId, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', trip.creatorId, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    if (trip.privacy !== 'PUBLIC' && trip.creatorId !== userId) {
      const member = await prisma.tripMember.findUnique({ where: { tripId_userId: { tripId, userId } }, select: { id: true } });
      if (!member) return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'This trip requires an invitation from its organizer.' } });
    }
    if (trip.creatorId === userId) {
      return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'You cannot request to join your own trip.' } });
    }

    const existing = await prisma.joinRequest.findUnique({
      where: {
        tripId_userId: { tripId, userId },
      },
    });
    if (existing && !(await canAccessDemoEntity('TRIP_BOOKING', existing.id, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Booking not found.' } });
    }

    // A rejected or cancelled booking is not a live duplicate — the user may
    // book again. Any other existing status is a real in-flight or settled
    // booking, so it is returned unchanged.
    if (existing && !REBOOKABLE_STATUSES.has(existing.status)) {
      if (existing.status !== 'PAYMENT_PENDING') {
        return res.status(200).json({ ok: true, data: { ...existing, message: 'Join request already exists' } });
      }
      // A booking still waiting for payment takes the freshly filled form
      // (same party), so the details the traveller just typed are the ones
      // the organizer receives.
      if (existing.partySize === partySize) {
        const updated = await prisma.$transaction(async (tx) => {
          const request = await tx.joinRequest.update({
            where: { id: existing.id },
            data: { travellerDetails, ...(acceptedTerms ? { termsAcceptedAt: new Date() } : {}) },
          });
          const lead = travellerDetails[0];
          if (lead) await saveTravellerDetailsToProfile(tx, userId, lead);
          return request;
        });
        return res.status(200).json({ ok: true, data: updated });
      }
      // The party changed before paying (family members added or removed):
      // the booking is re-priced below. Not while a payment is landing.
      const current = await currentPaymentOrder(existing.id);
      if (current && (current.status === 'PENDING' || current.status === 'CAPTURED')) {
        return res.status(409).json({
          ok: false,
          error: { code: 'PAYMENT_IN_PROGRESS', message: 'A payment for this booking is being processed. Please wait a moment and try again.' },
        });
      }
    }

    if (bookingWindowClosed(trip, { fromCity: midway ? (fromCity ?? null) : null, joiningDate: joiningDate ?? null })) {
      return res.status(409).json({
        ok: false,
        error: { code: 'TRIP_STARTED', message: 'This trip has already started, so it can no longer be booked.' },
      });
    }

    // A party that could never fit is rejected up front with an honest
    // reason — the authoritative, race-safe check still happens again at
    // approval time in claimSeatAndJoin, this is just an early, friendlier
    // no.
    if (trip.availableSeats < partySize) {
      return res.status(409).json({
        ok: false,
        error: { code: 'TRIP_FULL', message: `Only ${trip.availableSeats} seat(s) left — not enough for a party of ${partySize}.` },
      });
    }

    // fromStopId/toStopId must belong to this trip's own timeline — a stop
    // id for a different trip would silently mis-anchor the request.
    if (fromStopId || toStopId) {
      const stopIds = [fromStopId, toStopId].filter((v): v is string => !!v);
      const stops = await prisma.tripTimelineStop.findMany({
        where: { id: { in: stopIds }, tripId },
        select: { id: true },
      });
      if (stops.length !== stopIds.length) {
        return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'The selected checkpoint does not belong to this trip.' } });
      }
    }

    // Server-authoritative price for a midway join — the client only ever
    // suggests fromCity/toCity, never a price. See §8.6.
    let adjustedPrice: number | null = null;
    if (midway) {
      if (!fromCity || !toCity) {
        return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Midway join requires both a starting and an ending city.' } });
      }
      const priced = calculateMidwayPrice(trip.cities, Number(trip.budget), fromCity, toCity);
      if (!priced.ok) {
        return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'The ending city must come after the starting city on this trip\'s route.' } });
      }
      adjustedPrice = priced.adjustedPrice;
    }

    // upsert, not create: a previously REJECTED row for this (tripId,
    // userId) pair still exists and must be reused — the @@unique
    // constraint means a plain create() would 500 on a P2002 conflict.
    const isPaid = amountForRequest({ adjustedPrice: adjustedPrice === null ? null : new Prisma.Decimal(adjustedPrice), partySize }, trip.budget).gt(0);
    const requestData = {
      status: isPaid ? ('PAYMENT_PENDING' as const) : ('PENDING' as const),
      termsAcceptedAt: acceptedTerms ? new Date() : null,
      fromCity: midway ? fromCity! : null,
      toCity: midway ? toCity! : null,
      adjustedPrice,
      familyMemberCount,
      partySize,
      fromStopId: fromStopId ?? null,
      toStopId: toStopId ?? null,
      joiningDate: joiningDate ?? null,
      travellerDetails,
    };
    const joinReq = await prisma.$transaction(async (tx) => {
      // Serialize new requests with deletion so a cached page cannot revive
      // a trip after the organizer has removed it.
      const current = await tx.$queryRaw<{ status: string }[]>`SELECT "status" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      if (!current[0] || current[0].status === 'CANCELLED') return null;
      const request = await tx.joinRequest.upsert({
        where: { tripId_userId: { tripId, userId } },
        create: { tripId, userId, ...requestData },
        // Booking again after a cancellation (or changing the party before
        // paying) starts a fresh payment. The earlier payment stays on record
        // for receipts, refunds and the organizer's payout.
        update: { ...requestData, currentPaymentOrderId: null },
      });
      const lead = travellerDetails[0];
      if (lead) await saveTravellerDetailsToProfile(tx, userId, lead);
      return request;
    });
    if (!joinReq) return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });

    // A paid booking reaches the organizer once it is paid (with its
    // verification token — see trip-payments.ts); an unpaid checkout is not
    // something for them to act on.
    if (isPaid) {
      return res.status(201).json({ ok: true, data: joinReq });
    }

    // Free trip: notify the organizer so it lands in their Notification &
    // Alerts feed on the home screen.
    try {
      const traveller = await prisma.user.findUnique({
        where: { id: userId },
        include: { profile: true },
      });
      const travellerName = traveller?.profile
        ? `${traveller.profile.firstName} ${traveller.profile.lastName}`.trim()
        : (traveller?.email?.split('@')[0] ?? 'A traveler');

      const notifTitle = `New join request — ${trip.name}`;
      const notifContent = `${travellerName} requested to join ${trip.name}.\n\n${formatTravellerDetails(travellerDetails)}`;
      const io = req.app.get('socketio');

      const createdNotif = await prisma.notification.create({
        data: {
          userId: trip.creatorId,
          type: 'TRIP',
          category: 'JOIN_REQUEST',
          title: notifTitle,
          content: notifContent,
          time: 'Just now',
          tripId: trip.id,
          joinRequestId: joinReq.id,
          subjectUserId: userId,
        },
      });

      await emitDemoAwareNotification(io, trip.creatorId, {
        id: createdNotif.id,
        userId: trip.creatorId,
        type: 'TRIP',
        category: 'JOIN_REQUEST',
        title: notifTitle,
        content: notifContent,
        unread: true,
        tripId: trip.id,
        joinRequestId: joinReq.id,
      });

      await sendPushToUsers([trip.creatorId], 'TRIP', {
        title: notifTitle,
        body: notifContent,
        data: { screen: 'group-organizer', tripId: trip.id, tab: 'chat', subTab: 'approvals' },
      });
    } catch (notifErr) {
      logger.warn('[Interactions] Failed to send join request notification to organizer:', notifErr);
    }

    return res.status(201).json({ ok: true, data: joinReq });
  } catch (err) {
    logger.warn('[Interactions] Join request error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to create join request' } });
  }
});

// The traveller details form for a booking that is already waiting for
// payment (made before the form existed, or reopened from "Complete
// payment"). Payment is refused until it is filled in.
router.put('/join-request/:id/traveller-details', async (req, res) => {
  const parsed = z.object({ travellerDetails: travellerDetailsSchema }).safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error.issues);
  const userId = requireUserId(req);

  try {
    const existing = await prisma.joinRequest.findUnique({ where: { id: String(req.params.id) } });
    if (!existing || existing.userId !== userId) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Booking not found.' } });
    }
    if (existing.status !== 'PAYMENT_PENDING') {
      return res.status(409).json({
        ok: false,
        error: { code: 'INVALID_STATUS', message: 'Traveller details can only be changed before payment.' },
      });
    }
    if (parsed.data.travellerDetails.length !== existing.partySize) {
      return res.status(400).json({
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `Please fill in the details of all ${existing.partySize} travellers.` },
      });
    }
    const updated = await prisma.$transaction(async (tx) => {
      const request = await tx.joinRequest.update({
        where: { id: existing.id },
        data: { travellerDetails: parsed.data.travellerDetails },
        select: { id: true, status: true, partySize: true },
      });
      const lead = parsed.data.travellerDetails[0];
      if (lead) await saveTravellerDetailsToProfile(tx, userId, lead);
      return request;
    });
    return res.status(200).json({ ok: true, data: updated });
  } catch (err) {
    logger.warn('[Interactions] Save traveller details error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not save the traveller details.' } });
  }
});

// Get all join requests for a user
router.get('/join-requests', async (req, res) => {
  const parsedQuery = cursorPageQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit.' } });
  }
  const { limit } = parsedQuery.data;

  try {
    const userId = requireUserId(req);
    const [hiddenBookings, hiddenTrips, hiddenUsers] = await Promise.all([
      hiddenDemoEntityIds('TRIP_BOOKING', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', userId, isDemoAdministrator(req)),
    ]);

    const requests = await prisma.joinRequest.findMany({
      where: { userId, id: { notIn: hiddenBookings }, tripId: { notIn: hiddenTrips }, trip: { creatorId: { notIn: hiddenUsers } } },
      select: {
        id: true,
        tripId: true,
        status: true,
        fromCity: true,
        toCity: true,
        adjustedPrice: true,
        familyMemberCount: true,
        partySize: true,
        joiningDate: true,
        fromStopId: true,
        toStopId: true,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return res.status(200).json({ ok: true, data: requests });
  } catch (err) {
    // This used to answer a database failure with `200 { data: [] }`, which
    // told the client "you have no join requests" — indistinguishable from
    // the truthful empty answer, and enough for a screen to hide a pending
    // request the user really has (docs/REMEDIATION.md §0.3, no silent
    // failures).
    logger.error('[Interactions] Get join requests error:', err);
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Could not load your join requests.' } });
  }
});

// Cancel/withdraw a join request. Idempotent and seat-safe: if the request
// had already been approved (a seat was consumed, a TripMember row and chat
// membership exist), releaseSeatAndLeave undoes all three inside one
// transaction. If it was still PENDING, this only removes the request row —
// see docs/REMEDIATION.md §8.5.
router.delete('/join-request/:tripId', async (req, res) => {
  const tripId = req.params.tripId;

  try {
    const userId = requireUserId(req);

    const existing = await prisma.joinRequest.findUnique({
      where: { tripId_userId: { tripId, userId } },
      select: { id: true },
    });
    if (existing && !(await canAccessDemoEntity('TRIP_BOOKING', existing.id, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Booking not found.' } });
    }

    // Every cancellation goes through the tiered refund policy
    // (services/trip-cancellation.ts): unpaid requests are just withdrawn;
    // paid ones are refunded per policy, then seats, membership,
    // allocations and group chat are released.
    const result = await cancelBooking({ tripId, userId, io: req.app.get('socketio') });
    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        return res.status(200).json({ ok: true, data: { message: 'Join request cancelled' } });
      }
      if (result.reason === 'REFUND_FAILED') {
        return res.status(502).json({
          ok: false,
          error: { code: 'REFUND_FAILED', message: result.message ?? 'The refund could not be processed. Nothing was cancelled — please try again.' },
        });
      }
      return res.status(409).json({ ok: false, error: { code: 'NOT_CANCELLABLE', message: 'This booking cannot be cancelled.' } });
    }

    return res.status(200).json({
      ok: true,
      data: {
        message: 'Booking cancelled',
        status: result.status,
        refundAmount: result.refundAmount,
        tier: result.tier,
      },
    });
  } catch (err) {
    logger.warn('[Interactions] Cancel join request error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to cancel join request' } });
  }
});

// Get unread notification count
// Kept for older client builds; GET /notifications/unread-count is the
// current path. Both delegate to unreadCountFor, which counts personal
// unread rows *plus* broadcasts this user has no NotificationRead for —
// the raw count here used to miss broadcasts entirely, so a hazard alert
// never bumped the bell badge (§5.8 fixed the list, not this counter).
router.get('/unread-count', async (req, res) => {
  try {
    const count = await unreadCountFor(requireUserId(req));

    return res.status(200).json({ ok: true, data: { count } });
  } catch (err) {
    logger.warn('[Interactions] Unread count error:', err);
    return res.status(200).json({ ok: true, data: { count: 0 } });
  }
});

// Get all incoming join requests for trips created by the logged-in user
// Paying for a trip is the request to join it. The traveller details form
// (filled in before paying) is what the organizer then receives.
// When the organizer may see the traveller details form: once paid, or as
// soon as a free trip's request is sent. Never while a paid booking is still
// at checkout.
const DETAILS_SHARED_STATUSES = new Set(['PENDING', 'PAYMENT_COMPLETED', 'ALLOCATION_PENDING', 'CONFIRMED']);

router.get('/incoming-requests', async (req, res) => {
  const parsedQuery = cursorPageQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit.' } });
  }

  try {
    const organizerId = requireUserId(req);
    const [hiddenBookings, hiddenTrips, hiddenUsers] = await Promise.all([
      hiddenDemoEntityIds('TRIP_BOOKING', organizerId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('TRIP', organizerId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', organizerId, isDemoAdministrator(req)),
    ]);

    // Read-only. This used to delete every notification of the caller's
    // that carried a joinRequestId as a side effect — and the app calls
    // this endpoint in the background on launch and on every foreground to
    // count pending approvals. So the organizer's "New join request" alert
    // was wiped the instant the app opened, before the bell or the
    // Notifications & Alerts list could ever show it (the push badge on
    // the app icon was the only trace left). It also took the caller's own
    // PAYMENT_REQUIRED alerts for trips they had asked to join with it. The
    // alert is now cleared when the request is actually resolved — see
    // clearJoinRequestAlert below.

    const requests = await prisma.joinRequest.findMany({
      take: parsedQuery.data.limit,
      where: {
        id: { notIn: hiddenBookings },
        userId: { notIn: hiddenUsers },
        trip: {
          creatorId: organizerId,
          id: { notIn: hiddenTrips },
        },
      },
      include: {
        trip: true,
        user: { include: { profile: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const mapped = requests.map((r) => {
      // The organizer gets the details the traveller filled in for this
      // trip, not their saved profile.
      const shareDetails = DETAILS_SHARED_STATUSES.has(r.status);
      const applicantName = r.user.profile
        ? `${r.user.profile.firstName} ${r.user.profile.lastName}`.trim()
        : (r.user.email ? r.user.email.split('@')[0] : 'Traveler');
      const applicantAvatar = r.user.profile?.avatarUrl ?? null;

      return {
        id: r.id,
        tripId: r.tripId,
        tripName: r.trip.name,
        userId: r.userId,
        applicantName,
        applicantAvatar,
        status: r.status,
        fromCity: r.fromCity,
        toCity: r.toCity,
        adjustedPrice: r.adjustedPrice,
        createdAt: r.createdAt,
        familyMemberCount: r.familyMemberCount,
        partySize: r.partySize,
        joiningDate: r.joiningDate,
        fromStopId: r.fromStopId,
        toStopId: r.toStopId,
        detailsShared: shareDetails,
        travellerDetails: shareDetails ? parseStoredTravellerDetails(r.travellerDetails) : null,
      };
    });

    return res.status(200).json({ ok: true, data: mapped });
  } catch (err) {
    logger.warn('[Interactions] Get incoming requests error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to fetch incoming requests' } });
  }
});

// A "New join request" alert is resolved once the organizer approves or
// declines that request, or the traveller withdraws it — not before. Only
// the organizer's JOIN_REQUEST row is marked read (it stays in their
// history); the traveller's own PAYMENT_REQUIRED row shares the
// joinRequestId and is left alone.
async function clearJoinRequestAlert(
  organizerId: string,
  joinRequestId: string,
  io?: { to: (room: string) => { emit: (event: string, payload: unknown) => void } },
) {
  try {
    const { count } = await prisma.notification.updateMany({
      where: { userId: organizerId, joinRequestId, category: 'JOIN_REQUEST', unread: true },
      data: { unread: false },
    });
    if (count > 0) io?.to(organizerId).emit('notificationRead', { joinRequestId });
  } catch (err) {
    logger.warn('[Interactions] Failed to clear join request alert:', err);
  }
}

const statusChangeSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED']),
});

// Update join request status: approve claims a seat through the same
// transactional path as instant-join (docs/REMEDIATION.md §5.4), reject
// releases one if it had already been claimed.
const handleStatusChange = async (req: Request, res: Response) => {
  const parsedParams = z.object({ id: z.string().uuid() }).safeParse(req.params);
  if (!parsedParams.success) return validationError(res, parsedParams.error.issues);
  const { id } = parsedParams.data;
  const parsed = statusChangeSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error.issues);
  const { status } = parsed.data;

  try {
    const tokenUserId = requireUserId(req);

    const request = await prisma.joinRequest.findUnique({
      where: { id },
      include: { trip: true },
    });

    if (!request) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Join request not found' } });
    }

    if (request.trip.creatorId !== tokenUserId) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Forbidden. You are not the creator of this trip.' } });
    }

    if (status === 'APPROVED' && request.status !== 'PENDING') {
      return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Join request is not pending' } });
    }

    if (status === 'REJECTED') {
      // Declining twice would notify the traveller twice; a booking that is
      // already closed has nothing left to decline or refund.
      if (['REJECTED', 'CANCELLED', 'REFUNDED'].includes(request.status)) {
        return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'This booking is already closed.' } });
      }

      // A paid booking is refunded in full to the original payment method
      // before its seats are released.
      const rejected = await rejectBooking(request.id);
      if (!rejected.ok) {
        if (rejected.reason === 'REFUND_FAILED') {
          return res.status(502).json({
            ok: false,
            error: { code: 'REFUND_FAILED', message: rejected.message ?? 'The refund could not be processed. Nothing was changed — please try again.' },
          });
        }
        return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Join request not found' } });
      }
      await clearJoinRequestAlert(tokenUserId, request.id, req.app.get('socketio'));

      // The traveller is told it was declined and, if they had paid, how
      // much is coming back and where — a decline with silence about their
      // money reads as the money being kept.
      const refunded = Number(rejected.refundAmount);
      const order = refunded > 0
        ? await currentPaymentOrder(request.id)
        : null;
      const amountLabel = `₹${refunded.toFixed(2)}`;
      const refundLine = refunded <= 0
        ? ''
        : order?.gateway === 'WALLET'
          ? ` Your full payment of ${amountLabel} has been returned to your TravelStar wallet.`
          : ` Your full payment of ${amountLabel} is being refunded to your original payment method — it usually reaches you within 5–7 working days.`;
      const title = (refunded > 0 ? 'Booking declined — ' : 'Request declined — ') + request.trip.name;
      const content = `The organizer declined your ${refunded > 0 ? 'booking for' : 'request to join'} ${request.trip.name}.${refundLine}`;
      const io = req.app.get('socketio');
      const saved = await prisma.notification.create({
        data: {
          userId: request.userId,
          type: 'TRIP',
          title,
          content,
          time: 'Just now',
          unread: true,
          tripId: request.tripId,
          joinRequestId: request.id,
        },
      });
      await emitDemoAwareNotification(io, request.userId, {
        id: saved.id,
        userId: request.userId,
        type: 'TRIP',
        title,
        content,
        unread: true,
        tripId: request.tripId,
        joinRequestId: request.id,
      });
      await sendPushToUsers([request.userId], 'TRIP', {
        title,
        body: content,
        data: refunded > 0 ? { screen: 'bookings' } : { screen: 'trip', tripId: request.tripId },
      });

      const updated = await prisma.joinRequest.findUnique({ where: { id } });
      return res.status(200).json({ ok: true, data: { ...updated, chatRoomId: null } });
    }

    // adjustedPrice/budget are per-person; a Family Connect request owes for
    // the whole party, not just the requester — see trip-payments.ts's
    // /initiate for the same rule applied to the actual charge.
    const perPersonFee = request.adjustedPrice ? Number(request.adjustedPrice) : Number(request.trip.budget);
    const fee = perPersonFee * request.partySize;
    // Paid trips: a PENDING request can only be one made before the
    // pay-first flow — approving it moves it to PAYMENT_PENDING, as before.
    // Whether a seat must be paid for is a property of the trip, not of which
    // gateways happen to be credentialled. This used to also require
    // isRazorpayConfigured(), so on a deployment with no Razorpay keys an
    // approval fell straight through to claimSeatAndJoin below: the traveller
    // was seated for free, never saw a payment step, and the organizer's
    // "Money Collected" stayed at zero because no TripPaymentOrder was ever
    // captured. Wallet payment needs no gateway credentials at all
    // (POST /trip-payments/wallet-pay), so the fee alone decides.
    if (fee > 0) {
      await prisma.joinRequest.update({
        where: { id: request.id },
        data: { status: 'PAYMENT_PENDING' },
      });
      await clearJoinRequestAlert(tokenUserId, request.id, req.app.get('socketio'));

      const io = req.app.get('socketio');
      if (io) {
        await emitDemoAwareNotification(io, request.userId, {
          id: `notif-${Date.now()}`,
          userId: request.userId,
          type: 'TRIP',
          category: 'PAYMENT_REQUIRED',
          title: 'Payment Required — ' + request.trip.name,
          content: `Your request to join ${request.trip.name} was approved! Please complete payment to secure your seat.`,
          unread: true,
          tripId: request.tripId,
          // The one thing the payment screen needs. Without it the in-app
          // banner's own PAYMENT_REQUIRED branch could not fire and the tap
          // fell through to the generic trip route.
          joinRequestId: request.id,
        });
      }

      await prisma.notification.create({
        data: {
          userId: request.userId,
          type: 'TRIP',
          category: 'PAYMENT_REQUIRED',
          title: 'Payment Required — ' + request.trip.name,
          content: `Your request to join ${request.trip.name} was approved! Please complete payment to secure your seat.`,
          time: 'Just now',
          unread: true,
          tripId: request.tripId,
          joinRequestId: request.id,
        },
      });

      await sendPushToUsers([request.userId], 'TRIP', {
        title: 'Payment Required — ' + request.trip.name,
        body: `Please complete payment of ₹${fee} to join ${request.trip.name}`,
        data: { screen: 'trip-payment', joinRequestId: request.id, tripId: request.tripId },
      });

      const updated = await prisma.joinRequest.findUnique({ where: { id: request.id } });
      return res.status(200).json({ ok: true, data: { ...updated, status: 'PAYMENT_PENDING', chatRoomId: null } });
    }

    // Free trip: approval holds the party's seats and hands the request to
    // the organizer's allocation form. Membership and the group chat follow
    // only once allocations are submitted (POST /trips/:id/approve-and-allocate).
    const held = await holdSeatsForRequest(request.id, { fromStatuses: ['PENDING'], toStatus: 'ALLOCATION_PENDING' });
    if (!held.ok) {
      if (held.reason === 'BUSY') {
        res.setHeader('Retry-After', '2');
        return res.status(503).json({
          ok: false,
          error: { code: 'SERVICE_BUSY', message: 'The database is busy. Please approve this request again.' },
        });
      }
      if (held.reason === 'TRIP_FULL') {
        return res.status(409).json({ ok: false, error: { code: 'TRIP_FULL', message: 'No available seats on this trip.' } });
      }
      return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Join request is not pending' } });
    }
    await clearJoinRequestAlert(tokenUserId, request.id, req.app.get('socketio'));

    {
      const title = 'Request approved — ' + request.trip.name;
      const content = `Your seat on ${request.trip.name} is reserved. The organizer is assigning your seat and rooms — you'll get your Trip Pass and group chat access next.`;
      const io = req.app.get('socketio');
      const created = await prisma.notification.create({
        data: { userId: request.userId, type: 'TRIP', category: 'JOIN_ACCEPTED', title, content, time: 'Just now', unread: true, tripId: request.tripId },
      });
      await emitDemoAwareNotification(io, request.userId, {
        id: created.id,
        userId: request.userId,
        type: 'TRIP',
        category: 'JOIN_ACCEPTED',
        title,
        content,
        unread: true,
        tripId: request.tripId,
      });
      await sendPushToUsers([request.userId], 'TRIP', {
        title,
        body: content,
        data: { screen: 'trip-pass', tripId: request.tripId },
      });
    }

    const approved = await prisma.joinRequest.findUnique({ where: { id: request.id } });
    return res.status(200).json({ ok: true, data: { ...approved, status: 'ALLOCATION_PENDING', chatRoomId: null } });
  } catch (err) {
    logger.warn('[Interactions] Update join request status error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to update join request status' } });
  }
};

// Update status endpoint
router.post('/join-request/:id/status', async (req, res) => {
  return handleStatusChange(req, res);
});

// Approve endpoint
router.post('/join-request/:id/approve', async (req, res) => {
  req.body.status = 'APPROVED';
  return handleStatusChange(req, res);
});

export default router;
