import request from 'supertest';
import { randomUUID } from 'crypto';
import app from '../src/app';
import prisma from '../src/services/db';
import { env } from '../src/config/env';
import { issuePortalAdminToken } from '../src/services/admin-portal-session';
import { decryptGuideIdentity } from '../src/services/guide-identity';
import { purgeExpiredGuideIdentity } from '../src/services/privacy-maintenance';
import { guideIdentityFixture } from './guide-identity-fixture';
import { uniqueTestPhone } from './test-phone';

const users: string[] = [];
let isolated = false;
const oldUsername = env.ADMIN_PORTAL_USERNAME;
const oldHash = env.ADMIN_PORTAL_PASSWORD_HASH;
const password = 'Synthetic-Guide-Identity-123!';
const auth = (token: string) => ({ Authorization: 'Bearer ' + token });
beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL!);
  if (!(
    (url.hostname === '127.0.0.1' && url.port === '55439') ||
    (process.env.CI === 'true' &&
      url.hostname === 'localhost' &&
      url.port === '5432' &&
      url.pathname === '/travelstar_test')
  ))
    throw new Error('Guide identity tests require the isolated local or CI database.');
  isolated = true;
  env.ADMIN_PORTAL_USERNAME = 'identity-test-owner';
  env.ADMIN_PORTAL_PASSWORD_HASH = '$argon2id$synthetic-test-fixture';
});
afterAll(async () => {
  if (isolated) {
    await prisma.booking.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  }
  env.ADMIN_PORTAL_USERNAME = oldUsername;
  env.ADMIN_PORTAL_PASSWORD_HASH = oldHash;
  await prisma.$disconnect();
});
async function account() {
  const r = await request(app)
    .post('/api/v1/auth/register')
    .send({
      termsAccepted: true,
      name: 'Synthetic guide applicant',
      email: `${randomUUID()}@guide-identity.test`,
      phoneNumber: uniqueTestPhone(),
      password,
    });
  expect(r.status).toBe(201);
  users.push(r.body.data.user.id);
  return { id: r.body.data.user.id as string, token: r.body.data.token as string };
}
const fields = () => ({
  experienceYears: 2,
  expertisePlaces: ['Jaipur'],
  languagesSpoken: ['English'],
  hourlyRate: 100,
  dailyRate: 500,
});
async function apply(token: string, licenseNumber?: string) {
  const r = await request(app)
    .post('/api/v1/guides/profile')
    .set(auth(token))
    .send({ ...fields(), identity: guideIdentityFixture(), ...(licenseNumber ? { licenseNumber } : {}) });
  expect(r.status).toBe(201);
  return r.body.data as {
    id: string;
    verifiedStatus: string;
    licenseNumber: string | null;
    identitySubmittedAt: string;
  };
}
const identityPath = (id: string) => `/api/v1/payouts/admin/guides/${id}/identity`;
const approvalPath = (id: string) => `/api/v1/payouts/admin/guides/${id}/guide/approve`;

test('rejects incomplete or unsafe applications through direct API calls and prevents self-approval', async () => {
  const owner = await account();
  const input = guideIdentityFixture();
  const endpoint = '/api/v1/guides/profile';
  expect(
    (
      await request(app)
        .post(endpoint)
        .send({ ...fields(), identity: input })
    ).status,
  ).toBe(401);
  for (const identity of [
    undefined,
    { ...input, document: undefined },
    { ...input, portrait: undefined },
    { ...input, consent: false },
    { ...input, aadhaarMasked: false },
    { ...input, documentNumber: '1234' },
    { ...input, documentNumber: '12345678901' },
    { ...input, document: { url: 'https://public.invalid/id.png' } },
  ]) {
    const r = await request(app)
      .post(endpoint)
      .set(auth(owner.token))
      .send({ ...fields(), identity });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain('123456789012');
  }
  expect(await prisma.guideProfile.count({ where: { userId: owner.id } })).toBe(0);
  expect(await prisma.consentRecord.count({ where: { userId: owner.id, category: 'GUIDE_IDENTITY' } })).toBe(0);
  const guide = await apply(owner.token);
  expect(await prisma.consentRecord.count({ where: { userId: owner.id, category: 'GUIDE_IDENTITY' } })).toBe(1);
  expect(guide.verifiedStatus).toBe('PENDING');
  expect(guide.licenseNumber).toBeNull();
  expect(JSON.stringify(guide)).not.toContain(input.document.base64);
  const record = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guide.id } });
  expect(record.payloadEncrypted).not.toContain(input.document.base64);
  expect(record.payloadEncrypted).not.toContain(input.documentNumber);
  expect(record.numberLastFour).toBe('1234');
  expect(JSON.stringify(guide)).not.toContain(input.documentNumber);
  expect(decryptGuideIdentity(record.payloadEncrypted!, owner.id).documentNumber).toBe(input.documentNumber);
  expect(decryptGuideIdentity(record.payloadEncrypted!, owner.id).portrait).toEqual(input.portrait);
  expect(
    (await request(app).post(approvalPath(guide.id)).set(auth(owner.token)).send({ decision: 'APPROVED' })).status,
  ).toBe(403);
  expect((await request(app).get(`/api/v1/guides/${guide.id}/earnings`).set(auth(owner.token))).status).toBe(403);
});

test('keeps documents private, requires exact reviewed revisions, and revokes approval on replacement', async () => {
  const owner = await account();
  const outsider = await account();
  const guide = await apply(owner.token);
  const admin = issuePortalAdminToken();
  expect((await request(app).get(identityPath(guide.id))).status).toBe(401);
  expect((await request(app).get(identityPath(guide.id)).set(auth(outsider.token))).status).toBe(403);
  expect((await request(app).get('/api/v1/guides/identity').set(auth(outsider.token))).body.data).toBeNull();
  const hire = () =>
    request(app)
      .post('/api/v1/bookings/hire')
      .set(auth(outsider.token))
      .send({
        guideProfileId: guide.id,
        scope: 'CUSTOM_DATES',
        startDate: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        amount: 500,
      });
  expect((await hire()).status).toBe(409);
  const own = await request(app).get('/api/v1/guides/identity').set(auth(owner.token));
  expect(own.status).toBe(200);
  expect(own.headers['cache-control']).toContain('no-store');
  expect(own.body.data.documentNumber).toBe(guideIdentityFixture().documentNumber);
  expect(own.body.data.images.document).toMatch(/^data:image\/png;base64,/);
  const review = await request(app).get(identityPath(guide.id)).set(auth(admin));
  expect(review.status).toBe(200);
  expect(review.headers['cache-control']).toContain('no-store');
  expect(review.body.data.documentNumber).toBe(guideIdentityFixture().documentNumber);
  const revision = review.body.data.revision;
  const before = await request(app).get('/api/v1/guides?limit=50');
  expect(before.body.data.some((g: { id: string }) => g.id === guide.id)).toBe(false);
  const approve = (expectedIdentityRevision: string) =>
    request(app)
      .post(approvalPath(guide.id))
      .set(auth(admin))
      .send({ decision: 'APPROVED', identityReviewed: true, expectedIdentityRevision });
  expect((await request(app).post(approvalPath(guide.id)).set(auth(admin)).send({ decision: 'APPROVED' })).status).toBe(
    400,
  );
  expect((await approve(randomUUID())).status).toBe(409);
  expect((await approve(revision)).status).toBe(200);
  const booked = await hire();
  expect(booked.status).toBe(201);
  expect((await request(app).get(`/api/v1/guides/${guide.id}/earnings`).set(auth(owner.token))).status).toBe(200);
  const after = await request(app).get('/api/v1/guides?limit=50');
  expect(after.body.data.some((g: { id: string }) => g.id === guide.id)).toBe(true);
  expect(JSON.stringify(after.body)).not.toContain(guideIdentityFixture().document.base64);
  expect(JSON.stringify(after.body)).not.toContain(guideIdentityFixture().documentNumber);
  const directory = await request(app)
    .get('/api/v1/payouts/admin/directory')
    .query({ section: 'guides', search: guide.id })
    .set(auth(admin));
  expect(directory.status).toBe(200);
  expect(JSON.stringify(directory.body)).not.toContain('payloadEncrypted');
  expect(JSON.stringify(directory.body)).not.toContain(guideIdentityFixture().documentNumber);
  expect(JSON.stringify(directory.body)).not.toContain(guideIdentityFixture().portrait.base64);
  expect(
    (await request(app).put('/api/v1/guides/identity').set(auth(outsider.token)).send(guideIdentityFixture())).status,
  ).toBe(404);
  const replaced = await request(app)
    .put('/api/v1/guides/identity')
    .set(auth(owner.token))
    .send(guideIdentityFixture());
  expect(replaced.status).toBe(200);
  expect(replaced.body.data.verifiedStatus).toBe('PENDING');
  expect((await approve(revision)).status).toBe(409);
  expect((await request(app).get(`/api/v1/guides/${guide.id}/earnings`).set(auth(owner.token))).status).toBe(403);
  expect((await hire()).status).toBe(409);
  const row = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guide.id } });
  expect(row.revision).not.toBe(revision);
  expect(row.reviewedAt).toBeNull();
  expect(await prisma.consentRecord.count({ where: { userId: owner.id, category: 'GUIDE_IDENTITY' } })).toBe(2);
  const confirmBooking = () =>
    request(app)
      .post(`/api/v1/bookings/${booked.body.data.id}/status`)
      .set(auth(owner.token))
      .send({ status: 'CONFIRMED' });
  expect((await confirmBooking()).status).toBe(409);
  expect((await approve(row.revision)).status).toBe(200);
  expect((await confirmBooking()).status).toBe(200);
});

test('requires identity documents plus independent licence review for a licensed guide', async () => {
  const owner = await account();
  const guide = await apply(owner.token, 'SYNTHETIC-' + randomUUID());
  const admin = issuePortalAdminToken();
  const record = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guide.id } });
  const input = { decision: 'APPROVED', identityReviewed: true, expectedIdentityRevision: record.revision };
  const pending = await request(app).post(approvalPath(guide.id)).set(auth(admin)).send(input);
  expect(pending.status).toBe(409);
  expect(pending.body.error.code).toBe('LICENSE_REVIEW_REQUIRED');
  expect(
    (
      await request(app)
        .post(`/api/v1/payouts/admin/guides/${guide.id}/license/approve`)
        .set(auth(admin))
        .send({ decision: 'APPROVED' })
    ).status,
  ).toBe(200);
  expect((await request(app).post(approvalPath(guide.id)).set(auth(admin)).send(input)).status).toBe(200);
  const persisted = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guide.id } });
  expect(persisted.reviewedBy).toBe('portal-owner');
  expect(persisted.purgeAfter.getTime() - Date.now()).toBeLessThan(31 * 86_400_000);
});

test('does not grandfather legacy verified profiles without identity documents', async () => {
  const owner = await account();
  const traveller = await account();
  const guide = await prisma.guideProfile.create({
    data: {
      userId: owner.id,
      verifiedStatus: 'VERIFIED',
      licenseNumber: null,
      experienceYears: 2,
      expertisePlaces: ['Jaipur'],
      languagesSpoken: ['English'],
      hourlyRate: 100,
      dailyRate: 500,
      availability: {},
    },
  });
  const publicList = await request(app).get('/api/v1/guides?limit=50');
  expect(publicList.body.data.some((g: { id: string }) => g.id === guide.id)).toBe(false);
  expect((await request(app).get(`/api/v1/guides/${guide.id}/earnings`).set(auth(owner.token))).status).toBe(403);
  const hire = await request(app)
    .post('/api/v1/bookings/hire')
    .set(auth(traveller.token))
    .send({
      guideProfileId: guide.id,
      scope: 'CUSTOM_DATES',
      startDate: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      amount: 500,
    });
  expect(hire.status).toBe(409);
  const submitted = await request(app)
    .put('/api/v1/guides/identity')
    .set(auth(owner.token))
    .send(guideIdentityFixture());
  expect(submitted.status).toBe(200);
  expect(submitted.body.data.verifiedStatus).toBe('PENDING');
});

test('rejects and removes unsafe documents, expires retained bytes and cascades account deletion', async () => {
  const owner = await account();
  const guide = await apply(owner.token);
  const admin = issuePortalAdminToken();
  const record = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guide.id } });
  const reject = request(app)
    .post(identityPath(guide.id) + '/reject')
    .set(auth(admin))
    .send({ reason: 'UNMASKED_ID', expectedIdentityRevision: record.revision });
  expect((await reject).status).toBe(200);
  const rejected = await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guide.id } });
  expect(rejected.payloadEncrypted).toBeNull();
  expect((await prisma.guideProfile.findUniqueOrThrow({ where: { id: guide.id } })).verifiedStatus).toBe('REJECTED');
  expect(
    (await request(app).put('/api/v1/guides/identity').set(auth(owner.token)).send(guideIdentityFixture())).status,
  ).toBe(200);
  await prisma.guideIdentityVerification.update({
    where: { guideProfileId: guide.id },
    data: { purgeAfter: new Date(Date.now() - 1000) },
  });
  const expired = await request(app).get(identityPath(guide.id)).set(auth(admin));
  expect(expired.body.data.images).toBeNull();
  expect(expired.body.data.documentNumber).toBeNull();
  const expiredOwn = await request(app).get('/api/v1/guides/identity').set(auth(owner.token));
  expect(expiredOwn.body.data.documentNumber).toBeNull();
  await purgeExpiredGuideIdentity();
  expect(
    (await prisma.guideIdentityVerification.findUniqueOrThrow({ where: { guideProfileId: guide.id } }))
      .payloadEncrypted,
  ).toBeNull();
  expect(
    (await request(app).post('/api/v1/auth/delete-account').set(auth(owner.token)).send({ password })).status,
  ).toBe(200);
  expect(await prisma.guideIdentityVerification.count({ where: { guideProfileId: guide.id } })).toBe(0);
});
