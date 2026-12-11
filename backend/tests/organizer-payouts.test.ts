import crypto from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Razorpay is mocked: no network. Every Route call (linked account,
// transfer, reversal) and refund is recorded so the test can check where
// real money would go.
const mockOrderCreate = jest.fn();
const mockRefund = jest.fn();
const mockTransfer = jest.fn();
const mockReverse = jest.fn();
const mockAccountCreate = jest.fn();
const mockProductFetch = jest.fn();
jest.mock('razorpay', () =>
  jest.fn().mockImplementation(() => ({
    orders: { create: mockOrderCreate },
    payments: { refund: mockRefund, transfer: mockTransfer },
    transfers: { reverse: mockReverse },
    accounts: { create: mockAccountCreate },
    products: { fetch: mockProductFetch },
  })),
);

import app from '../src/app';
import prisma from '../src/services/db';
import { env } from '../src/config/env';
import { issuePortalAdminToken } from '../src/services/admin-portal-session';
import { createPayoutAccount, transferForOrder } from '../src/services/organizer-payouts';
import { uniqueTestPhone } from './test-phone';
import { TEST_ORGANIZER_AGREEMENT } from './organizer-agreement-fixture';
import { travellers } from './traveller-details-fixture';

/**
 * Organizer payouts (Razorpay Route): the organizer's share of a confirmed
 * booking goes to their linked bank, held until the trip starts; refunds
 * are taken back from that share first; the testing bypass switches off
 * with live keys; refund failures reach the traveller.
 */

const runId = Date.now();
let seq = 0;
const emails: string[] = [];
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const keySecret = 'test_route_secret';
const webhookSecret = 'test_route_webhook_secret';

async function registerUser(label: string): Promise<{ token: string; userId: string }> {
  seq += 1;
  const email = `payouts-${runId}-${seq}@travelstar.test`;
  emails.push(email);
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ termsAccepted: true, name: label, email, phoneNumber: uniqueTestPhone(), password: 'correcthorsebattery' });
  expect(res.status).toBe(201);
  return { token: res.body.data.token, userId: res.body.data.user.id };
}

async function makeTrip(creatorId: string, daysAway: number) {
  const trip = await prisma.trip.create({
    data: {
      creatorId,
      name: `Payout Trip ${runId} ${seq}`,
      description: 'test',
      cities: ['Rishikesh', 'Auli'],
      startDate: new Date(Date.now() + daysAway * 864e5),
      endDate: new Date(Date.now() + (daysAway + 3) * 864e5),
      durationDays: 3,
      budget: 2000,
      totalSeats: 5,
      availableSeats: 5,
      meetingPoint: 'Rishikesh Bus Stand',
      privacy: 'PUBLIC',
    },
  });
  return trip;
}

const bank = {
  legalName: 'Ravi Kumar',
  pan: 'ABCPK1234F',
  email: 'ravi.payouts@travelstar.test',
  phone: '9876543210',
  beneficiaryName: 'Ravi Kumar',
  accountNumber: '123456789012',
  ifsc: 'HDFC0001234',
};

/** Books, pays through Razorpay (mocked) and is confirmed by the organizer. */
async function confirmedCardBooking(tripId: string, organizerToken: string, label: string) {
  const t = await registerUser(label);
  const booked = await request(app)
    .post('/api/v1/interactions/join-request')
    .set(auth(t.token))
    .send({ tripId, acceptedTerms: true, travellerDetails: travellers(1) });
  const joinRequestId = booked.body.data.id as string;
  const orderId = `order_${runId}_${seq}`;
  mockOrderCreate.mockResolvedValueOnce({ id: orderId });
  const init = await request(app)
    .post('/api/v1/trip-payments/initiate')
    .set(auth(t.token))
    .send({ joinRequestId, idempotencyKey: `idem-${runId}-${seq}` });
  expect(init.status).toBe(200);
  const paymentId = `pay_${runId}_${seq}`;
  const signature = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  const verified = await request(app)
    .post('/api/v1/trip-payments/verify')
    .set(auth(t.token))
    .send({ razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: signature });
  expect(verified.status).toBe(200);
  const allocated = await request(app)
    .post(`/api/v1/trips/${tripId}/approve-and-allocate`)
    .set(auth(organizerToken))
    .send({
      joinRequestId,
      verificationToken: verified.body.data.verificationToken,
      allocations: [{ dayNumber: 1, checkpointName: 'Rishikesh', hotelName: 'Ganga View', roomNumber: '12', vehicleNumber: 'UK-07-TA-1234', seatNumber: '5' }],
    });
  expect(allocated.status).toBe(200);
  const order = await prisma.tripPaymentOrder.findFirstOrThrow({ where: { joinRequestId } });
  await transferForOrder(order.id);
  return { traveller: t, joinRequestId, paymentId };
}

beforeAll(() => {
  const e = env as Record<string, unknown>;
  e.RAZORPAY_KEY_ID = 'rzp_test_key';
  e.RAZORPAY_KEY_SECRET = keySecret;
  e.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
});

afterAll(async () => {
  const e = env as Record<string, unknown>;
  delete e.RAZORPAY_KEY_ID;
  delete e.RAZORPAY_KEY_SECRET;
  delete e.RAZORPAY_WEBHOOK_SECRET;
  delete e.MANUAL_PAYOUT_OWNER_ID;
  const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.adminLog.deleteMany({ where: { adminId: { in: ids } } });
  await prisma.tripPaymentOrder.deleteMany({ where: { userId: { in: ids } } });
  await prisma.trip.deleteMany({ where: { creatorId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('testing bypass', () => {
  it('is refused once live Razorpay keys are set', async () => {
    const organizer = await registerUser('Bypass Organizer');
    const trip = await makeTrip(organizer.userId, 20);
    const t = await registerUser('Bypass Traveller');
    const booked = await request(app)
      .post('/api/v1/interactions/join-request')
      .set(auth(t.token))
      .send({ tripId: trip.id, acceptedTerms: true, travellerDetails: travellers(1) });

    (env as Record<string, unknown>).RAZORPAY_KEY_ID = 'rzp_live_key';
    try {
      const order = await request(app).get(`/api/v1/trip-payments/order/${booked.body.data.id}`).set(auth(t.token));
      expect(order.body.data.testPaymentsAllowed).toBe(false);
      const skipped = await request(app).post('/api/v1/trip-payments/pay').set(auth(t.token)).send({ joinRequestId: booked.body.data.id });
      expect(skipped.status).toBe(403);
      expect(skipped.body.error.code).toBe('TEST_PAYMENTS_DISABLED');
    } finally {
      (env as Record<string, unknown>).RAZORPAY_KEY_ID = 'rzp_test_key';
    }
  });
});

describe('organizer payouts', () => {
  it('sends the share to the linked bank on confirmation, held until the trip starts, and takes refunds back from it', async () => {
    const organizer = await registerUser('Route Organizer');
    const trip = await makeTrip(organizer.userId, 30);

    mockAccountCreate.mockResolvedValueOnce({
      id: `acc_${runId}`,
      product_config: {
        id: `acc_prd_${runId}`,
        activation_status: 'activated',
        active_configuration: { settlement_accounts: [{ verification_status: 'pending' }] },
      },
    });
    const linked = await createPayoutAccount(organizer.userId, { ...bank, phone: '+919876543210' });
    expect(linked).toMatchObject({ ok: true, account: { bankAccountLast4: '9012', panMasked: 'ABXXXXX34F' } });
    const createBody = mockAccountCreate.mock.calls[0]![0];
    expect(createBody).toMatchObject({ type: 'route', business_type: 'individual', legal_info: { pan: 'ABCPK1234F' } });
    expect(createBody.settlement_accounts[0].bank_account).toMatchObject({ account_number: '123456789012', code: 'HDFC0001234' });

    mockTransfer.mockResolvedValueOnce({ items: [{ id: `trf_${runId}` }] });
    const { traveller, joinRequestId, paymentId } = await confirmedCardBooking(trip.id, organizer.token, 'Route Traveller');

    // ₹2000 booking: organizer's 95% (₹1900) held until the trip starts.
    expect(mockTransfer).toHaveBeenCalledWith(paymentId, {
      transfers: [
        expect.objectContaining({
          account: `acc_${runId}`,
          amount: 190000,
          currency: 'INR',
          on_hold: 1,
          on_hold_until: Math.floor(trip.startDate.getTime() / 1000),
        }),
      ],
    });
    let order = await prisma.tripPaymentOrder.findFirst({ where: { joinRequestId }, orderBy: { createdAt: 'desc' } });
    expect(order?.payoutStatus).toBe('ON_HOLD');
    expect(order?.razorpayTransferId).toBe(`trf_${runId}`);

    const earnings = await request(app).get('/api/v1/payouts/earnings').set(auth(organizer.token));
    expect(earnings.body.data.totals.onHold).toBe('1900.00');
    expect(earnings.body.data.items[0]).toMatchObject({ state: 'ON_HOLD', yourShare: '1900.00', travellerName: expect.any(String) });

    // Cancelled 30 days out: ₹1900 back to the traveller, reversed from the
    // organizer's held share before Razorpay refunds it.
    mockReverse.mockResolvedValueOnce({ id: `rvrsl_${runId}` });
    mockRefund.mockResolvedValueOnce({ id: `rfnd_${runId}` });
    const cancelled = await request(app).post(`/api/v1/trips/${trip.id}/cancel-booking`).set(auth(traveller.token));
    expect(cancelled.status).toBe(200);
    expect(mockReverse).toHaveBeenCalledWith(`trf_${runId}`, { amount: 190000 });
    expect(mockRefund).toHaveBeenLastCalledWith(paymentId, expect.objectContaining({ amount: 190000 }));
    order = await prisma.tripPaymentOrder.findFirst({ where: { joinRequestId }, orderBy: { createdAt: 'desc' } });
    expect(order?.payoutStatus).toBe('REVERSED');
    expect(order?.refundStatus).toBe('PROCESSING');

    // Razorpay later reports the refund failed: recorded, traveller told.
    const body = JSON.stringify({
      event: 'refund.failed',
      payload: { refund: { entity: { id: `rfnd_${runId}`, payment_id: paymentId, amount: 190000 } } },
    });
    const sig = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
    const hook = await request(app)
      .post('/api/v1/trip-payments/webhook')
      .set('x-razorpay-signature', sig)
      .set('Content-Type', 'application/json')
      .send(body);
    expect(hook.status).toBe(200);
    order = await prisma.tripPaymentOrder.findFirst({ where: { joinRequestId }, orderBy: { createdAt: 'desc' } });
    expect(order?.refundStatus).toBe('FAILED');
    const notice = await prisma.notification.findFirst({ where: { userId: traveller.userId, title: { startsWith: 'Refund delayed' } } });
    expect(notice?.content).toContain('₹1900.00');
  }, 180_000);

  it('holds payouts until the organizer links a bank, then sends them', async () => {
    const organizer = await registerUser('Late Organizer');
    const trip = await makeTrip(organizer.userId, 15);
    const { joinRequestId, paymentId } = await confirmedCardBooking(trip.id, organizer.token, 'Early Traveller');

    let order = await prisma.tripPaymentOrder.findFirst({ where: { joinRequestId }, orderBy: { createdAt: 'desc' } });
    expect(order?.payoutStatus).toBe('AWAITING_ACCOUNT');
    const before = await request(app).get('/api/v1/payouts/earnings').set(auth(organizer.token));
    expect(before.body.data.totals.awaitingAccount).toBe('1900.00');

    mockAccountCreate.mockResolvedValueOnce({ id: `acc_late_${runId}`, product_config: { id: `prd_late_${runId}`, activation_status: 'activated' } });
    mockTransfer.mockResolvedValueOnce({ items: [{ id: `trf_late_${runId}` }] });
    const linked = await createPayoutAccount(organizer.userId, { ...bank, email: 'late.organizer@travelstar.test', phone: '+919876543210' });
    expect(linked.ok).toBe(true);

    expect(mockTransfer).toHaveBeenLastCalledWith(paymentId, {
      transfers: [expect.objectContaining({ account: `acc_late_${runId}`, amount: 190000 })],
    });
    order = await prisma.tripPaymentOrder.findFirst({ where: { joinRequestId }, orderBy: { createdAt: 'desc' } });
    expect(order?.payoutStatus).toBe('ON_HOLD');

    // New bank links are disabled on the public API.
    const again = await request(app).post('/api/v1/payouts/account').set(auth(organizer.token)).send(bank);
    expect(again.status).toBe(409);
  }, 180_000);

  it('disables Route onboarding through the public API', async () => {
    const nobody = await registerUser('Not Organizer');
    const res = await request(app).post('/api/v1/payouts/account').set(auth(nobody.token)).send(bank);
    expect(res.status).toBe(409);
  });
});

describe('manual UPI payouts', () => {
  it('adds the traveller to group chat at capture and allocates after the organizer acknowledges the payout', async () => {
    const organizer = await registerUser('UPI Organizer');
    const owner = await registerUser('Yatrenzo Owner');
    const traveller = await registerUser('UPI Traveller');
    await prisma.user.update({ where: { id: owner.userId }, data: { role: 'ADMIN' } });
    env.MANUAL_PAYOUT_OWNER_ID = owner.userId;
    const ownerToken = jwt.sign({ id: owner.userId, role: 'ADMIN' }, env.JWT_SECRET);
    const originalUpi = 'organizer@bank';
    const updateUpi = (token: string, upiId: string) =>
      request(app).put('/api/v1/payouts/upi-settings').set(auth(token)).send({ upiId });
    expect((await updateUpi(organizer.token, 'invalid')).status).toBe(400);
    const createTrip = (name: string) => request(app).post('/api/v1/trips').set(auth(organizer.token)).send({
      name,
      cities: ['Rishikesh', 'Auli'],
      startDate: new Date(Date.now() + 30 * 864e5).toISOString(),
      endDate: new Date(Date.now() + 33 * 864e5).toISOString(),
      budget: 2000,
      totalSeats: 5,
      meetingPoint: 'Rishikesh Bus Stand',
      organizerAgreement: TEST_ORGANIZER_AGREEMENT,
      payoutUpiId: 'attempted-override@bank',
    });
    const previousEnv = env.NODE_ENV;
    try {
      for (const mode of ['development', 'production'] as const) {
        env.NODE_ENV = mode;
        expect((await createTrip(`Setup Required ${mode}`)).status).toBe(409);
      }
    } finally {
      env.NODE_ENV = previousEnv;
    }
    expect((await updateUpi(organizer.token, originalUpi)).status).toBe(200);
    const created = await createTrip('Manual Payout Trip');
    expect(created.status).toBe(201);
    const trip = created.body.data as { id: string };
    expect(JSON.stringify(created.body)).not.toContain(originalUpi);
    const nextTrip = await createTrip('Second Manual Payout Trip');
    expect(nextTrip.status).toBe(201);
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: nextTrip.body.data.id } })).payoutUpiId).toBe(originalUpi);
    const travellerSettings = await request(app).get('/api/v1/payouts/upi-settings').set(auth(traveller.token));
    expect(travellerSettings.body.data.upiId).toBeNull();
    const publicTrip = await request(app).get(`/api/v1/trips/${trip.id}`);
    expect(JSON.stringify(publicTrip.body)).not.toContain(originalUpi);

    const booked = await request(app)
      .post('/api/v1/interactions/join-request')
      .set(auth(traveller.token))
      .send({ tripId: trip.id, acceptedTerms: true, travellerDetails: travellers(1) });
    expect(booked.status).toBe(201);
    const joinRequestId = booked.body.data.id as string;
    const orderId = `order_manual_${runId}`;
    const paymentId = `pay_manual_${runId}`;
    mockOrderCreate.mockResolvedValueOnce({ id: orderId });
    const init = await request(app)
      .post('/api/v1/trip-payments/initiate')
      .set(auth(traveller.token))
      .send({ joinRequestId, idempotencyKey: `manual-${runId}` });
    expect(init.status).toBe(200);
    expect(mockOrderCreate).toHaveBeenLastCalledWith(expect.objectContaining({ amount: 200000, currency: 'INR' }));
    expect(mockOrderCreate.mock.calls.at(-1)?.[0]).not.toHaveProperty('transfers');
    expect((await updateUpi(organizer.token, 'future@bank')).status).toBe(200);

    const capture = (amount: number) => {
      const body = JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency: 'INR' } } },
      });
      return request(app)
        .post('/api/v1/trip-payments/webhook')
        .set('x-razorpay-signature', crypto.createHmac('sha256', webhookSecret).update(body).digest('hex'))
        .set('Content-Type', 'application/json')
        .send(body);
    };
    await capture(100);
    expect((await prisma.joinRequest.findUniqueOrThrow({ where: { id: joinRequestId } })).status).toBe('PAYMENT_PENDING');
    expect(await prisma.message.count({ where: { paidJoinRequestId: joinRequestId } })).toBe(0);
    const emit = jest.fn();
    const priorSocket = app.get('socketio');
    app.set('socketio', { to: (recipient: string) => ({ emit: (event: string, payload: unknown) => emit(recipient, event, payload) }) });
    try {
      expect((await capture(200000)).status).toBe(200);
      expect((await capture(200000)).status).toBe(200);
    } finally {
      app.set('socketio', priorSocket);
    }

    const pass = await request(app).get(`/api/v1/trips/${trip.id}/my-booking`).set(auth(traveller.token));
    expect(pass.body.data.status).toBe('PAYMENT_COMPLETED');
    const chatRoomId = pass.body.data.chatRoomId;
    expect(chatRoomId).toBeTruthy();
    expect(await prisma.chatRoomMember.count({ where: { chatRoomId, userId: traveller.userId } })).toBe(1);
    const history = await request(app).get(`/api/v1/chats/${chatRoomId}/messages`).set(auth(organizer.token));
    expect(history.status).toBe(200);
    expect(history.body.data.filter((message: { content: string }) => message.content === 'UPI Traveller joined the group.'))
      .toEqual([expect.objectContaining({ senderRole: 'SYSTEM' })]);
    expect(emit.mock.calls.filter(([recipient, event, payload]) =>
      recipient === organizer.userId && event === 'messageReceived' && payload.message.isSystem))
      .toEqual([[organizer.userId, 'messageReceived', expect.objectContaining({
        roomId: chatRoomId, message: expect.objectContaining({ content: 'UPI Traveller joined the group.' }),
      })]]);
    const membersPath = `/api/v1/trips/${trip.id}/members`;
    const rosterBefore = await request(app).get(membersPath).set(auth(organizer.token));
    const chatMembers = await request(app).get(membersPath + '?includeGuides=true&chatMembers=true').set(auth(organizer.token));
    expect(rosterBefore.status).toBe(200);
    expect(rosterBefore.body.data).not.toEqual(expect.arrayContaining([expect.objectContaining({ userId: traveller.userId })]));
    expect(chatMembers.status).toBe(200);
    expect(chatMembers.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ userId: traveller.userId, seatAllocated: null })]));
    expect((await request(app).get(membersPath + '?chatMembers=true').set(auth(owner.token))).status).toBe(403);

    const observer = await registerUser('Other chat member');
    await prisma.tripMember.create({ data: { tripId: trip.id, userId: observer.userId } });
    await prisma.chatRoomMember.create({ data: { chatRoomId, userId: observer.userId } });
    const restrictedBooking = await prisma.demoEntity.create({ data: {
      entityType: 'TRIP_BOOKING', entityId: joinRequestId, createdBy: owner.userId,
    } });
    try {
      const observerAuth = auth(observer.token);
      const hiddenHistory = await request(app).get(`/api/v1/chats/${chatRoomId}/messages`).set(observerAuth);
      const hiddenMembers = await request(app).get(membersPath + '?chatMembers=true').set(observerAuth);
      expect(hiddenHistory.status).toBe(200);
      expect(hiddenHistory.body.data).not.toEqual(expect.arrayContaining([expect.objectContaining({
        content: 'UPI Traveller joined the group.',
      })]));
      expect(hiddenMembers.status).toBe(200);
      expect(hiddenMembers.body.data).not.toEqual(expect.arrayContaining([expect.objectContaining({ userId: traveller.userId })]));
    } finally {
      await prisma.demoEntity.delete({ where: { id: restrictedBooking.id } });
    }
    expect(await prisma.notification.count({
      where: { userId: organizer.userId, joinRequestId, category: 'PAYMENT_SUCCESS' },
    })).toBe(1);

    const inbox = (token: string) => request(app).get('/api/v1/notifications').set(auth(token));
    const [travellerInbox, organizerInbox] = await Promise.all([inbox(traveller.token), inbox(organizer.token)]);
    expect(travellerInbox.status).toBe(200);
    expect(organizerInbox.status).toBe(200);
    const receipts = travellerInbox.body.data.filter((notice: { title: string }) => notice.title.startsWith('Payment verified'));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].content).toContain(pass.body.data.bookingReferenceToken);
    expect(receipts[0].content).toContain('enter the trip group chat now');
    expect(organizerInbox.body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({
        joinRequestId,
        content: expect.stringContaining('share to your trip UPI ID'),
      }),
    ]));
    const organizerAlert = organizerInbox.body.data.find((notice: { joinRequestId: string }) => notice.joinRequestId === joinRequestId);
    expect(organizerAlert.content).toContain(travellers(1)[0]!.fullName);
    expect(organizerAlert.content).toContain(travellers(1)[0]!.idNumber);
    expect(organizerAlert.content).toContain(pass.body.data.bookingReferenceToken);
    expect(receipts[0].content).not.toContain(travellers(1)[0]!.idNumber);

    const payoutQueue = (token: string) => request(app).get('/api/v1/payouts/manual').set(auth(token));
    expect((await payoutQueue(traveller.token)).body.data.items).toEqual([]);
    const queue = await payoutQueue(ownerToken);
    expect(queue.body.data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount: '1900.00', upiId: originalUpi, paymentId, sent: false }),
    ]));
    const payoutId = queue.body.data.items.find((item: { paymentId: string }) => item.paymentId === paymentId).id;
    const ownerLogin = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId }, select: { phoneNumber: true } });
    const travellerLogin = await prisma.user.findUniqueOrThrow({ where: { id: traveller.userId }, select: { phoneNumber: true } });
    const portalLogin = (phoneNumber: string | null) => request(app).post('/api/v1/auth/login')
      .send({ phoneNumber, password: 'correcthorsebattery', portal: 'admin' });
    expect((await portalLogin(travellerLogin.phoneNumber)).status).toBe(403);
    const ownerSession = await portalLogin(ownerLogin.phoneNumber);
    expect(ownerSession.status).toBe(200);
    expect(ownerSession.body.data).toEqual({ token: expect.any(String) });
    const ledger = (token: string, path = '/admin') => request(app).get(`/api/v1/payouts${path}`).set(auth(token));
    expect((await ledger(traveller.token)).status).toBe(403);
    const userRecord = `/admin/users/${traveller.userId}`;
    expect((await ledger(traveller.token, userRecord)).status).toBe(403);
    const management = await ledger(ownerToken, '/admin/management');
    expect(management.body.data).toMatchObject({ users: expect.any(Number), activeTrips: expect.any(Number), openReports: expect.any(Number) });
    expect(management.body.data.bookings).toBeGreaterThan(0);
    expect(management.body.data.recentBookings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: joinRequestId, travellerName: expect.any(String), status: 'PAYMENT_COMPLETED' }),
    ]));
    const profile = await ledger(ownerToken, userRecord);
    expect(profile.body.data.fields).toMatchObject({ id: traveller.userId, _count: expect.objectContaining({ tripPaymentOrders: 1 }) });
    expect(profile.body.data.fields).not.toHaveProperty('passwordHash');
    expect(await prisma.adminLog.count({ where: { adminId: owner.userId, action: `USER_RECORD_VIEW:${traveller.userId}` } })).toBe(1);
    const activity = await ledger(ownerToken, `${userRecord}?section=activity`);
    expect(activity.body.data.items).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'payments', event: 'captured' })]));
    const userPayments = await ledger(ownerToken, `${userRecord}?section=payments`);
    expect(userPayments.body.data.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: payoutId })]));
    expect((await ledger(organizer.token, '/admin/directory?section=users')).status).toBe(403);
    const adminLedger = await ledger(ownerSession.body.data.token, '/admin?filter=OPEN_PAYOUTS&search=Manual');
    expect(adminLedger.headers['cache-control']).toBe('no-store');
    const adminOrder = adminLedger.body.data.items.find((item: { id: string }) => item.id === payoutId);
    expect(adminOrder).toMatchObject({ paymentMode: 'TEST', amount: '2000.00', organizerShare: '1900.00' });
    expect(adminOrder.settlement).toMatchObject({ canRecord: false, amount: null });
    expect(adminOrder.passengers[0]).not.toHaveProperty('idNumber');
    const inboxPath = '/admin/notifications';
    expect((await ledger(organizer.token, inboxPath)).status).toBe(403);
    const readOwnerInbox = async () => {
      const previous = { username: env.ADMIN_PORTAL_USERNAME, hash: env.ADMIN_PORTAL_PASSWORD_HASH };
      try {
        env.ADMIN_PORTAL_USERNAME = 'payout-inbox-test-owner';
        env.ADMIN_PORTAL_PASSWORD_HASH = '$argon2id$synthetic-payout-test';
        return await ledger(issuePortalAdminToken(), inboxPath);
      } finally {
        env.ADMIN_PORTAL_USERNAME = previous.username;
        env.ADMIN_PORTAL_PASSWORD_HASH = previous.hash;
      }
    };
    const adminInbox = await readOwnerInbox();
    expect(adminInbox.status).toBe(200);
    expect(adminInbox.body.data.items).toEqual(expect.arrayContaining([expect.objectContaining({
      entityType: 'PAYMENT', entityId: payoutId, kind: 'PAYMENT_CAPTURED', amount: '2000', paymentMode: 'TEST', readAt: null,
    })]));
    const unreadPath = '/admin/unread-payments';
    const seen = (token: string) => request(app).post(`/api/v1/payouts${unreadPath}/seen`)
      .set(auth(token)).send({ ids: [payoutId] });
    expect((await ledger(traveller.token, unreadPath)).status).toBe(403);
    expect((await seen(traveller.token)).status).toBe(403);
    const unreadBefore = (await ledger(ownerToken, unreadPath)).body.data.count;
    expect(unreadBefore).toBeGreaterThan(0);
    const newPayments = () => ledger(ownerToken, '/admin?filter=NEW&search=Manual');
    expect((await newPayments()).body.data.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: payoutId, unread: true })]));
    expect((await seen(ownerToken)).status).toBe(200);
    expect((await seen(ownerToken)).status).toBe(200);
    expect((await ledger(ownerToken, unreadPath)).body.data.count).toBe(unreadBefore - 1);
    const reviewedInbox = await readOwnerInbox();
    expect(reviewedInbox.body.data.items).toEqual(expect.arrayContaining([expect.objectContaining({
      entityId: payoutId, kind: 'PAYMENT_CAPTURED', readAt: expect.any(String), actionRequired: true,
    })]));
    expect((await newPayments()).body.data.items.some((item: { id: string }) => item.id === payoutId)).toBe(false);
    for (const [section, id] of [['users', traveller.userId], ['organizers', organizer.userId], ['trips', trip.id]]) {
      const directory = await ledger(ownerToken, `/admin/directory?section=${section}&search=${id}`);
      expect(directory.status).toBe(200);
      expect(directory.body.data.items[0].id).toBe(id);
      expect(directory.body.data.items[0].fields).not.toHaveProperty('passwordHash');
    }
    const guide = await prisma.guideProfile.create({ data: {
      userId: traveller.userId, licenseNumber: `GUIDE-${runId}`, experienceYears: 5,
      expertisePlaces: ['Rishikesh'], languagesSpoken: ['Hindi', 'English'],
      hourlyRate: 500, dailyRate: 2500, availability: { monday: true },
    } });
    const guides = await ledger(ownerToken, `/admin/directory?section=guides&search=${guide.id}`);
    expect(guides.status).toBe(200);
    expect(guides.body.data.items[0].fields).toMatchObject({ experienceYears: 5, dailyRate: '2500', availability: { monday: true } });
    // The authenticated owner needs the licence for the production review panel.
    expect(guides.body.data.items[0].fields.licenseNumber).toBe(`GUIDE-${runId}`);
    const bankCredit = () => request(app).put(`/api/v1/payouts/admin/${payoutId}/settlement`)
      .set(auth(ownerToken)).send({ reference: 'TEST-LEDGER', amount: '1950.00', date: '2026-01-01' });
    expect((await bankCredit()).status).toBe(409);
    const act = (token: string, action: string, reference?: string) =>
      request(app).post(`/api/v1/payouts/manual/${payoutId}`).set(auth(token)).send({ action, reference });
    const allocate = () => request(app)
      .post(`/api/v1/trips/${trip.id}/approve-and-allocate`).set(auth(organizer.token))
      .send({
        joinRequestId,
        verificationToken: pass.body.data.bookingReferenceToken,
        allocations: [{ dayNumber: 1, checkpointName: 'Rishikesh', hotelName: 'Ganga View', roomNumber: '12', vehicleNumber: 'UK-07-TA-1234', seatNumber: '5' }],
      });

    expect((await allocate()).status).toBe(409);
    const handoff = (token = ownerToken) => request(app).post(`/api/v1/payouts/admin/${payoutId}/upi-handoff`).set(auth(token));
    expect((await handoff(traveller.token)).status).toBe(403);
    expect((await act(organizer.token, 'claim')).status).toBe(403);
    expect((await act(ownerToken, 'claim')).status).toBe(200);
    expect((await act(ownerToken, 'claim')).status).toBe(409);
    expect((await handoff()).status).toBe(409);
    expect((await request(app).post(`/api/v1/trips/${trip.id}/cancel-booking`).set(auth(traveller.token))).status).toBe(502);
    await prisma.tripPaymentOrder.update({ where: { id: payoutId }, data: { paymentMode: 'LIVE' } });
    expect((await act(ownerToken, 'release')).status).toBe(200);
    await prisma.user.update({ where: { id: organizer.userId }, data: { organizerUpiId: 'different@bank' } });
    const prepared = await handoff();
    expect(prepared.status).toBe(200);
    expect(prepared.body.data).toMatchObject({ upiId: adminOrder.payout.upiId, amount: '1900.00' });
    expect((await act(ownerToken, 'claim')).status).toBe(409);
    const reference = `UPI-${runId}`;
    expect((await act(ownerToken, 'sent', reference)).status).toBe(200);
    expect((await handoff()).status).toBe(409);
    expect((await act(ownerToken, 'sent', reference)).status).toBe(200);
    expect((await act(traveller.token, 'received')).status).toBe(409);
    expect((await allocate()).status).toBe(409);
    expect((await act(organizer.token, 'received')).status).toBe(200);
    const acknowledged = await ledger(ownerToken, '/admin?filter=RECEIVED');
    expect(acknowledged.body.data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: payoutId, payout: expect.objectContaining({ reference, receivedAt: expect.any(String) }) }),
    ]));
    expect((await bankCredit()).status).toBe(200);
    expect((await bankCredit()).status).toBe(409);
    expect((await allocate()).status).toBe(200);
    const sentAlert = await prisma.notification.findFirst({
      where: { userId: organizer.userId, joinRequestId, title: 'UPI payout sent' },
    });
    expect(sentAlert?.content).toContain(reference);
    expect(mockTransfer).not.toHaveBeenCalledWith(paymentId, expect.anything());
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } })).availableSeats).toBe(4);

    mockRefund.mockResolvedValueOnce({ id: `rfnd_manual_${runId}` });
    const cancelled = await request(app).post(`/api/v1/trips/${trip.id}/cancel-booking`).set(auth(traveller.token));
    expect(cancelled.status).toBe(200);
    expect(await prisma.chatRoomMember.count({ where: { chatRoomId, userId: traveller.userId } })).toBe(0);
    const afterRefund = await payoutQueue(ownerToken);
    expect(afterRefund.body.data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: payoutId, sent: true, reconciliationAmount: '1900.00' }),
    ]));
  }, 120_000);
});
