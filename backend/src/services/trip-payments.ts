import { createAdminNotice } from './admin-notifications';
import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import type { Prisma } from '@prisma/client';
import prisma from './db';
import { formatTravellerDetails, parseStoredTravellerDetails } from '../lib/traveller-details';
import { env } from '../config/env';
import { portalAdminConfigured } from './admin-portal-session';
import { logger } from '../lib/logger';
import { blockedBetween } from './content-safety';
import { canAccessDemoChatRoom, canReceiveDemoEvent, emitDemoAwareChatRoomEvent, emitDemoAwareNotification } from './demo-visibility';
import { holdSeatsForRequest } from './trip-membership';
import { NO_REVERSAL, restorePayoutAfterFailedRefund, reverseForRefund, type Reversal } from './organizer-payouts';
import { sendPushToUsers } from '../lib/push';
import { Decimal } from '@prisma/client/runtime/library';
import type { Server as SocketIOServer } from 'socket.io';

// Booking money flow (docs: "payment-gated booking"):
//
//   PAYMENT_PENDING ──pay──► PAYMENT_COMPLETED ──organizer allocates──► CONFIRMED
//                    (seats held, token issued)        (member + group chat)
//
// Captured Razorpay payments grant chat access. Allocation completes trip membership.

// ── Razorpay client (lazy singleton) ──────────────────────────────────────

let _rzpClient: Razorpay | null = null;

/**
 * Returns the Razorpay client, throwing with code SERVICE_UNAVAILABLE when
 * credentials are not configured. Payment endpoints fail fast with a clear
 * error rather than silently accepting a request they cannot fulfil
 * (docs/CONVENTIONS.md §10 — no silent failures).
 */
export function razorpayClient(): Razorpay {
  const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = env;
  if (!isRazorpayConfigured()) {
    throw Object.assign(new Error('Razorpay credentials not configured'), {
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  if (_rzpClient) return _rzpClient;
  _rzpClient = new Razorpay({ key_id: RAZORPAY_KEY_ID!, key_secret: RAZORPAY_KEY_SECRET! });
  return _rzpClient;
}

export function isRazorpayConfigured(): boolean {
  return !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) &&
    (env.NODE_ENV !== 'production' || env.RAZORPAY_KEY_ID!.startsWith('rzp_live_'));
}

/** Booking simulation is available only to the automated test process. */
export function testPaymentsAllowed(): boolean {
  return env.NODE_ENV === 'test' && env.ALLOW_TEST_PAYMENTS !== false &&
    !(env.RAZORPAY_KEY_ID ?? '').startsWith('rzp_live_');
}

// ── Pricing, platform fee and tokens ───────────────────────────────────────

/** The platform's non-refundable handling share of every booking. */
export const PLATFORM_FEE_RATE = 0.05;

/**
 * Splits a booking total into the platform's 5% fee and the organizer's
 * 95% share. Rounded to the paisa, with the organizer share computed as
 * the remainder so the two always add back up to the total exactly.
 */
export function computeFeeSplit(total: Decimal | number | string): {
  platformFee: Decimal;
  organizerAmount: Decimal;
} {
  const amount = new Decimal(total);
  const platformFee = amount.mul(PLATFORM_FEE_RATE).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { platformFee, organizerAmount: amount.sub(platformFee) };
}

/** What a join request owes: per-person price (midway-adjusted or full) × party size. */
export function amountForRequest(jr: { adjustedPrice: Decimal | null; partySize: number }, tripBudget: Decimal): Decimal {
  const perPerson = jr.adjustedPrice ?? tripBudget;
  return new Decimal(perPerson).mul(Math.max(1, jr.partySize));
}

/**
 * Whether a trip can no longer be booked or paid for: once it has ended, or
 * once it has started — unless this is a midway join that boards later on
 * (a future joining date, or a later starting city).
 */
export function bookingWindowClosed(
  trip: { startDate: Date; endDate: Date },
  booking: { fromCity?: string | null; joiningDate?: Date | null },
  now = Date.now(),
): boolean {
  if (trip.endDate.getTime() <= now) return true;
  if (trip.startDate.getTime() > now) return false;
  if (booking.joiningDate) return booking.joiningDate.getTime() <= now;
  return !booking.fromCity;
}

/**
 * A booking verification token, e.g. "TST-8F92A1": 24 bits of CSPRNG
 * output. Uniqueness is enforced by the database (@unique) and a collision
 * is retried by the caller, so the short form stays readable aloud.
 */
export function generateVerificationToken(): string {
  return 'TST-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

function isTokenCollision(e: unknown): boolean {
  const err = e as { code?: string; meta?: { target?: unknown } } | undefined;
  return err?.code === 'P2002' && JSON.stringify(err.meta?.target ?? '').includes('verificationToken');
}

// ── Order creation ─────────────────────────────────────────────────────────

/** Creates a Razorpay order. Razorpay expects amounts in paise. */
async function createRazorpayOrder(amountRupees: Decimal | number) {
  const rzp = razorpayClient();
  const amountPaise = Math.round(Number(amountRupees) * 100);
  const order = await rzp.orders.create({
    amount: amountPaise,
    currency: 'INR',
    payment_capture: true,
  });
  return order;
}

// ── Current order ──────────────────────────────────────────────────────────
//
// A booking can have several payment rows over its life: a checkout opened
// at an old price, a cancelled booking that was booked again. Earlier rows
// stay as history (receipts, refunds, the organizer's payout); the booking
// points at the one that counts now (JoinRequest.currentPaymentOrderId).

/** The payment row that counts for this booking now, if any. */
export async function currentPaymentOrder(joinRequestId: string) {
  const jr = await prisma.joinRequest.findUnique({ where: { id: joinRequestId }, select: { paymentOrder: true } });
  return jr?.paymentOrder ?? null;
}

/**
 * Creates a payment row and makes it the booking's current one, replacing
 * `expectedCurrentId`. Returns null when another call changed the current
 * row first (a double-tapped Pay), so only one payment is ever started.
 *
 * Two plain statements rather than a transaction: the claim is a single
 * conditional update, and a row that loses the race is removed again. (An
 * interactive transaction here ran out of pool connections when many
 * travellers paid at once.)
 */
async function replaceCurrentOrder(
  expectedCurrentId: string | null,
  data: Prisma.TripPaymentOrderUncheckedCreateInput,
) {
  const order = await prisma.tripPaymentOrder.create({ data });
  const claimed = await prisma.joinRequest.updateMany({
    where: { id: data.joinRequestId, currentPaymentOrderId: expectedCurrentId },
    data: { currentPaymentOrderId: order.id },
  });
  if (claimed.count === 1) return order;
  await prisma.tripPaymentOrder.delete({ where: { id: order.id } }).catch(() => {});
  return null;
}

/** An idempotency key not used by any row yet (a reused one gets a suffix). */
async function freshIdempotencyKey(key: string): Promise<string> {
  const taken = await prisma.tripPaymentOrder.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
  return taken ? `${key}:${crypto.randomUUID()}` : key;
}

/**
 * Returns the booking's open Razorpay order, or starts a new one. An open
 * order is only reused while it is for the amount due now: if the organizer
 * changed the price (or the party changed) since checkout was opened, a new
 * order is made at the current amount. The old one stays on record, and a
 * payment that still lands on it is refunded (see captureAndHoldSeat). The
 * 5% / 95% split is fixed on the order at creation.
 */
export async function getOrCreatePaymentOrder(opts: {
  joinRequestId: string;
  userId: string;
  amount: Decimal;
  idempotencyKey: string;
  payoutUpiId?: string | null;
}) {
  const { joinRequestId, userId, amount, idempotencyKey, payoutUpiId } = opts;

  const current = await currentPaymentOrder(joinRequestId);
  if (current) {
    // A payment is landing or has landed: never open a second checkout.
    if (current.status === 'PENDING' || current.status === 'CAPTURED') return current;
    if (current.gateway === 'RAZORPAY' && current.status === 'CREATED' && new Decimal(current.amount).equals(amount) && (current.payoutUpiId || !payoutUpiId)) {
      return current;
    }
  }

  const rzpOrder = await createRazorpayOrder(amount);
  const created = await replaceCurrentOrder(current?.id ?? null, {
    joinRequestId,
    userId,
    amount,
    gateway: 'RAZORPAY',
    razorpayOrderId: rzpOrder.id,
    paymentMode: env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? 'LIVE' : 'TEST',
    payoutUpiId: payoutUpiId ?? null,
    status: 'CREATED',
    idempotencyKey: await freshIdempotencyKey(idempotencyKey),
    gatewayDebit: amount,
    walletDebit: null,
    ...computeFeeSplit(amount),
  });
  if (created) return created;
  // A concurrent call started the payment first; use theirs.
  const theirs = await currentPaymentOrder(joinRequestId);
  if (!theirs) throw new Error('Could not start the payment');
  return theirs;
}

// ── Signature verification ─────────────────────────────────────────────────

/**
 * Verifies a Razorpay payment signature (checkout callback).
 * HMAC-SHA256 over "{orderId}|{paymentId}" with RAZORPAY_KEY_SECRET.
 * https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/build-integration/#step-3-verify-payment-signature
 */
export function verifyRazorpaySignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  signature: string,
): boolean {
  const secret = env.RAZORPAY_KEY_SECRET;
  if (!secret || (env.NODE_ENV === 'production' && !isRazorpayConfigured())) return false;
  const body = razorpayOrderId + '|' + razorpayPaymentId;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

/** Verifies Razorpay webhook signature using RAZORPAY_WEBHOOK_SECRET. */
export function verifyWebhookSignature(rawBody: string, signature: string): boolean {
  const secret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || (env.NODE_ENV === 'production' && !isRazorpayConfigured())) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

// ── Completing a payment: hold seats + issue token ─────────────────────────

export type PaymentOutcome =
  | { ok: true; joinRequestId: string; verificationToken: string; amount: string; alreadyCompleted?: boolean }
  | {
      ok: false;
      reason:
        | 'TEST_PAYMENTS_DISABLED'
        | 'ORDER_NOT_FOUND'
        | 'INSUFFICIENT_BALANCE'
        | 'TRIP_FULL'
        | 'TRIP_NOT_FOUND'
        | 'BUSY'
        | 'ALREADY_REFUNDED'
        | 'NOT_PAYABLE';
      /** True when money had moved and was returned in full automatically. */
      refunded?: boolean;
    };

type CompleteResult = { ok: true; token: string } | { ok: false; reason: 'INVALID_STATUS' | 'TRIP_FULL' | 'BUSY' };

/**
 * The single place a payment becomes a booking: in one transaction the join
 * request moves PAYMENT_PENDING → PAYMENT_COMPLETED, its seats leave the
 * trip's availableSeats, and the order is marked CAPTURED with a fresh
 * verification token and its fee split. Retries a (rare) token collision.
 */
async function completePayment(
  orderId: string,
  joinRequestId: string,
  orderData: Prisma.TripPaymentOrderUpdateInput,
): Promise<CompleteResult> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = generateVerificationToken();
    try {
      const held = await holdSeatsForRequest(joinRequestId, {
        fromStatuses: ['PAYMENT_PENDING'],
        toStatus: 'PAYMENT_COMPLETED',
        extra: async (tx) => {
          const order = await tx.tripPaymentOrder.update({
            where: { id: orderId },
            data: { ...orderData, status: 'CAPTURED', capturedAt: new Date(), verificationToken: token },
            include: { joinRequest: { include: { trip: true } } },
          });
          await createAdminNotice(tx, { entityType: 'PAYMENT', entityId: order.id, kind: 'PAYMENT_CAPTURED',
            title: 'Trip booking payment received', content: 'Review the captured payment, settlement and organizer payout.', dedupeKey: `payment-captured:${order.id}` });
          if (order.gateway === 'RAZORPAY' || order.payoutUpiId) {
            const trip = order.joinRequest.trip;
            const room = await tx.chatRoom.upsert({
              where: { tripId: trip.id },
              update: {},
              create: { tripId: trip.id, name: trip.name, isGroup: true },
            });
            await tx.chatRoomMember.createMany({
              data: [{ chatRoomId: room.id, userId: trip.creatorId }],
              skipDuplicates: true,
            });
            const added = await tx.chatRoomMember.createMany({
              data: [{ chatRoomId: room.id, userId: order.userId }],
              skipDuplicates: true,
            });
            await tx.chatRoomMember.updateMany({
              where: { chatRoomId: room.id, userId: order.userId, guideOnly: true },
              data: { guideOnly: false },
            });
            if (added.count) {
              const member = await tx.user.findUnique({ where: { id: order.userId }, include: { profile: true } });
              await tx.message.upsert({
                where: { paidJoinRequestId: joinRequestId },
                update: {},
                create: {
                  paidJoinRequestId: joinRequestId, chatRoomId: room.id, senderId: trip.creatorId,
                  subjectUserId: order.userId, content: `${displayName(member)} joined the group.`,
                  isSystem: true, mediaType: 'NONE',
                },
              });
            }
            if (order.payoutUpiId) {
              await tx.notification.create({
                data: {
                  userId: order.userId,
                  type: 'TRIP',
                  category: 'PAYMENT_SUCCESS',
                  title: `Payment verified — ${trip.name}`,
                  content: `Booking token: ${token}\nAmount paid: ₹${order.amount.toFixed(2)}\nYou can enter the trip group chat now. Your organizer will assign your seat and rooms.`,
                  time: 'Just now',
                  unread: true,
                  tripId: trip.id,
                },
              });
              await tx.notification.create({
                data: {
                  userId: trip.creatorId,
                  type: 'TRIP',
                  category: 'PAYMENT_SUCCESS',
                  title: `Trip booked — ${trip.name}`,
                  content: `A traveller has booked and joined the group chat. Yatrenzo will send your ₹${order.organizerAmount?.toFixed(2)} share to your trip UPI ID. Confirm receipt in Payouts to continue with seat and room allocation.`,
                  time: 'Just now',
                  unread: true,
                  tripId: trip.id,
                  joinRequestId,
                  subjectUserId: order.userId,
                },
              });
            }
          }
        },
      });
      return held.ok ? { ok: true, token } : held;
    } catch (e) {
      if (isTokenCollision(e)) continue;
      throw e;
    }
  }
  throw new Error('Could not issue a unique verification token');
}

/**
 * Another call (a double-tapped Pay) is completing this booking's payment.
 * Waits briefly for it and reports its outcome, so both taps see the same
 * success instead of one of them being told to retry.
 */
async function outcomeOfConcurrentPayment(joinRequestId: string): Promise<PaymentOutcome> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const current = await currentPaymentOrder(joinRequestId);
    const settled = current ? await completedByAnotherCall(current.id) : null;
    if (settled) return settled;
    if (current && current.status !== 'PENDING') break;
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ok: false, reason: 'BUSY' };
}

/** Statuses an order may be (re)started from. Never CAPTURED or refunded. */
const RESTARTABLE_ORDER_STATUSES = ['CREATED', 'PENDING', 'FAILED'] as const;

/**
 * If a concurrent call (the verify endpoint and the webhook both deliver a
 * Razorpay payment; a double-tapped Pay button) already completed this
 * order, returns that outcome — so the loser of the race reports success
 * instead of treating the request's new status as "unbookable" and
 * refunding a valid booking.
 */
async function completedByAnotherCall(orderId: string): Promise<PaymentOutcome | null> {
  const fresh = await prisma.tripPaymentOrder.findUnique({ where: { id: orderId } });
  if (fresh?.status === 'CAPTURED' && fresh.verificationToken) {
    return {
      ok: true,
      joinRequestId: fresh.joinRequestId,
      verificationToken: fresh.verificationToken,
      amount: fresh.amount.toString(),
      alreadyCompleted: true,
    };
  }
  if (fresh?.status === 'REFUNDED' || fresh?.status === 'PARTIALLY_REFUNDED') {
    return { ok: false, reason: 'ALREADY_REFUNDED' };
  }
  return null;
}

/**
 * Money has been taken but cannot become a booking (trip filled while the
 * traveller was paying, or the request was withdrawn mid-checkout). The
 * order is recorded as captured — it was — and refunded in full to where
 * it came from, and the request is closed as REFUNDED.
 */
async function refundUnbookablePayment(
  orderId: string,
  joinRequestId: string,
  why: string,
  io?: SocketIOServer | null,
  // False when the booking itself is still open (the payment landed on an
  // outdated checkout): the money goes back, the booking stays payable.
  closeRequest = true,
): Promise<boolean> {
  await prisma.tripPaymentOrder.update({ where: { id: orderId }, data: { status: 'CAPTURED' } });
  const order = await prisma.tripPaymentOrder.findUnique({ where: { id: orderId } });
  if (!order) return false;
  const refund = await refundOrder(orderId, order.amount, why);
  if (!refund.ok) {
    logger.error('[TripPayments] Automatic refund failed — needs manual refund', { orderId, why, refund });
    return false;
  }
  if (closeRequest) {
    await prisma.joinRequest.updateMany({
      where: { id: joinRequestId, status: { in: ['PAYMENT_PENDING', 'PENDING'] } },
      data: { status: 'REFUNDED' },
    });
  }
  await notifyTraveller(order.userId, {
    title: 'Payment refunded',
    content: `We could not complete your booking (${why}). ₹${Number(order.amount).toFixed(2)} has been refunded to your original payment method.`,
    io,
  });
  return true;
}

/**
 * Razorpay path — called after the checkout signature (or the webhook's)
 * has been verified. Idempotent: the verify endpoint and the webhook may
 * both deliver the same payment.
 */
export async function captureAndHoldSeat(opts: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  signatureVerified: true;
  io?: SocketIOServer | null | undefined;
}): Promise<PaymentOutcome> {
  const { razorpayOrderId, razorpayPaymentId } = opts;

  const order = await prisma.tripPaymentOrder.findUnique({
    where: { razorpayOrderId },
    include: { joinRequest: { include: { trip: true } }, currentOf: { select: { id: true } } },
  });

  if (!order) return { ok: false, reason: 'ORDER_NOT_FOUND' };
  if (order.status === 'CAPTURED' && order.verificationToken) {
    return {
      ok: true,
      joinRequestId: order.joinRequestId,
      verificationToken: order.verificationToken,
      amount: order.amount.toString(),
      alreadyCompleted: true,
    };
  }
  if (order.status === 'REFUNDED' || order.status === 'PARTIALLY_REFUNDED') {
    return { ok: false, reason: 'ALREADY_REFUNDED' };
  }

  const marked = await prisma.tripPaymentOrder.updateMany({
    where: { id: order.id, status: { in: [...RESTARTABLE_ORDER_STATUSES] } },
    data: { status: 'PENDING', razorpayPaymentId },
  });
  if (marked.count === 0) {
    return (await completedByAnotherCall(order.id)) ?? { ok: false, reason: 'BUSY' };
  }

  // Paid on a checkout the booking has since moved on from (the price or
  // party changed, or the booking was cancelled and made again): the money
  // goes back in full, and the booking stays as it is.
  if (!order.currentOf) {
    const refunded = await refundUnbookablePayment(
      order.id,
      order.joinRequestId,
      'the booking changed before this payment arrived',
      opts.io,
      false,
    );
    return { ok: false, reason: 'NOT_PAYABLE', refunded };
  }

  const done = await completePayment(order.id, order.joinRequestId, {
    razorpayPaymentId,
    gateway: 'RAZORPAY',
    payoutUpiId: order.payoutUpiId ?? order.joinRequest.trip.payoutUpiId,
    paymentMode: order.paymentMode ?? (env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? 'LIVE' : 'TEST'),
  });

  if (!done.ok) {
    if (done.reason === 'BUSY') return { ok: false, reason: 'BUSY' };
    const settled = await completedByAnotherCall(order.id);
    if (settled) return settled;
    const why = done.reason === 'TRIP_FULL' ? 'the trip filled up while you were paying' : 'the booking was no longer open';
    const refunded = await refundUnbookablePayment(order.id, order.joinRequestId, why, opts.io);
    return { ok: false, reason: done.reason === 'TRIP_FULL' ? 'TRIP_FULL' : 'NOT_PAYABLE', refunded };
  }

  await dispatchPaymentCompletedNotifications(order.id, opts.io);
  return { ok: true, joinRequestId: order.joinRequestId, verificationToken: done.token, amount: order.amount.toString() };
}

/**
 * Starts (or resumes) the booking's payment by this method. A row for the
 * same method that is still restartable is reused — a wallet payment that
 * was cut off after the deduction resumes on the same row, so it is never
 * deducted twice. A row for another method (an open card checkout) is left
 * on record and a new current row is made, so a card payment that still
 * lands on the old one can be found and refunded. Returns null when another
 * payment won the race or has already completed.
 */
async function startOrderByMethod(
  current: { id: string; status: string; gateway: string } | null,
  data: Omit<Prisma.TripPaymentOrderUncheckedCreateInput, 'id'>,
) {
  if (current) {
    if (current.gateway === data.gateway) {
      const update: Partial<typeof data> = { ...data };
      delete update.joinRequestId;
      delete update.idempotencyKey;
      const moved = await prisma.tripPaymentOrder.updateMany({
        where: { id: current.id, status: { in: [...RESTARTABLE_ORDER_STATUSES] } },
        data: update,
      });
      return moved.count === 0 ? null : prisma.tripPaymentOrder.findUnique({ where: { id: current.id } });
    }
    // Another method's payment is landing or done.
    if (!(RESTARTABLE_ORDER_STATUSES as readonly string[]).includes(current.status) || current.status === 'PENDING') return null;
  }
  return replaceCurrentOrder(current?.id ?? null, { ...data, idempotencyKey: `${data.gateway.toLowerCase()}-${crypto.randomUUID()}` });
}

// ── Wallet payment ─────────────────────────────────────────────────────────

/**
 * Pays the booking from the traveller's wallet. The deduction is a single
 * conditional UPDATE (WHERE balance >= amount) so concurrent calls cannot
 * both succeed, and an idempotency key on WalletTransaction prevents a
 * double deduction on retry.
 */
export async function payFromWallet(
  joinRequestId: string,
  userId: string,
  io?: SocketIOServer | null | undefined,
): Promise<PaymentOutcome> {
  const jr = await prisma.joinRequest.findUnique({
    where: { id: joinRequestId },
    include: { trip: true, paymentOrder: true },
  });
  if (!jr || jr.userId !== userId) return { ok: false, reason: 'ORDER_NOT_FOUND' };

  const existing = jr.paymentOrder;
  if (existing?.status === 'CAPTURED' && existing.verificationToken) {
    return { ok: true, joinRequestId, verificationToken: existing.verificationToken, amount: existing.amount.toString(), alreadyCompleted: true };
  }
  if (jr.status !== 'PAYMENT_PENDING') return { ok: false, reason: 'NOT_PAYABLE' };

  if (env.NODE_ENV === 'production' && (!jr.trip.payoutUpiId || !portalAdminConfigured())) return { ok: false, reason: 'NOT_PAYABLE' };
  const amount = amountForRequest(jr, jr.trip.budget);
  const split = computeFeeSplit(amount);
  const orderData = {
    userId,
    amount,
    gateway: 'WALLET',
    payoutUpiId: jr.trip.payoutUpiId,
    status: 'PENDING' as const,
    walletDebit: amount,
    gatewayDebit: null,
    razorpayOrderId: null,
    ...split,
  };
  const order = await startOrderByMethod(existing, { joinRequestId, idempotencyKey: '', ...orderData });
  if (!order) return outcomeOfConcurrentPayment(joinRequestId);

  const wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (!wallet || new Decimal(wallet.balance).lt(amount)) {
    return { ok: false, reason: 'INSUFFICIENT_BALANCE' };
  }

  const idempotencyKey = 'wallet-pay-' + order.id + '-' + userId;
  const existingTx = await prisma.walletTransaction.findUnique({ where: { idempotencyKey } });
  if (!existingTx) {
    const deducted = await prisma.$executeRaw`
      UPDATE "Wallet"
         SET balance = balance - ${amount}
       WHERE "userId" = ${userId}
         AND balance >= ${amount}
    `;
    if (deducted === 0) return { ok: false, reason: 'INSUFFICIENT_BALANCE' };
    await prisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        amount,
        type: 'PAYMENT',
        remark: 'Trip booking for ' + jr.trip.name,
        idempotencyKey,
      },
    });
  }

  const done = await completePayment(order.id, joinRequestId, { gateway: 'WALLET' });
  if (!done.ok) {
    if (done.reason === 'BUSY') return { ok: false, reason: 'BUSY' };
    const settled = await completedByAnotherCall(order.id);
    if (settled) return settled;
    const why = done.reason === 'TRIP_FULL' ? 'the trip is full' : 'the booking was no longer open';
    const refunded = await refundUnbookablePayment(order.id, joinRequestId, why, io);
    return { ok: false, reason: done.reason === 'TRIP_FULL' ? 'TRIP_FULL' : 'NOT_PAYABLE', refunded };
  }

  await dispatchPaymentCompletedNotifications(order.id, io);
  return { ok: true, joinRequestId, verificationToken: done.token, amount: amount.toString() };
}

// ── TEST-ONLY payment bypass ───────────────────────────────────────────────

/** Automated test harness only; DIRECT records never represent money received. */
export async function payDirect(
  joinRequestId: string,
  userId: string,
  io?: SocketIOServer | null | undefined,
): Promise<PaymentOutcome> {
  if (!testPaymentsAllowed()) return { ok: false, reason: 'TEST_PAYMENTS_DISABLED' };
  const jr = await prisma.joinRequest.findUnique({
    where: { id: joinRequestId },
    include: { trip: true, paymentOrder: true },
  });
  if (!jr || jr.userId !== userId) return { ok: false, reason: 'ORDER_NOT_FOUND' };

  const existing = jr.paymentOrder;
  if (existing?.status === 'CAPTURED' && existing.verificationToken) {
    return { ok: true, joinRequestId, verificationToken: existing.verificationToken, amount: existing.amount.toString(), alreadyCompleted: true };
  }
  if (jr.status !== 'PAYMENT_PENDING') return { ok: false, reason: 'NOT_PAYABLE' };

  const amount = amountForRequest(jr, jr.trip.budget);
  const orderData = {
    userId,
    amount,
    gateway: 'DIRECT',
    status: 'PENDING' as const,
    walletDebit: null,
    gatewayDebit: null,
    razorpayOrderId: null,
    ...computeFeeSplit(amount),
  };
  const order = await startOrderByMethod(existing, { joinRequestId, idempotencyKey: '', ...orderData });
  if (!order) return outcomeOfConcurrentPayment(joinRequestId);

  const done = await completePayment(order.id, joinRequestId, { gateway: 'DIRECT' });
  if (!done.ok) {
    const settled = await completedByAnotherCall(order.id);
    if (settled) return settled;
    // Nothing was taken, so there is nothing to refund.
    await prisma.tripPaymentOrder.updateMany({ where: { id: order.id, status: 'PENDING' }, data: { status: 'CREATED' } });
    if (done.reason === 'BUSY') return { ok: false, reason: 'BUSY' };
    return { ok: false, reason: done.reason === 'TRIP_FULL' ? 'TRIP_FULL' : 'NOT_PAYABLE' };
  }

  await dispatchPaymentCompletedNotifications(order.id, io);
  return { ok: true, joinRequestId, verificationToken: done.token, amount: amount.toString() };
}

// ── Refunds ─────────────────────────────────────────────────────────────────

export type RefundResult =
  | { ok: true; refundedAmount: Decimal; alreadyRefunded: boolean }
  | { ok: false; reason: 'NOT_REFUNDABLE' | 'GATEWAY_ERROR'; message?: string };

/**
 * Refunds `amount` of a captured order back to where it came from:
 *   RAZORPAY → Razorpay refund API, to the card/UPI/account used.
 *   WALLET   → credited back to the in-app wallet.
 *   DIRECT   → test bypass; no money was taken, so none is sent.
 *
 * Double-refund safe: the order is moved off CAPTURED by a conditional
 * update BEFORE any money moves, so a second concurrent call matches no
 * row and reports alreadyRefunded. If the gateway call then fails, the
 * order is put back to CAPTURED and the failure returned, so the caller
 * can retry and nothing is half-done.
 */
export async function refundOrder(orderId: string, requested: Decimal, reason: string): Promise<RefundResult> {
  const order = await prisma.tripPaymentOrder.findUnique({ where: { id: orderId } });
  if (!order) return { ok: false, reason: 'NOT_REFUNDABLE' };
  if (order.status === 'REFUNDED' || order.status === 'PARTIALLY_REFUNDED') {
    return { ok: true, refundedAmount: new Decimal(order.refundedAmount ?? 0), alreadyRefunded: true };
  }
  if (order.status !== 'CAPTURED') return { ok: false, reason: 'NOT_REFUNDABLE' };

  const amount = Decimal.min(new Decimal(requested), order.amount).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  if (amount.lte(0)) return { ok: true, refundedAmount: new Decimal(0), alreadyRefunded: false };

  const status = amount.gte(order.amount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
  const claimed = await prisma.tripPaymentOrder.updateMany({
    where: { id: orderId, status: 'CAPTURED', OR: [{ payoutClaimedBy: null }, { payoutSentAt: { not: null } }] },
    data: { status, refundedAmount: amount, refundedAt: new Date(), ...(order.gateway === 'RAZORPAY' ? { refundStatus: 'PROCESSING' as const } : {}) },
  });
  if (claimed.count === 0) {
    const now = await prisma.tripPaymentOrder.findUnique({ where: { id: orderId } });
    if (now?.payoutClaimedBy && !now.payoutSentAt) {
      return { ok: false, reason: 'GATEWAY_ERROR', message: 'A payout is being reconciled. Please retry cancellation after it is resolved.' };
    }
    return { ok: true, refundedAmount: new Decimal(now?.refundedAmount ?? 0), alreadyRefunded: true };
  }

  // What was taken back from the organizer's share, so it can be given back
  // if the refund itself then fails.
  let reversal: Reversal = NO_REVERSAL;
  let refundId: string | null = null;
  try {
    if (order.gateway === 'RAZORPAY') {
      if (!order.razorpayPaymentId) throw new Error('Order has no Razorpay payment id');
      // Take the refund back out of the organizer's held share first: that
      // is what puts the money back in the balance Razorpay refunds from.
      reversal = await reverseForRefund(orderId, amount);
      const refund = await razorpayClient().payments.refund(order.razorpayPaymentId, {
        amount: Math.round(Number(amount) * 100),
        speed: 'normal',
        notes: { reason: reason.slice(0, 250), joinRequestId: order.joinRequestId },
      });
      refundId = refund.id;
    } else if (order.gateway === 'WALLET') {
      reversal = await reverseForRefund(orderId, amount);
      const wallet = await prisma.wallet.upsert({
        where: { userId: order.userId },
        create: { userId: order.userId, balance: 0 },
        update: {},
      });
      const idempotencyKey = 'refund-' + order.id;
      const already = await prisma.walletTransaction.findUnique({ where: { idempotencyKey } });
      if (!already) {
        await prisma.$transaction([
          prisma.$executeRaw`UPDATE "Wallet" SET balance = balance + ${amount} WHERE id = ${wallet.id}`,
          prisma.walletTransaction.create({
            data: { walletId: wallet.id, amount, type: 'REFUND', remark: 'Refund: ' + reason, idempotencyKey },
          }),
        ]);
      }
    } else {
      logger.log(`[TripPayments] Test-bypass order ${orderId}: refund of ${amount} recorded, no money moved`);
    }
  } catch (err) {
    await prisma.tripPaymentOrder.updateMany({
      where: { id: orderId, status },
      data: { status: 'CAPTURED', refundedAmount: null, refundedAt: null, refundStatus: null },
    });
    // The booking stands, so the organizer is owed their share again.
    await restorePayoutAfterFailedRefund(orderId, reversal).catch((restoreErr) =>
      logger.error('[TripPayments] Could not give the organizer their share back after a failed refund', { orderId, restoreErr }),
    );
    const e = err as { error?: { description?: string }; message?: string } | undefined;
    const message = e?.error?.description ?? e?.message ?? String(err);
    logger.error('[TripPayments] Refund failed; order restored to CAPTURED', { orderId, err: message });
    await createAdminNotice(prisma, { entityType: 'PAYMENT', entityId: orderId, kind: 'REFUND_FAILED', title: 'Booking refund needs attention', content: 'A refund attempt failed. Review the payment and refund status before taking any action.', dedupeKey: `refund-failed:${orderId}` }).catch(() => logger.warn('[TripPayments] Could not save admin refund alert.'));
    return { ok: false, reason: 'GATEWAY_ERROR', message };
  }

  // Money has moved: a failure to record the refund id must not undo that.
  if (refundId) {
    await prisma.tripPaymentOrder
      .update({ where: { id: orderId }, data: { razorpayRefundId: refundId } })
      .catch((err) => logger.error('[TripPayments] Refund sent but its id was not saved', { orderId, refundId, err }));
  }

  logger.log(`[TripPayments] Refunded ${amount} (${order.gateway}) on order ${orderId}: ${reason}`);
  await createAdminNotice(prisma, { entityType: 'PAYMENT', entityId: orderId, kind: 'REFUND_RECORDED', title: 'Booking refund recorded', content: 'A refund was recorded. Review its gateway status and any organizer payout adjustment.', dedupeKey: `refund-recorded:${orderId}:${amount.toFixed(2)}` }).catch(() => logger.warn('[TripPayments] Could not save admin refund alert.'));
  return { ok: true, refundedAmount: amount, alreadyRefunded: false };
}

// ── Notifications ──────────────────────────────────────────────────────────

export function displayName(u: { email: string | null; profile: { firstName: string; lastName: string | null } | null } | null): string {
  return u?.profile
    ? `${u.profile.firstName} ${u.profile.lastName ?? ''}`.trim()
    : (u?.email?.split('@')[0] ?? 'Traveller');
}

async function notifyTraveller(
  userId: string,
  opts: {
    title: string;
    content: string;
    tripId?: string | undefined;
    io?: SocketIOServer | null | undefined;
    data?: Record<string, string> | undefined;
    category?: 'PAYMENT_SUCCESS' | 'JOIN_ACCEPTED' | undefined;
  },
) {
  try {
    const created = await prisma.notification.create({
      data: {
        userId,
        type: 'TRIP',
        category: opts.category ?? 'PAYMENT_SUCCESS',
        title: opts.title,
        content: opts.content,
        time: 'Just now',
        unread: true,
        tripId: opts.tripId ?? null,
      },
    });
    await emitDemoAwareNotification(opts.io, userId, {
      id: created.id,
      userId,
      type: 'TRIP',
      category: created.category,
      title: opts.title,
      content: opts.content,
      unread: true,
      tripId: opts.tripId,
    });
    await sendPushToUsers([userId], 'TRIP', {
      title: opts.title,
      body: opts.content.split('\n')[0] ?? opts.content,
      data: opts.data ?? (opts.tripId ? { screen: 'trip-pass', tripId: opts.tripId } : {}),
    });
  } catch (err) {
    logger.warn('[TripPayments] Notification failed (non-fatal):', err);
  }
}

/**
 * After payment: the traveller gets a receipt carrying their verification
 * token; the organizer is told a seat is paid for and must be allocated,
 * with the same token to check against. Chat access was granted at capture.
 */
async function dispatchPaymentCompletedNotifications(orderId: string, io?: SocketIOServer | null) {
  try {
    const order = await prisma.tripPaymentOrder.findUnique({
      where: { id: orderId },
      include: {
        user: { include: { profile: true } },
        joinRequest: { include: { trip: { select: { id: true, name: true, creatorId: true, chatRoom: { select: { id: true } } } } } },
      },
    });
    if (!order || !order.verificationToken) return;
    const trip = order.joinRequest.trip;
    if (io && trip.chatRoom) {
      try {
        const announcement = await prisma.message.findUnique({ where: { paidJoinRequestId: order.joinRequestId } });
        if (announcement) {
          const roomId = announcement.chatRoomId;
          const members = await prisma.chatRoomMember.findMany({ where: { chatRoomId: roomId }, select: { userId: true } });
          await Promise.all(members.map(async ({ userId }) => {
            if (userId !== order.userId && await blockedBetween(userId, order.userId)) return;
            if (!(await canReceiveDemoEvent(userId, { chatRoomId: roomId, joinRequestId: order.joinRequestId }))) return;
            const timestamp = announcement.createdAt.toISOString();
            io.to(userId).emit('messageReceived', { roomId, tripId: trip.id, message: {
              id: announcement.id, senderId: announcement.senderId, senderName: 'System', senderRole: 'SYSTEM',
              content: announcement.content, timestamp, createdAt: timestamp, mediaType: 'NONE', isSystem: true,
            } });
          }));
        }
      } catch (error) {
        logger.warn('[TripPayments] Live join announcement failed; chat history contains the message.', error);
      }
    }
    const amountLabel = `₹${Number(order.amount).toFixed(2)}`;
    const seats = order.joinRequest.partySize;
    const seatLabel = seats > 1 ? `${seats} seats` : '1 seat';

    if (!order.payoutUpiId) await notifyTraveller(order.userId, {
      title: `Payment verified — ${trip.name}`,
      content:
        `Booking token: ${order.verificationToken}\nAmount paid: ${amountLabel} (${seatLabel})\n` +
        ((order.gateway === 'RAZORPAY' || order.payoutUpiId)
          ? 'You can enter the trip group chat now. Your organizer will assign your seat and rooms.'
          : 'The organizer will verify your token and assign your seat and hotel rooms shortly.'),
      tripId: trip.id,
      io,
    });

    if (trip.chatRoom && (order.gateway === 'RAZORPAY' || order.payoutUpiId) &&
        await canAccessDemoChatRoom(trip.chatRoom.id, order.userId)) {
      io?.to(order.userId).emit('addedToChat', { tripId: trip.id, chatRoomId: trip.chatRoom.id, tripName: trip.name });
    }
    if (trip.creatorId === order.userId) return;
    if (order.payoutUpiId) {
      const receipt = await prisma.notification.findFirst({
        where: {
          userId: order.userId,
          tripId: trip.id,
          category: 'PAYMENT_SUCCESS',
          content: { startsWith: `Booking token: ${order.verificationToken}\n` },
        },
      });
      if (receipt) {
        await emitDemoAwareNotification(io, order.userId, receipt);
        await sendPushToUsers([order.userId], 'TRIP', {
          title: receipt.title,
          body: 'Your payment is verified. You can enter the trip group chat.',
          data: { screen: 'trip-pass', tripId: trip.id },
        });
      }
      const alert = await prisma.notification.findFirst({
        where: { userId: trip.creatorId, joinRequestId: order.joinRequestId, category: 'PAYMENT_SUCCESS' },
        orderBy: { createdAt: 'desc' },
      });
      if (alert) {
        await emitDemoAwareNotification(io, trip.creatorId, alert);
        await sendPushToUsers([trip.creatorId], 'TRIP', {
          title: alert.title,
          body: 'A traveller booked your trip. Yatrenzo will send your share by UPI.',
          data: { screen: 'payouts' },
        });
      }
      return;
    }
    const title = `Payment received — ${trip.name}`;
    const organizerShare = order.organizerAmount ? `₹${Number(order.organizerAmount).toFixed(2)}` : amountLabel;
    // Paying is the traveller's request to join, so the details they filled
    // in before paying reach the organizer with it (also under Chats &
    // Approvals → Approvals → View info).
    const details = parseStoredTravellerDetails(order.joinRequest.travellerDetails);
    const content =
      `${displayName(order.user)} paid ${amountLabel} (${seatLabel}). Token: ${order.verificationToken}\n` +
      `Your share after the platform fee: ${organizerShare}.\n` +
      'Verify the token and assign their seat and rooms to confirm the booking, or decline it for a full refund.' +
      (details ? `\n\n${formatTravellerDetails(details)}` : '');
    const created = await prisma.notification.create({
      data: {
        userId: trip.creatorId,
        type: 'TRIP',
        category: 'PAYMENT_SUCCESS',
        title,
        content,
        time: 'Just now',
        unread: true,
        tripId: trip.id,
        joinRequestId: order.joinRequestId,
        subjectUserId: order.userId,
      },
    });
    await emitDemoAwareNotification(io, trip.creatorId, {
      id: created.id,
      userId: trip.creatorId,
      type: 'TRIP',
      category: 'PAYMENT_SUCCESS',
      title,
      content,
      unread: true,
      tripId: trip.id,
      joinRequestId: order.joinRequestId,
    });
    await sendPushToUsers([trip.creatorId], 'TRIP', {
      title,
      body: `${displayName(order.user)} paid — token ${order.verificationToken}. Allocate their seat & rooms.`,
      data: { screen: 'group-organizer', tripId: trip.id, tab: 'chat', subTab: 'approvals' },
    });
  } catch (err) {
    logger.warn('[TripPayments] Payment notifications failed (non-fatal):', err);
  }
}

/**
 * The "[Traveler] has joined the trip!" line in a trip's group chat, posted
 * once the organizer has allocated them. Same system flag and live event as
 * every other join announcement, so all clients render it identically.
 */
export async function announceMemberJoined(opts: {
  chatRoomId: string;
  userId: string;
  tripId: string;
  io?: SocketIOServer | null | undefined;
}): Promise<void> {
  const { chatRoomId, userId, tripId, io } = opts;

  const [member, trip] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, include: { profile: true } }),
    prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } }),
  ]);
  const content = `${displayName(member)} has joined the trip!`;

  const saved = await prisma.message.create({
    data: {
      chatRoomId,
      // Attributed to the organizer, matching interactions.ts; isSystem is
      // what every client actually renders on.
      senderId: trip?.creatorId ?? userId,
      subjectUserId: userId,
      content,
      mediaType: 'NONE',
      isSystem: true,
    },
  });

  await emitDemoAwareChatRoomEvent(io, chatRoomId, 'messageReceived', {
    roomId: chatRoomId,
    message: {
      id: saved.id,
      senderName: 'System',
      senderRole: 'SYSTEM',
      content,
      timestamp: saved.createdAt.toISOString(),
      createdAt: saved.createdAt.toISOString(),
      mediaType: 'NONE',
      isSystem: true,
    },
  }, userId);
}

export { notifyTraveller };
