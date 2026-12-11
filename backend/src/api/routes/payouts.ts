import { createAdminNotice } from '../../services/admin-notifications';
import { createGuideNotice, deliverGuideNotice } from '../../services/guide-review-notifications';
import { Router } from 'express';
import { userRecordSources } from '../../services/admin-user-records';
import { z } from 'zod';
import { Decimal } from '@prisma/client/runtime/library';
import prisma from '../../services/db';
import { env } from '../../config/env';
import type { Prisma, TripPaymentOrder } from '@prisma/client';
import { isAdmin, requireUserId } from '../../lib/auth-context';
import { logger } from '../../lib/logger';
import { displayName } from '../../services/trip-payments';
import { upiIdSchema } from '../../lib/upi';
import { parseStoredTravellerDetails } from '../../lib/traveller-details';
import { remoteMediaUrl } from '../../lib/validators';
import { invalidateTrendingDestinations } from './destinations';
import { DEMO_COMPONENTS, DEMO_COMPONENT_LABELS, DEMO_ENTITY_TYPES, type DemoEntityType } from '../../services/demo-visibility';
import { assertDemoMediaPrivate } from '../../services/media-access';
import { decryptGuideIdentity } from '../../services/guide-identity';
import adminDeletionRoutes from './admin-deletion';

const router = Router();
router.use('/admin/delete', adminDeletionRoutes);

const demoEntityTypeSchema = z.enum(DEMO_ENTITY_TYPES);
const demoUserSearchSchema = z.object({ search: z.string().trim().max(120).default('') });
const demoUpdateSchema = z.object({
  demoMode: z.boolean(),
  userIds: z.array(z.string().uuid()).max(500).default([]),
  expectedUpdatedAt: z.string().datetime().nullable().optional(),
});

function demoFail(res: import('express').Response, status: number, code: string, message: string) {
  return fail(res, status, code, message);
}

async function demoEntityExists(entityType: DemoEntityType, entityId: string): Promise<boolean> {
  switch (entityType) {
    case 'TRIP': return Boolean(await prisma.trip.findUnique({ where: { id: entityId }, select: { id: true } }));
    case 'USER': return Boolean(await prisma.user.findUnique({ where: { id: entityId }, select: { id: true } }));
    case 'GUIDE': return Boolean(await prisma.guideProfile.findUnique({ where: { id: entityId }, select: { id: true } }));
    case 'TRIP_BOOKING': return Boolean(await prisma.joinRequest.findUnique({ where: { id: entityId }, select: { id: true } }));
    case 'GUIDE_BOOKING': return Boolean(await prisma.booking.findFirst({ where: { id: entityId, type: 'GUIDE' }, select: { id: true } }));
    case 'DESTINATION': return Boolean(await prisma.destination.findUnique({ where: { id: entityId }, select: { id: true } }));
    case 'STORY': return Boolean(await prisma.travelStory.findUnique({ where: { id: entityId }, select: { id: true } }));
    case 'APP_COMPONENT': return (DEMO_COMPONENTS as readonly string[]).includes(entityId);
  }
}

async function demoAdminUsers(userIds: string[]) {
  if (!userIds.length) return [];
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, email: true, phoneNumber: true, profile: { select: { firstName: true, lastName: true, avatarUrl: true } } },
  });
  return users.map((user) => ({
    id: user.id,
    name: `${user.profile?.firstName ?? ''} ${user.profile?.lastName ?? ''}`.trim() || user.email || user.phoneNumber || user.id,
    email: user.email,
    phoneNumber: user.phoneNumber,
    avatarUrl: user.profile?.avatarUrl ?? null,
  }));
}

const payable: Prisma.TripPaymentOrderWhereInput = {
  payoutUpiId: { not: null },
  organizerAmount: { gt: 0 },
  OR: [
    { status: 'CAPTURED' },
    {
      status: 'PARTIALLY_REFUNDED',
      organizerAmount: { gt: prisma.tripPaymentOrder.fields.refundedAmount },
      AND: [{ OR: [{ refundStatus: 'PROCESSED' }, { gateway: 'WALLET' }] }],
    },
  ],
};

function amountDue(order: Pick<TripPaymentOrder, 'organizerAmount' | 'refundedAmount'>) {
  return Decimal.max(0, new Decimal(order.organizerAmount ?? 0).sub(order.refundedAmount ?? 0));
}

async function canManagePayouts(req: import('express').Request) {
  if (req.user?.portalAdmin) return true;
  if (env.NODE_ENV === 'production') return false;
  const id = requireUserId(req);
  if (!isAdmin(req) || id !== env.MANUAL_PAYOUT_OWNER_ID) return false;
  const user = await prisma.user.findUnique({ where: { id }, select: { role: true } });
  return user?.role === 'ADMIN';
}

function fail(res: import('express').Response, status: number, code: string, message: string) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

router.use('/admin', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Retire bank onboarding for older installed clients.
router.get('/account', (_req, res) => res.json({ ok: true, data: { account: null, payoutsAvailable: false } }));
router.post('/account', (_req, res) => fail(res, 409, 'INVALID_STATUS', 'Set up your UPI ID in Profile → Payouts.'));

router.get('/manual', async (req, res) => {
  const userId = requireUserId(req);
  const canManage = await canManagePayouts(req);
  const orders = await prisma.tripPaymentOrder.findMany({
    where: {
      payoutUpiId: { not: null },
      organizerAmount: { gt: 0 },
      OR: [payable, { payoutSentAt: { not: null } }],
      ...(canManage ? {} : { joinRequest: { trip: { creatorId: userId } } }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: { joinRequest: { select: { status: true, trip: { select: { id: true, name: true, creatorId: true } } } } },
  });

  return res.json({
    ok: true,
    data: {
      canManage,
      items: orders.map((order) => ({
        id: order.id,
        tripId: order.joinRequest.trip.id,
        tripName: order.joinRequest.trip.name,
        amount: (order.payoutSentAt && order.payoutAmount ? order.payoutAmount : amountDue(order)).toFixed(2),
        upiId: order.payoutUpiId,
        paymentId: canManage ? order.razorpayPaymentId : null,
        source: order.gateway,
        reference: order.payoutReference,
        claimedByMe: order.payoutClaimedBy === userId,
        claimed: order.payoutClaimedBy !== null,
        sent: order.payoutSentAt !== null,
        received: order.payoutReceivedAt !== null,
        canConfirm: order.joinRequest.trip.creatorId === userId,
        awaitingAllocation: order.joinRequest.status === 'PAYMENT_COMPLETED' || order.joinRequest.status === 'ALLOCATION_PENDING',
        reconciliationAmount: order.payoutSentAt && order.payoutAmount
          ? Decimal.max(0, order.payoutAmount.sub(amountDue(order))).toFixed(2)
          : '0.00',
        partiallyRefunded: order.status === 'PARTIALLY_REFUNDED',
      })),
    },
  });
});

// Saving a payout ID is self-service organizer onboarding. It does not change
// the account's authorization role or grant access to another account.
router.get('/upi-settings', async (req, res) => {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: requireUserId(req) },
    select: { organizerUpiId: true },
  });
  return res.json({ ok: true, data: { upiId: user.organizerUpiId } });
});

router.put('/upi-settings', async (req, res) => {
  const parsed = upiIdSchema.safeParse(req.body?.upiId);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_FAILED', 'Enter a valid UPI ID.');
  const userId = requireUserId(req);
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { organizerUpiId: parsed.data } }),
    prisma.trip.updateMany({
      where: { creatorId: userId, payoutUpiId: null },
      data: { payoutUpiId: parsed.data },
    }),
  ]);
  return res.json({ ok: true, data: { upiId: parsed.data } });
});


const ledgerQuery = z.object({
  search: z.string().trim().max(120).default(''),
  filter: z.enum(['ALL', 'NEW', 'OPEN_PAYOUTS', 'SENT', 'RECEIVED', 'REFUNDED', 'UNCAPTURED']).default('ALL'),
  after: z.uuid().optional(),
});

const capturedStatuses = ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;
const unseenPayments: Prisma.TripPaymentOrderWhereInput = {
  status: { in: [...capturedStatuses] },
  ownerSeenAt: null,
};

router.get('/admin/notifications', async (req, res) => {
  if (!req.user?.portalAdmin) return fail(res, 403, 'FORBIDDEN', 'Sign in through the owner admin portal to view notifications.');
  res.set('Cache-Control', 'no-store');
  const { after } = z.object({ after: z.string().uuid().optional() }).parse(req.query);
  const [count, rows, pendingGuides, pendingPayouts, openReports, unreadGuideAlerts] = await Promise.all([
    prisma.adminNotification.count({ where: { readAt: null } }),
    prisma.adminNotification.findMany({ take: 26, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      include: { guideProfile: { select: { id: true, archivedAt: true, identitySubmittedAt: true, verifiedStatus: true, user: { select: { profile: { select: { firstName: true, lastName: true } } } } } } },
    }),
    prisma.guideProfile.count({ where: { verifiedStatus: 'PENDING', identitySubmittedAt: { not: null }, archivedAt: null } }),
    prisma.tripPaymentOrder.count({ where: { ...payable, payoutSentAt: null, razorpayTransferId: null, payoutStatus: null } }),
    prisma.safetyReport.count({ where: { status: 'OPEN' } }),
    prisma.adminNotification.count({ where: { entityType: 'GUIDE', readAt: null } }),
  ]);
  const visible = rows.slice(0, 25);
  const paymentIds = visible.filter(row => row.entityType === 'PAYMENT').map(row => row.entityId!);
  const reportIds = visible.filter(row => row.entityType === 'SAFETY_REPORT').map(row => row.entityId!);
  const [payments, reports] = await Promise.all([
    prisma.tripPaymentOrder.findMany({ where: { id: { in: paymentIds } }, select: { id: true, status: true, amount: true, organizerAmount: true, paymentMode: true, payoutSentAt: true, payoutUpiId: true, refundStatus: true, joinRequest: { select: { trip: { select: { name: true } } } }, user: { select: { profile: { select: { firstName: true, lastName: true } } } } } }),
    prisma.safetyReport.findMany({ where: { id: { in: reportIds } }, select: { id: true, status: true, subjectUserId: true, reason: true, kind: true } }),
  ]);
  const items = visible.map(({ guideProfile, ...row }) => {
    const payment = payments.find(p => p.id === row.entityId), report = reports.find(r => r.id === row.entityId);
    const person = guideProfile?.user.profile ?? payment?.user.profile;
    return { ...row, entityId: row.entityId ?? row.guideProfileId,
      applicantName: person ? [person.firstName, person.lastName].filter(Boolean).join(' ') : row.entityType === 'SAFETY_REPORT' ? 'Safety review' : 'Account record',
      guideStatus: guideProfile?.verifiedStatus ?? null,
      context: payment?.joinRequest.trip.name ?? (report ? report.kind + ' / ' + report.reason : null),
      amount: payment?.amount.toString() ?? null, paymentMode: payment?.paymentMode ?? null,
      status: guideProfile?.archivedAt ? 'ARCHIVED' : guideProfile?.verifiedStatus ?? payment?.status ?? report?.status ?? 'UNAVAILABLE',
      available: Boolean(guideProfile || payment || report),
      actionRequired: guideProfile ? !guideProfile.archivedAt && guideProfile.verifiedStatus === 'PENDING' && Boolean(guideProfile.identitySubmittedAt) : payment ? Boolean(payment.payoutUpiId && !payment.payoutSentAt && Number(payment.organizerAmount) > 0 && ['CAPTURED', 'PARTIALLY_REFUNDED'].includes(payment.status)) : report?.status === 'OPEN',
      targetUserId: report?.subjectUserId ?? null,
    };
  });
  return res.json({ ok: true, data: { count, items, attention: { guides: pendingGuides, payouts: pendingPayouts, reports: openReports, total: pendingGuides + pendingPayouts + openReports }, unreadGuideAlerts, next: rows.length > 25 ? items.at(-1)!.id : null } });
});
router.post('/admin/notifications/read', async (req, res) => {
  if (!req.user?.portalAdmin) return fail(res, 403, 'FORBIDDEN', 'Sign in through the owner admin portal to manage notifications.');
  res.set('Cache-Control', 'no-store');
  const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(50) }).strict().parse(req.body);
  await prisma.$transaction(async tx => {
    const payments = await tx.adminNotification.findMany({ where: { id: { in: ids }, entityType: 'PAYMENT', kind: 'PAYMENT_CAPTURED' }, select: { entityId: true } });
    await tx.adminNotification.updateMany({ where: { id: { in: ids }, readAt: null }, data: { readAt: new Date() } });
    await tx.tripPaymentOrder.updateMany({ where: { id: { in: payments.flatMap(p => p.entityId ? [p.entityId] : []) }, ownerSeenAt: null }, data: { ownerSeenAt: new Date() } });
  });
  return res.json({ ok: true, data: { saved: true } });
});

router.get('/admin/unread-payments', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can view new payments.');
  const count = await prisma.tripPaymentOrder.count({ where: unseenPayments });
  return res.json({ ok: true, data: { count } });
});

router.post('/admin/unread-payments/seen', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can mark payments as seen.');
  const parsed = z.object({ ids: z.array(z.uuid()).min(1).max(25) }).safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_FAILED', 'Select up to 25 payments.');
  await prisma.tripPaymentOrder.updateMany({
    where: { ...unseenPayments, id: { in: parsed.data.ids } },
    data: { ownerSeenAt: new Date() },
  });
  await prisma.adminNotification.updateMany({ where: { entityType: 'PAYMENT', entityId: { in: parsed.data.ids }, kind: 'PAYMENT_CAPTURED', readAt: null }, data: { readAt: new Date() } });
  return res.json({ ok: true, data: { saved: true } });
});

router.get('/admin', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can open the payment admin panel.');
  const parsed = ledgerQuery.safeParse(req.query);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_FAILED', 'Check the payment filters.');
  const { search, filter, after } = parsed.data;
  const contains = { contains: search, mode: 'insensitive' as const };
  const filters: Record<typeof filter, Prisma.TripPaymentOrderWhereInput> = {
    ALL: {},
    NEW: unseenPayments,
    OPEN_PAYOUTS: { ...payable, payoutSentAt: null, razorpayTransferId: null, payoutStatus: null },
    SENT: { payoutSentAt: { not: null }, payoutReceivedAt: null },
    RECEIVED: { payoutReceivedAt: { not: null } },
    REFUNDED: { status: { in: ['REFUNDED', 'PARTIALLY_REFUNDED'] } },
    UNCAPTURED: { status: { notIn: [...capturedStatuses] } },
  };
  const where: Prisma.TripPaymentOrderWhereInput = {
    AND: [
      filters[filter],
      ...(search ? [{
        OR: [
          { id: contains }, { razorpayOrderId: contains }, { razorpayPaymentId: contains }, { payoutReference: contains },
          { verificationToken: contains }, { settlementReference: contains }, { payoutUpiId: contains },
          { user: { email: contains } }, { user: { phoneNumber: contains } },
          { user: { profile: { firstName: contains } } }, { user: { profile: { lastName: contains } } },
          { joinRequest: { trip: { name: contains } } },
          { joinRequest: { trip: { creator: { email: contains } } } },
        ],
      }] : []),
    ],
  };
  const limit = 25;
  const live: Prisma.TripPaymentOrderWhereInput = {
    gateway: 'RAZORPAY', paymentMode: 'LIVE', status: { in: [...capturedStatuses] },
  };
  const [orders, totals, refunds, payouts, pendingCount, sentCount] = await Promise.all([
    prisma.tripPaymentOrder.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      include: {
        user: { select: { id: true, email: true, phoneNumber: true, profile: true } },
        currentOf: { select: { id: true } },
        joinRequest: {
          select: {
            status: true, partySize: true, fromCity: true, toCity: true, joiningDate: true, travellerDetails: true,
            trip: { select: { id: true, name: true, startDate: true, creator: {
              select: { id: true, email: true, phoneNumber: true, profile: true },
            } } },
          },
        },
      },
    }),
    prisma.tripPaymentOrder.aggregate({
      where: live,
      _sum: { amount: true, settlementAmount: true, platformFee: true },
    }),
    prisma.tripPaymentOrder.aggregate({
      where: { ...live, refundStatus: 'PROCESSED' },
      _sum: { refundedAmount: true },
    }),
    prisma.tripPaymentOrder.aggregate({
      where: { ...live, payoutSentAt: { not: null } },
      _sum: { payoutAmount: true },
    }),
    prisma.tripPaymentOrder.count({ where: filters.OPEN_PAYOUTS }),
    prisma.tripPaymentOrder.count({ where: filters.SENT }),
  ]);
  const money = (value: Decimal | null) => value?.toFixed(2) ?? null;
  const page = orders.slice(0, limit);
  const bookingRestrictions = await prisma.demoEntity.findMany({
    where: { entityType: 'TRIP_BOOKING', entityId: { in: page.map((order) => order.joinRequestId) } },
    select: { entityId: true, updatedAt: true, _count: { select: { access: true } } },
  });
  const demoByBooking = new Map(bookingRestrictions.map((row) => [row.entityId, row]));
  return res.json({ ok: true, data: {
    totals: {
      capturedLive: money(totals._sum.amount) ?? '0.00',
      confirmedBankCredits: money(totals._sum.settlementAmount) ?? '0.00',
      platformFees: money(totals._sum.platformFee) ?? '0.00',
      processedRefunds: money(refunds._sum.refundedAmount) ?? '0.00',
      recordedPayouts: money(payouts._sum.payoutAmount) ?? '0.00',
      pendingCount,
      sentCount,
    },
    next: orders.length > limit ? (page.at(-1)?.id ?? null) : null,
    items: page.map((o) => {
      const trip = o.joinRequest.trip;
      const demo = demoByBooking.get(o.joinRequestId);
      return {
        id: o.id, bookingId: o.joinRequestId, current: Boolean(o.currentOf),
        demoMode: Boolean(demo), demoAuthorizedUserCount: demo?._count.access ?? 0,
        demoUpdatedAt: demo?.updatedAt.toISOString() ?? null,
        tripId: trip.id, tripName: trip.name, tripStartsAt: trip.startDate,
        traveller: { id: o.user.id, name: displayName(o.user), email: o.user.email, phone: o.user.phoneNumber },
        organizer: { id: trip.creator.id, name: displayName(trip.creator), email: trip.creator.email, phone: trip.creator.phoneNumber },
        bookingStatus: o.joinRequest.status, partySize: o.joinRequest.partySize,
        fromCity: o.joinRequest.fromCity, toCity: o.joinRequest.toCity, joiningDate: o.joinRequest.joiningDate,
        passengers: (parseStoredTravellerDetails(o.joinRequest.travellerDetails) ?? []).map((person) => ({
          name: person.fullName, age: person.age, gender: person.gender, phone: person.phone ?? null,
          idType: person.idType, idLastFour: person.idNumber.slice(-4),
          emergencyName: person.emergencyContactName ?? null, emergencyPhone: person.emergencyContactPhone ?? null,
        })),
        amount: o.amount.toFixed(2), platformFee: money(o.platformFee), organizerShare: money(o.organizerAmount),
        walletDebit: money(o.walletDebit), gatewayDebit: money(o.gatewayDebit),
        paymentStatus: o.status, gateway: o.gateway, paymentMode: o.paymentMode,
        token: o.verificationToken, allocationVerifiedAt: o.verifiedAt,
        orderId: o.razorpayOrderId, paymentId: o.razorpayPaymentId,
        createdAt: o.createdAt, updatedAt: o.updatedAt, capturedAt: o.capturedAt,
        unread: !o.ownerSeenAt && capturedStatuses.some((status) => status === o.status),
        refund: { amount: money(o.refundedAmount), reference: o.razorpayRefundId, status: o.refundStatus, date: o.refundedAt },
        settlement: {
          amount: money(o.settlementAmount), reference: o.settlementReference,
          date: o.settledAt, recordedAt: o.settlementRecordedAt, recordedBy: o.settlementRecordedBy,
          canRecord: o.gateway === 'RAZORPAY' && Boolean(o.razorpayPaymentId) &&
            (o.paymentMode === 'LIVE' || (o.paymentMode === null && env.RAZORPAY_KEY_ID?.startsWith('rzp_live_'))) &&
            capturedStatuses.some((status) => status === o.status) && !o.settlementRecordedAt,
        },
        payout: {
          upiId: o.payoutUpiId, amount: money(o.payoutAmount), due: amountDue(o).toFixed(2),
          reference: o.payoutReference, claimedBy: o.payoutClaimedBy,
          sentAt: o.payoutSentAt, receivedAt: o.payoutReceivedAt,
          routeStatus: o.payoutStatus, routeTransfer: o.razorpayTransferId,
          holdUntil: o.payoutHoldUntil, reversed: money(o.payoutReversedAmount), error: o.payoutError,
        },
      };
    }),
  } });
});


router.post('/admin/:orderId/upi-handoff', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can prepare a payout.');
  const ownerId = requireUserId(req);
  const where = {
    ...payable,
    id: req.params.orderId,
    gateway: 'RAZORPAY',
    paymentMode: 'LIVE',
    razorpayPaymentId: { not: null },
    razorpayTransferId: null,
    payoutStatus: null,
    payoutSentAt: null,
  } satisfies Prisma.TripPaymentOrderWhereInput;
  const order = await prisma.$transaction(async (tx) => {
    await tx.tripPaymentOrder.updateMany({ where: { ...where, payoutClaimedBy: null }, data: { payoutClaimedBy: ownerId } });
    return tx.tripPaymentOrder.findFirst({
      where: { ...where, payoutClaimedBy: ownerId },
      include: { joinRequest: { include: { trip: { include: { creator: { include: { profile: true } } } } } } },
    });
  });
  const upi = upiIdSchema.safeParse(order?.payoutUpiId);
  if (!order || !upi.success) return fail(res, 409, 'INVALID_STATUS', 'This payout is no longer eligible for a PhonePe handoff.');
  return res.json({ ok: true, data: {
    upiId: upi.data,
    amount: amountDue(order).toFixed(2),
    organizer: displayName(order.joinRequest.trip.creator),
  } });
});

const trendingDestination = z.object({
  name: z.string().trim().min(1).max(200),
  location: z.string().trim().max(200),
  tags: z.string().trim().max(300),
  rating: z.number().min(0).max(5),
  image: remoteMediaUrl,
  trendingOrder: z.number().int().min(0).max(10000),
  trending: z.boolean(),
  description: z.string().trim().max(6000),
  specialties: z.array(z.object({
    icon: z.string().trim().max(40),
    title: z.string().trim().min(1).max(120),
    desc: z.string().trim().max(600),
  })).max(20),
});

router.get('/admin/destinations', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the owner can manage trending destinations.');
  const data = await prisma.destination.findMany({ orderBy: [{ trending: 'desc' }, { trendingOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }] });
  const restrictions = data.length ? await prisma.demoEntity.findMany({
    where: { entityType: 'DESTINATION', entityId: { in: data.map((row) => row.id) } },
    select: { entityId: true, updatedAt: true, _count: { select: { access: true } } },
  }) : [];
  const byId = new Map(restrictions.map((row) => [row.entityId, row]));
  return res.json({ ok: true, data: data.map((row) => ({
    ...row,
    demoMode: byId.has(row.id),
    demoAuthorizedUserCount: byId.get(row.id)?._count.access ?? 0,
    demoUpdatedAt: byId.get(row.id)?.updatedAt.toISOString() ?? null,
  })) });
});

router.post('/admin/destinations', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the owner can manage trending destinations.');
  const parsed = trendingDestination.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Check the destination details.');
  const created = await prisma.destination.create({ data: parsed.data });
  await invalidateTrendingDestinations();
  return res.status(201).json({ ok: true, data: created });
});

router.put('/admin/destinations/:id', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the owner can manage trending destinations.');
  const parsed = trendingDestination.extend({ updatedAt: z.iso.datetime() }).safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Check the destination details.');
  const { updatedAt, ...data } = parsed.data;
  const updated = await prisma.destination.updateMany({ where: { id: req.params.id, updatedAt: new Date(updatedAt) }, data });
  if (!updated.count) return fail(res, 409, 'CONFLICT', 'The destination changed. Reload it before saving.');
  await invalidateTrendingDestinations();
  return res.json({ ok: true, data: { saved: true } });
});

const directoryQuery = z.object({
  section: z.enum(['users', 'organizers', 'trips', 'guides']),
  search: z.string().trim().max(120).default(''),
  after: z.uuid().optional(),
});

router.get('/admin/directory', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can view the admin directory.');
  const parsed = directoryQuery.safeParse(req.query);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_FAILED', 'Check the directory filters.');
  const { section, search, after } = parsed.data;
  const match = { contains: search, mode: 'insensitive' as const };
  const userSearch = search ? { OR: [
    { id: search }, { email: match }, { phoneNumber: match },
    { profile: { firstName: match } }, { profile: { lastName: match } },
  ] } : {};
  const page = { orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    take: 26, ...(after ? { cursor: { id: after }, skip: 1 } : {}) };
  const person = { id: true, email: true, phoneNumber: true, profile: { select: { firstName: true, lastName: true } } } as const;
  const respond = async (entityType: DemoEntityType, rows: { id: string; title: string; fields: Record<string, unknown> }[]) => {
    const ids = rows.slice(0, 25).map((row) => row.id);
    const restrictions = ids.length ? await prisma.demoEntity.findMany({
      where: { entityType, entityId: { in: ids } },
      select: { entityId: true, updatedAt: true, _count: { select: { access: true } } },
    }) : [];
    const byId = new Map(restrictions.map((row) => [row.entityId, row]));
    return res.json({ ok: true, data: { items: rows.slice(0, 25).map((row) => ({
      ...row,
      demoMode: byId.has(row.id),
      demoAuthorizedUserCount: byId.get(row.id)?._count.access ?? 0,
      demoUpdatedAt: byId.get(row.id)?.updatedAt.toISOString() ?? null,
    })), next: rows.length > 25 ? rows[24]?.id : null } });
  };

  if (section === 'trips') {
    const trips = await prisma.trip.findMany({
      ...page,
      where: search ? { OR: [{ id: search }, { name: match }, { creatorId: search }, { creator: userSearch }] } : {},
      include: {
        creator: { select: person },
        timeline: { orderBy: { order: 'asc' } },
        itinerary: { orderBy: { day: 'asc' } },
        checklist: true,
        _count: { select: { members: true, requests: true, bookings: true, reviews: true } },
      },
    });
    return respond('TRIP', trips.map((trip) => ({
      id: trip.id, title: trip.name,
      fields: { ...trip, creator: trip.creator ? { ...trip.creator, name: displayName(trip.creator) } : null },
    })));
  }
  if (section === 'guides') {
    const guides = await prisma.guideProfile.findMany({
      ...page,
      where: search ? { OR: [{ id: search }, { user: userSearch }] } : {},
      select: {
        id: true, userId: true, user: { select: person }, licenseNumber: true,
        archivedAt: true, identitySubmittedAt: true, licenseReviewStatus: true, verifiedStatus: true, experienceYears: true, expertisePlaces: true, languagesSpoken: true,
        hourlyRate: true, dailyRate: true, availability: true, rating: true, createdAt: true, updatedAt: true,
        packages: true, serviceZones: true, _count: { select: { bookings: true, reviews: true, quotes: true } },
      },
    });
    return respond('GUIDE', guides.map((guide) => ({
      id: guide.id, title: displayName(guide.user), fields: guide,
    })));
  }
  const rows = await prisma.user.findMany({
    ...page,
    where: {
      ...userSearch,
      ...(section === 'organizers' ? { AND: [{ OR: [
        { role: 'ORGANIZER' }, { organizerUpiId: { not: null } }, { createdTrips: { some: {} } },
      ] }] } : {}),
    },
    select: {
      ...person, role: true, verificationStatus: true, createdAt: true, updatedAt: true,
      organizerUpiId: true, profile: true, safetyStatus: true,
      guideProfile: { select: { id: true, verifiedStatus: true } },
      createdTrips: { select: { id: true, name: true, status: true, startDate: true }, take: 25, orderBy: { startDate: 'desc' } },
      tripMemberships: { select: { tripId: true, role: true, trip: { select: { name: true } } },
        take: 25, orderBy: { joinedAt: 'desc' } },
      _count: { select: { createdTrips: true, tripMemberships: true, joinRequests: true } },
    },
  });
  return respond('USER', rows.map((row) => ({ id: row.id, title: displayName(row), fields: row })));
});

// Owner-only, centralized Demo Mode management. Each request re-reads grants;
// no client-side toggle can bypass the backend visibility checks.
router.get('/admin/demo/users', async (req, res) => {
  if (!(await canManagePayouts(req))) return demoFail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can manage Demo Mode access.');
  const parsed = demoUserSearchSchema.safeParse(req.query);
  if (!parsed.success) return demoFail(res, 400, 'VALIDATION_FAILED', 'Check the user search text.');
  const search = parsed.data.search;
  const match = { contains: search, mode: 'insensitive' as const };
  const users = await prisma.user.findMany({
    where: search ? { OR: [
      { id: search }, { email: match }, { phoneNumber: match },
      { profile: { firstName: match } }, { profile: { lastName: match } },
    ] } : {},
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 30,
    select: { id: true, email: true, phoneNumber: true, profile: { select: { firstName: true, lastName: true, avatarUrl: true } } },
  });
  return res.json({ ok: true, data: users.map((user) => ({
    id: user.id,
    name: `${user.profile?.firstName ?? ''} ${user.profile?.lastName ?? ''}`.trim() || user.email || user.phoneNumber || user.id,
    email: user.email,
    phoneNumber: user.phoneNumber,
    avatarUrl: user.profile?.avatarUrl ?? null,
  })) });
});

router.get('/admin/demo/components', async (req, res) => {
  if (!(await canManagePayouts(req))) return demoFail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can manage Demo Mode access.');
  const restrictions = await prisma.demoEntity.findMany({
    where: { entityType: 'APP_COMPONENT', entityId: { in: [...DEMO_COMPONENTS] } },
    select: { entityId: true, updatedAt: true, _count: { select: { access: true } } },
  });
  const byId = new Map(restrictions.map((row) => [row.entityId, row]));
  return res.json({ ok: true, data: DEMO_COMPONENTS.map((entityId) => ({
    entityType: 'APP_COMPONENT' as const,
    entityId,
    title: DEMO_COMPONENT_LABELS[entityId],
    demoMode: byId.has(entityId),
    updatedAt: byId.get(entityId)?.updatedAt.toISOString() ?? null,
    authorizedUserCount: byId.get(entityId)?._count.access ?? 0,
  })) });
});

router.get('/admin/demo/:entityType/:entityId', async (req, res) => {
  if (!(await canManagePayouts(req))) return demoFail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can manage Demo Mode access.');
  const parsedType = demoEntityTypeSchema.safeParse(req.params.entityType);
  if (!parsedType.success || !req.params.entityId || !(await demoEntityExists(parsedType.data, req.params.entityId))) {
    return demoFail(res, 404, 'NOT_FOUND', 'The selected record is not available for Demo Mode.');
  }
  const entity = await prisma.demoEntity.findUnique({
    where: { entityType_entityId: { entityType: parsedType.data, entityId: req.params.entityId } },
    include: { access: { orderBy: { grantedAt: 'asc' }, select: { userId: true } } },
  });
  const users = await demoAdminUsers(entity?.access.map((grant) => grant.userId) ?? []);
  return res.json({ ok: true, data: {
    entityType: parsedType.data,
    entityId: req.params.entityId,
    demoMode: Boolean(entity),
    updatedAt: entity?.updatedAt.toISOString() ?? null,
    users,
  } });
});

router.put('/admin/demo/:entityType/:entityId', async (req, res) => {
  if (!(await canManagePayouts(req))) return demoFail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can manage Demo Mode access.');
  const parsedType = demoEntityTypeSchema.safeParse(req.params.entityType);
  const parsed = demoUpdateSchema.safeParse(req.body);
  if (!parsedType.success || !parsed.success || !req.params.entityId) {
    return demoFail(res, 400, 'VALIDATION_FAILED', 'Check the Demo Mode selection.');
  }
  const entityType = parsedType.data;
  const entityId = req.params.entityId;
  const { demoMode, userIds, expectedUpdatedAt } = parsed.data;
  if (!(await demoEntityExists(entityType, entityId))) return demoFail(res, 404, 'NOT_FOUND', 'The selected record no longer exists.');
  const uniqueUserIds = [...new Set(userIds)];
  if (uniqueUserIds.length !== userIds.length) return demoFail(res, 400, 'VALIDATION_FAILED', 'A user was selected more than once.');
  const users = await prisma.user.count({ where: { id: { in: uniqueUserIds } } });
  if (users !== uniqueUserIds.length) return demoFail(res, 400, 'VALIDATION_FAILED', 'One or more selected users no longer exist.');

  const adminId = requireUserId(req);
  try {
    if (demoMode) {
      try { await assertDemoMediaPrivate(entityType, entityId); }
      catch (error) { return demoFail(res, 409, 'MEDIA_NOT_PRIVATE', error instanceof Error ? error.message : 'Media privacy could not be verified.'); }
    }
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "DemoEntity" WHERE "entityType" = ${entityType} AND "entityId" = ${entityId} FOR UPDATE`;
      const current = await tx.demoEntity.findUnique({
        where: { entityType_entityId: { entityType, entityId } },
        include: { access: { select: { userId: true } } },
      });
      if ((current?.updatedAt.toISOString() ?? null) !== (expectedUpdatedAt ?? null)) return null;

      if (!demoMode) {
        if (!current) return { demoMode: false, updatedAt: null as string | null };
        for (const grant of current.access) {
          await tx.portalAdminLog.create({ data: { adminId, action: `DEMO_ACCESS_REVOKED:${entityType}:${entityId}:${grant.userId}` } });
        }
        await tx.demoEntity.delete({ where: { id: current.id } });
        await tx.portalAdminLog.create({ data: { adminId, action: `DEMO_MODE_DISABLED:${entityType}:${entityId}` } });
        return { demoMode: false, updatedAt: null as string | null };
      }

      const entity = current
        ? await tx.demoEntity.update({ where: { id: current.id }, data: { updatedAt: new Date() } })
        : await tx.demoEntity.create({ data: { entityType, entityId, createdBy: adminId } });
      const previous = new Set(current?.access.map((grant) => grant.userId) ?? []);
      const next = new Set(uniqueUserIds);
      const added = uniqueUserIds.filter((userId) => !previous.has(userId));
      const removed = [...previous].filter((userId) => !next.has(userId));
      if (removed.length) await tx.demoEntityAccess.deleteMany({ where: { entityType, entityId, userId: { in: removed } } });
      if (added.length) await tx.demoEntityAccess.createMany({ data: added.map((userId) => ({ entityType, entityId, userId, grantedBy: adminId })) });
      if (!current) await tx.portalAdminLog.create({ data: { adminId, action: `DEMO_MODE_ENABLED:${entityType}:${entityId}` } });
      for (const userId of added) await tx.portalAdminLog.create({ data: { adminId, action: `DEMO_ACCESS_GRANTED:${entityType}:${entityId}:${userId}` } });
      for (const userId of removed) await tx.portalAdminLog.create({ data: { adminId, action: `DEMO_ACCESS_REVOKED:${entityType}:${entityId}:${userId}` } });
      return { demoMode: true, updatedAt: entity.updatedAt.toISOString() };
    }, { isolationLevel: 'Serializable' });

    if (!result) return demoFail(res, 409, 'CONFLICT', 'Demo Mode access changed in another session. Reload it and try again.');
    // A content-free broadcast makes connected clients discard data they may
    // have cached before this visibility or allowlist change.
    req.app.get('socketio')?.emit('demoVisibilityChanged');
    const updatedUsers = result.demoMode ? await demoAdminUsers(uniqueUserIds) : [];
    return res.json({ ok: true, data: { ...result, users: updatedUsers } });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && ['P2002', 'P2034'].includes(String((error as { code?: string }).code))) {
      return demoFail(res, 409, 'CONFLICT', 'Demo Mode was changed in another session. Reload it and try again.');
    }
    logger.error('[Admin] Demo Mode update failed:', error);
    return demoFail(res, 500, 'INTERNAL', 'Could not save Demo Mode access.');
  }
});

const adminGuideApproval = z.object({ decision: z.literal('APPROVED') });

router.post('/admin/guides/:guideId/license/approve', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can review guide licences.');
  if (!adminGuideApproval.safeParse(req.body).success) return fail(res, 400, 'VALIDATION_FAILED', 'Invalid licence decision.');

  const guideId = req.params.guideId!;
  const guide = await prisma.guideProfile.findUnique({
    where: { id: guideId },
    select: { id: true, licenseNumber: true, licenseReviewStatus: true },
  });
  if (!guide) return fail(res, 404, 'NOT_FOUND', 'Guide application not found.');
  if (!guide.licenseNumber) return fail(res, 409, 'LICENSE_NOT_PROVIDED', 'This guide did not provide an optional licence number.');
  if (guide.licenseReviewStatus !== 'PENDING') return fail(res, 409, 'LICENSE_NOT_PENDING', 'This licence is not awaiting review.');

  const result = await prisma.$transaction(async tx => {
    const changed = await tx.guideProfile.updateMany({ where: { id: guideId, licenseReviewStatus: 'PENDING' }, data: { licenseReviewStatus: 'APPROVED' } });
    if (!changed.count) return null;
    await tx.portalAdminLog.create({ data: { adminId: requireUserId(req), action: `GUIDE_LICENSE_APPROVED:${guideId}` } });
    const current = await tx.guideProfile.findUniqueOrThrow({ where: { id: guideId } });
    return { id: current.id, notice: await createGuideNotice(tx, current.userId, 'LICENSE_APPROVED') };
  });
  if (!result) return fail(res, 409, 'LICENSE_NOT_PENDING', 'This licence is no longer awaiting review.');
  await deliverGuideNotice(req.app.get('socketio'), result.notice);
  return res.json({ ok: true, data: { id: result.id, licenseReviewStatus: 'APPROVED' } });
});

router.post('/admin/guides/:guideId/guide/approve', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can approve guides.');
  const input = z.object({ decision: z.literal('APPROVED'), identityReviewed: z.literal(true), expectedIdentityRevision: z.string().uuid() }).safeParse(req.body);
  if (!input.success) return fail(res, 400, 'IDENTITY_REVIEW_REQUIRED', 'Open and review the current ID document and portrait before approving this guide.');

  const guideId = req.params.guideId!;
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guideId} FOR UPDATE`;
    const guide = await tx.guideProfile.findUnique({ where: { id: guideId }, include: { identityVerification: true } });
    if (!guide) return { error: 'NOT_FOUND' } as const;
    if (guide.verifiedStatus !== 'PENDING') return { error: 'GUIDE_NOT_PENDING' } as const;
    if (guide.licenseNumber && guide.licenseReviewStatus !== 'APPROVED') return { error: 'LICENSE_REVIEW_REQUIRED' } as const;
    const identity = guide.identityVerification;
    if (!identity?.payloadEncrypted || identity.purgeAfter <= new Date()) return { error: 'IDENTITY_DOCUMENTS_REQUIRED' } as const;
    if (identity.revision !== input.data.expectedIdentityRevision) return { error: 'IDENTITY_CHANGED' } as const;
    try { decryptGuideIdentity(identity.payloadEncrypted, guide.userId); } catch { return { error: 'IDENTITY_DOCUMENTS_UNAVAILABLE' } as const; }
    const now = new Date();
    await tx.guideIdentityVerification.update({ where: { id: identity.id }, data: { reviewedAt: now, reviewedBy: requireUserId(req), purgeAfter: new Date(now.getTime() + 30 * 86_400_000) } });
    await tx.portalAdminLog.create({ data: { adminId: requireUserId(req), action: `GUIDE_IDENTITY_APPROVED:${guideId}:${identity.submittedAt.toISOString()}` } });
    const updated = await tx.guideProfile.update({ where: { id: guideId }, data: { verifiedStatus: 'VERIFIED' } });
    await tx.adminNotification.updateMany({ where: { guideProfileId: guideId, readAt: null }, data: { readAt: now } });
    return { id: updated.id, verifiedStatus: updated.verifiedStatus, notice: await createGuideNotice(tx, updated.userId, 'APPROVED') } as const;
  });
  if ('error' in result) return fail(res, result.error === 'NOT_FOUND' ? 404 : 409, result.error, 'Guide approval requires the current ID document and portrait, a pending application, and approval of any supplied licence. Reload the review if documents changed.');
  await deliverGuideNotice(req.app.get('socketio'), result.notice);
  return res.json({ ok: true, data: { id: result.id, verifiedStatus: result.verifiedStatus } });
});

router.post('/admin/guides/:guideId/identity/reject', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can review guide documents.');
  const input = z.object({ expectedIdentityRevision: z.string().uuid(), reason: z.enum(['UNMASKED_ID', 'UNCLEAR', 'MISMATCH', 'OTHER']) }).safeParse(req.body);
  if (!input.success) return fail(res, 400, 'VALIDATION_FAILED', 'Select a review reason and reload the current submission.');
  const result = await prisma.$transaction(async tx => {
    const guideId = req.params.guideId!;
    await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guideId} FOR UPDATE`;
    const identity = await tx.guideIdentityVerification.findUnique({ where: { guideProfileId: guideId } });
    if (!identity || identity.revision !== input.data.expectedIdentityRevision) return false;
    const now = new Date();
    await tx.guideIdentityVerification.update({ where: { id: identity.id }, data: { payloadEncrypted: null, reviewedAt: now, reviewedBy: requireUserId(req), purgeAfter: now } });
    const rejected = await tx.guideProfile.update({ where: { id: guideId }, data: { verifiedStatus: 'REJECTED' } });
    await tx.portalAdminLog.create({ data: { adminId: requireUserId(req), action: `GUIDE_IDENTITY_REJECTED:${guideId}:${input.data.reason}` } });
    await tx.adminNotification.updateMany({ where: { guideProfileId: guideId, readAt: null }, data: { readAt: now } });
    return createGuideNotice(tx, rejected.userId, 'REJECTED', input.data.reason);
  });
  if (!result) return fail(res, 409, 'IDENTITY_CHANGED', 'Reload the current submission before reviewing it.');
  await deliverGuideNotice(req.app.get('socketio'), result);
  return res.json({ ok: true, data: { rejected: true } });
});

router.get('/admin/guides/:guideId/identity', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can view guide identity documents.');
  res.set('Cache-Control', 'no-store');
  const identity = await prisma.guideIdentityVerification.findUnique({ where: { guideProfileId: req.params.guideId! }, include: { guideProfile: { select: { userId: true } } } });
  if (!identity) return res.json({ ok: true, data: null });
  let images: { document: string; portrait: string } | null = null;
  let documentNumber: string | null = null;
  if (identity.payloadEncrypted && identity.purgeAfter > new Date()) {
    try {
      const payload = decryptGuideIdentity(identity.payloadEncrypted, identity.guideProfile.userId);
      documentNumber = payload.documentType === 'AADHAAR' && payload.documentNumber.length === 4 ? null : payload.documentNumber;
      images = { document: `data:${payload.document.contentType};base64,${payload.document.base64}`, portrait: `data:${payload.portrait.contentType};base64,${payload.portrait.base64}` };
    } catch { return fail(res, 503, 'IDENTITY_DOCUMENTS_UNAVAILABLE', 'Documents could not be decrypted. Do not approve this application.'); }
  }
  await prisma.portalAdminLog.create({ data: { adminId: requireUserId(req), action: `GUIDE_IDENTITY_VIEWED:${req.params.guideId}` } });
  return res.json({ ok: true, data: { revision: identity.revision, documentType: identity.documentType, numberLastFour: identity.numberLastFour, documentNumber, submittedAt: identity.submittedAt, consentedAt: identity.consentedAt, purgeAfter: identity.purgeAfter, reviewedAt: identity.reviewedAt, images } });
});


const managedBookingStatuses = ['PAYMENT_COMPLETED', 'ALLOCATION_PENDING', 'CONFIRMED'] as const;

router.get('/admin/management', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can open management.');
  const [users, organizers, trips, activeTrips, guides, tripRequests, bookings, guideBookings, openReports, recentUsers, recentTrips, recentBookings, recentReports] = await Promise.all([
    prisma.user.count(),
    prisma.user.count({ where: { OR: [{ role: 'ORGANIZER' }, { organizerUpiId: { not: null } }, { createdTrips: { some: {} } }] } }),
    prisma.trip.count(),
    prisma.trip.count({ where: { status: 'ACTIVE' } }),
    prisma.guideProfile.count(),
    prisma.joinRequest.count(),
    prisma.joinRequest.count({ where: { status: { in: [...managedBookingStatuses] } } }),
    prisma.booking.count({ where: { type: 'GUIDE' } }),
    prisma.safetyReport.count({ where: { status: 'OPEN' } }),
    prisma.user.findMany({ orderBy: { createdAt: 'desc' }, take: 6,
      select: { id: true, email: true, role: true, createdAt: true, organizerUpiId: true,
        profile: { select: { firstName: true, lastName: true } }, _count: { select: { createdTrips: true } } } }),
    prisma.trip.findMany({ orderBy: { createdAt: 'desc' }, take: 6,
      select: { id: true, name: true, status: true, cities: true, startDate: true, availableSeats: true, totalSeats: true } }),
    prisma.joinRequest.findMany({ orderBy: { updatedAt: 'desc' }, take: 8,
      select: { id: true, status: true, partySize: true, updatedAt: true,
        user: { select: { id: true, email: true, profile: { select: { firstName: true, lastName: true } } } },
        trip: { select: { name: true } } } }),
    prisma.safetyReport.findMany({ where: { status: 'OPEN' }, orderBy: { createdAt: 'desc' }, take: 6,
      select: { id: true, kind: true, reason: true, subjectUserId: true, reporterId: true, createdAt: true } }),
  ]);
  return res.json({ ok: true, data: {
    users, organizers, trips, activeTrips, guides, tripRequests, bookings, guideBookings, openReports,
    recentUsers: recentUsers.map((user) => ({ id: user.id, name: displayName(user),
      role: user.role === 'TOURIST' && (user.organizerUpiId || user._count.createdTrips > 0) ? 'ORGANIZER' : user.role,
      createdAt: user.createdAt })),
    recentTrips,
    recentBookings: recentBookings.map(({ user, trip, ...booking }) => ({ ...booking, userId: user.id, travellerName: displayName(user), tripName: trip.name })),
    recentReports,
  } });
});

const userRecordQuery = z.object({
  section: z.string().min(1).max(30).default('overview'),
  after: z.uuid().optional(),
});

router.get('/admin/users/:userId', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can open user records.');
  const id = z.uuid().safeParse(req.params.userId);
  const query = userRecordQuery.safeParse(req.query);
  if (!id.success || !query.success) return fail(res, 400, 'VALIDATION_FAILED', 'Check the user record request.');
  const { section, after } = query.data;
  const userId = id.data;
  if (section === 'overview') {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: {
      id: true, email: true, phoneNumber: true, role: true, createdAt: true, updatedAt: true,
      verificationStatus: true, organizerUpiId: true, profile: true,
      guideProfile: { select: { id: true, verifiedStatus: true, experienceYears: true, expertisePlaces: true,
        languagesSpoken: true, hourlyRate: true, dailyRate: true, rating: true, availability: true,
        packages: true, serviceZones: true, createdAt: true, updatedAt: true } },
      wallet: { select: { balance: true, rewardPoints: true } },
      contentAcceptance: { select: { version: true, acceptedAt: true } },
      safetyStatus: { select: { suspended: true, reason: true, updatedAt: true } },
      socialLogins: { select: { provider: true, createdAt: true } },
      _count: { select: {
        createdTrips: true, tripMemberships: true, joinRequests: true, bookings: true, tripPaymentOrders: true,
        createdGroups: true, groupMemberships: true, groupPosts: true, groupComments: true, stories: true,
        storyLikes: true, storyViews: true, blogs: true, likes: true, comments: true, followers: true, following: true,
        chatMemberships: true, sentMessages: true, guideReviews: true, savedDestinations: true, sessions: true,
        notifications: true, consentRecords: true, sosAlerts: true,
      } },
    } });
    if (!user) return fail(res, 404, 'NOT_FOUND', 'User account not found.');
    const [tripBookings, guideBookings] = await Promise.all([
      prisma.joinRequest.count({ where: { userId, status: { in: [...managedBookingStatuses] } } }),
      prisma.booking.count({ where: { type: 'GUIDE', OR: [{ userId }, { guide: { userId } }] } }),
      req.user?.portalAdmin
        ? prisma.portalAdminLog.create({ data: { adminId: requireUserId(req), action: 'USER_RECORD_VIEW:' + userId } })
        : prisma.adminLog.create({ data: { adminId: requireUserId(req), action: 'USER_RECORD_VIEW:' + userId } }),
    ]);
    return res.json({ ok: true, data: { title: displayName(user), fields: {
      ...user, _count: { ...user._count, tripBookings, guideBookings },
    } } });
  }

  if (!(await prisma.user.count({ where: { id: userId } }))) return fail(res, 404, 'NOT_FOUND', 'User account not found.');
  if (section === 'activity') {
    const sources = userRecordSources(prisma, userId, 8);
    const latest = await Promise.all(Object.entries(sources).map(async ([source, load]) => {
      const records: Array<{ id: string } & Record<string, unknown>> = await load();
      return records.flatMap((record) => {
        const stamps = {
          created: record.createdAt ?? record.joinedAt ?? record.startedAt ?? record.alertTime,
          captured: record.capturedAt, refunded: record.refundedAt, 'payout sent': record.payoutSentAt,
          'payout acknowledged': record.payoutReceivedAt, 'bank credit recorded': record.settlementRecordedAt,
          'story last viewed': record.lastViewedAt, 'session revoked': record.revokedAt, resolved: record.resolvedAt, 'report reviewed': record.reviewedAt,
          updated: record.updatedAt instanceof Date && record.createdAt instanceof Date &&
            record.updatedAt.getTime() > record.createdAt.getTime() ? record.updatedAt : undefined,
        };
        return Object.entries(stamps).flatMap(([event, date]) =>
          date instanceof Date ? [{ id: record.id + ':' + event, source, event, date, reference: record.id }] : []);
      });
    }));
    return res.json({ ok: true, data: {
      items: latest.flat().sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, 60), next: null,
    } });
  }

  const sources = userRecordSources(prisma, userId, 26, after);
  if (!Object.hasOwn(sources, section)) return fail(res, 400, 'VALIDATION_FAILED', 'Unknown user record section.');
  const records = await sources[section as keyof typeof sources]();
  const pageRecords = records.slice(0, 25);
  const targetRecords: Array<{ entityType: 'TRIP_BOOKING' | 'GUIDE_BOOKING' | 'TRIP' | 'STORY'; entityId: string; rowId: string }> = [];
  pageRecords.forEach((record) => {
    const typed = record as { id: string; type?: string; trip?: { id?: string }; story?: { id?: string } };
    if (section === 'joinRequests') targetRecords.push({ entityType: 'TRIP_BOOKING', entityId: typed.id, rowId: typed.id });
    if (section === 'bookings' && typed.type === 'GUIDE') targetRecords.push({ entityType: 'GUIDE_BOOKING', entityId: typed.id, rowId: typed.id });
    if (section === 'createdTrips') targetRecords.push({ entityType: 'TRIP', entityId: typed.id, rowId: typed.id });
    if (section === 'tripMemberships' && typed.trip?.id) targetRecords.push({ entityType: 'TRIP', entityId: typed.trip.id, rowId: typed.id });
    if (section === 'stories') targetRecords.push({ entityType: 'STORY', entityId: typed.id, rowId: typed.id });
  });
  const restrictions = await prisma.demoEntity.findMany({
    where: { OR: targetRecords.map(({ entityType, entityId }) => ({ entityType, entityId })) },
    select: { entityType: true, entityId: true, updatedAt: true, _count: { select: { access: true } } },
  });
  const demoById = new Map(restrictions.map((row) => [`${row.entityType}:${row.entityId}`, row]));
  const items = pageRecords.map((record) => {
    const typed = record as { id: string; type?: string; trip?: { id?: string }; story?: { id?: string } };
    const descriptor = targetRecords.find((candidate) => candidate.rowId === typed.id);
    if (!descriptor) return record;
    const demo = demoById.get(`${descriptor.entityType}:${descriptor.entityId}`);
    return {
      ...record,
      demoEntityType: descriptor.entityType,
      demoEntityId: descriptor.entityId,
      demoMode: Boolean(demo),
      demoAuthorizedUserCount: demo?._count.access ?? 0,
      demoUpdatedAt: demo?.updatedAt.toISOString() ?? null,
    };
  });
  return res.json({ ok: true, data: { items, next: records.length > 25 ? records[24]?.id : null } });
});

const settlementSchema = z.object({
  reference: z.string().trim().min(6).max(80).regex(/^[a-z0-9_-]+$/i),
  amount: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/),
  date: z.iso.date().refine((date) => date <= new Date().toISOString().slice(0, 10)),
});

router.put('/admin/:orderId/settlement', async (req, res) => {
  if (!(await canManagePayouts(req))) return fail(res, 403, 'FORBIDDEN', 'Only the Yatrenzo owner can record bank settlement.');
  const id = z.uuid().safeParse(req.params.orderId);
  const parsed = settlementSchema.safeParse(req.body);
  if (!id.success || !parsed.success) return fail(res, 400, 'VALIDATION_FAILED', 'Enter the bank credit, its reference, and the settlement date.');
  const amount = new Decimal(parsed.data.amount);
  if (amount.lte(0)) return fail(res, 400, 'VALIDATION_FAILED', 'Bank credit must be greater than zero.');
  const owner = requireUserId(req);
  const result = await prisma.tripPaymentOrder.updateMany({
    where: {
      id: id.data, gateway: 'RAZORPAY', razorpayPaymentId: { not: null },
      status: { in: [...capturedStatuses] }, amount: { gte: amount }, settlementRecordedAt: null,
      OR: [{ paymentMode: 'LIVE' }, ...(env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? [{ paymentMode: null }] : [])],
    },
    data: {
      paymentMode: 'LIVE', settlementAmount: amount, settlementReference: parsed.data.reference,
      settledAt: new Date(parsed.data.date + 'T00:00:00.000Z'), settlementRecordedAt: new Date(), settlementRecordedBy: owner,
    },
  });
  if (!result.count) return fail(res, 409, 'INVALID_STATUS', 'Use an unreconciled live capture and a credit no greater than the payment amount.');
  return res.json({ ok: true, data: { saved: true } });
});

const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }),
  z.object({ action: z.literal('release') }),
  z.object({ action: z.literal('sent'), reference: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{6,40}$/) }),
  z.object({ action: z.literal('received') }),
]);

router.post('/manual/:orderId', async (req, res) => {
  const parsed = actionSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_FAILED', 'Check the payout action or UPI transaction reference.');
  const userId = requireUserId(req);
  const action = parsed.data;
  if (action.action !== 'received' && !(await canManagePayouts(req))) {
    return fail(res, 403, 'FORBIDDEN', 'Only the configured Yatrenzo owner can record outgoing payouts.');
  }

  const where = { ...payable, id: req.params.orderId };

  try {
    const result = await (async () => {
      switch (action.action) {
        case 'claim':
          return prisma.tripPaymentOrder.updateMany({
            where: { ...where, payoutClaimedBy: null, payoutSentAt: null },
            data: { payoutClaimedBy: userId },
          });
        case 'release':
          return prisma.tripPaymentOrder.updateMany({
            where: { ...where, payoutClaimedBy: userId, payoutSentAt: null },
            data: { payoutClaimedBy: null },
          });
        case 'sent':
          return prisma.$transaction(async (tx) => {
            const order = await tx.tripPaymentOrder.findFirst({
              where: { ...where, payoutClaimedBy: userId },
              include: { joinRequest: { include: { trip: true } } },
            });
            if (!order) return { count: 0 };
            if (order.payoutSentAt) return { count: order.payoutReference === action.reference ? 1 : 0 };
            const amount = amountDue(order);
            const changed = await tx.tripPaymentOrder.updateMany({
              where: { ...where, payoutClaimedBy: userId, payoutSentAt: null },
              data: { payoutReference: action.reference, payoutSentAt: new Date(), payoutAmount: amount },
            });
            if (changed.count) {
              const trip = order.joinRequest.trip;
              await tx.notification.create({
                data: {
                  userId: trip.creatorId,
                  type: 'TRIP',
                  title: 'UPI payout sent',
                  content: `Yatrenzo recorded a payout of ₹${amount.toFixed(2)} for ${trip.name}. Reference: ${action.reference}. Check your account and confirm receipt in Payouts.`,
                  time: 'Just now',
                  unread: true,
                  tripId: trip.id,
                  joinRequestId: order.joinRequestId,
                },
              });
              return changed;
            }
            const recorded = await tx.tripPaymentOrder.count({
              where: { ...where, payoutClaimedBy: userId, payoutReference: action.reference, payoutSentAt: { not: null } },
            });
            return { count: recorded };
          });
        case 'received':
          return prisma.$transaction(async tx => {
          const result = await tx.tripPaymentOrder.updateMany({
            where: { ...where, payoutSentAt: { not: null }, payoutReceivedAt: null, joinRequest: { trip: { creatorId: userId } } },
            data: { payoutReceivedAt: new Date() },
          });
          if (result.count) await createAdminNotice(tx, { entityType: 'PAYMENT', entityId: req.params.orderId!, kind: 'PAYOUT_RECEIVED', title: 'Organizer confirmed payout receipt', content: 'The organizer acknowledged the recorded UPI payout. Open the payment record for reconciliation.', dedupeKey: `payout-received:${req.params.orderId}` });
          return result;
          });
      }
    })();
    if (result.count === 0) return fail(res, 409, 'INVALID_STATUS', 'This payout is no longer available for that action.');
    return res.json({ ok: true, data: { saved: true } });
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') {
      return fail(res, 409, 'CONFLICT', 'This UPI transaction reference is already recorded.');
    }
    throw err;
  }
});

router.get('/earnings', async (req, res) => {
  const userId = requireUserId(req);
  try {
    const orders = await prisma.tripPaymentOrder.findMany({
      where: {
        status: { in: ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED'] },
        joinRequest: { trip: { creatorId: userId } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        user: { include: { profile: true } },
        joinRequest: { select: { status: true, partySize: true, trip: { select: { id: true, name: true, startDate: true } } } },
      },
    });

    const zero = () => new Decimal(0);
    const totals = { onHold: zero(), released: zero(), awaitingAccount: zero(), awaitingConfirmation: zero(), reversed: zero(), manual: zero() };
    const now = Date.now();

    const items = orders.map((o) => {
      const share = new Decimal(o.payoutAmount ?? o.organizerAmount ?? o.amount);
      const reversed = new Decimal(o.payoutReversedAmount ?? 0);
      const net = Decimal.max(0, share.sub(reversed));
      // Razorpay releases a held transfer on its own at payoutHoldUntil.
      let state: string;
      if (o.payoutStatus === null) state = o.status === 'CAPTURED' ? 'AWAITING_CONFIRMATION' : 'REFUNDED';
      else if (o.payoutStatus === 'ON_HOLD' || o.payoutStatus === 'PARTIALLY_REVERSED')
        state = o.payoutHoldUntil && o.payoutHoldUntil.getTime() <= now ? 'RELEASED' : 'ON_HOLD';
      else state = o.payoutStatus;

      if (state === 'ON_HOLD') totals.onHold = totals.onHold.add(net);
      else if (state === 'RELEASED') totals.released = totals.released.add(net);
      else if (state === 'AWAITING_ACCOUNT') totals.awaitingAccount = totals.awaitingAccount.add(net);
      else if (state === 'AWAITING_CONFIRMATION') totals.awaitingConfirmation = totals.awaitingConfirmation.add(share);
      else if (state === 'MANUAL') totals.manual = totals.manual.add(net);
      totals.reversed = totals.reversed.add(reversed);

      return {
        orderId: o.id,
        tripId: o.joinRequest.trip.id,
        tripName: o.joinRequest.trip.name,
        travellerName: displayName(o.user),
        seats: o.joinRequest.partySize,
        amountPaid: o.amount.toString(),
        yourShare: share.toFixed(2),
        reversed: reversed.toFixed(2),
        net: net.toFixed(2),
        state,
        releaseOn: o.payoutHoldUntil?.toISOString() ?? null,
        paidAt: o.createdAt.toISOString(),
        error: o.payoutError,
      };
    });

    return res.status(200).json({
      ok: true,
      data: {
        totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v.toFixed(2)])),
        items,
      },
    });
  } catch (err) {
    logger.error('[Payouts] earnings failed:', err);
    return fail(res, 500, 'INTERNAL', 'Could not load your earnings.');
  }
});

export default router;
