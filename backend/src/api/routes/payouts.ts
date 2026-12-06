import { Router } from 'express';
import { z } from 'zod';
import { Decimal } from '@prisma/client/runtime/library';
import prisma from '../../services/db';
import { env } from '../../config/env';
import type { Prisma, TripPaymentOrder } from '@prisma/client';
import { isAdmin, requireUserId } from '../../lib/auth-context';
import { logger } from '../../lib/logger';
import { displayName } from '../../services/trip-payments';
import { upiIdSchema } from '../../lib/upi';

const router = Router();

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
  const id = requireUserId(req);
  if (!isAdmin(req) || id !== env.MANUAL_PAYOUT_OWNER_ID) return false;
  const user = await prisma.user.findUnique({ where: { id }, select: { role: true } });
  return user?.role === 'ADMIN';
}

function fail(res: import('express').Response, status: number, code: string, message: string) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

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
          return prisma.tripPaymentOrder.updateMany({
            where: { ...where, payoutSentAt: { not: null }, payoutReceivedAt: null, joinRequest: { trip: { creatorId: userId } } },
            data: { payoutReceivedAt: new Date() },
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
