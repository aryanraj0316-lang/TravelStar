import {
  decryptGuideIdentity,
  encryptGuideIdentity,
  guideIdentitySchema,
  identityRecord,
} from '../src/services/guide-identity';
import { guideIdentityFixture } from './guide-identity-fixture';
import { createCipheriv, createHash, randomBytes } from 'crypto';
import { env } from '../src/config/env';

test('requires both images, current consent, and full 12-digit Aadhaar input and masked document images', () => {
  const value = guideIdentityFixture();
  expect(guideIdentitySchema.safeParse(value).success).toBe(true);
  for (const patch of [
    { document: undefined },
    { portrait: undefined },
    { consent: false },
    { consentVersion: 'old' },
    { documentNumber: '1234' },
    { documentNumber: '12345678901' },
    { documentNumber: '1234567890123' },
    { documentNumber: 'abcdefghijkl' },
    { aadhaarMasked: false },
    { document: { url: 'https://public.invalid/id.jpg' } },
  ])
    expect(guideIdentitySchema.safeParse({ ...value, ...patch }).success).toBe(false);
});
test('encrypts each submission with authenticated encryption bound to the applicant', () => {
  const value = { ...guideIdentityFixture(), documentType: 'PASSPORT' as const, documentNumber: 'SYNTHETIC-ID-1234' };
  const a = encryptGuideIdentity(value, 'owner');
  const b = encryptGuideIdentity(value, 'owner');
  expect(a).not.toBe(b);
  expect(a).not.toContain(value.document.base64);
  expect(a).not.toContain(value.documentNumber);
  expect(decryptGuideIdentity(a, 'owner')).toEqual(value);
  expect(() => decryptGuideIdentity(a, 'outsider')).toThrow();
  expect(() => decryptGuideIdentity(a.slice(0, -3) + 'bad', 'owner')).toThrow();
  const metadata = identityRecord(value, a);
  expect(metadata.numberLastFour).toBe('1234');
  expect(metadata.revision).not.toBe(identityRecord(value, b).revision);
});

test('reads existing encrypted last-four submissions without accepting them as new applications', () => {
  const legacy = { ...guideIdentityFixture(), documentNumber: '1234', consentVersion: 'guide-identity-2026-12-10' };
  expect(guideIdentitySchema.safeParse(legacy).success).toBe(false);
  const aad = Buffer.from('yatrenzo.guide-identity.v1');
  const key = createHash('sha256')
    .update(env.GUIDE_IDENTITY_ENCRYPTION_KEY ?? env.TRAVELLER_PROFILE_ENCRYPTION_KEY ?? env.JWT_SECRET)
    .update(aad)
    .update('legacy-owner')
    .digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(legacy)), cipher.final()]);
  const encrypted = [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    bytes.toString('base64url'),
  ].join('.');
  expect(decryptGuideIdentity(encrypted, 'legacy-owner')).toEqual(legacy);
  expect(() => decryptGuideIdentity(encrypted, 'other-owner')).toThrow();
});
test('rejects false MIME types, corrupt base64, repeated ID images and decompression-bomb dimensions', () => {
  const value = guideIdentityFixture();
  expect(() => encryptGuideIdentity({ ...value, portrait: value.document }, 'owner')).toThrow();
  expect(() =>
    encryptGuideIdentity({ ...value, document: { contentType: 'image/jpeg', base64: value.document.base64 } }, 'owner'),
  ).toThrow();
  expect(() =>
    encryptGuideIdentity({ ...value, document: { ...value.document, base64: 'not-base64' } }, 'owner'),
  ).toThrow();
  const bytes = Buffer.from(value.document.base64, 'base64');
  bytes.writeUInt32BE(50000, 16);
  expect(() =>
    encryptGuideIdentity({ ...value, document: { ...value.document, base64: bytes.toString('base64') } }, 'owner'),
  ).toThrow();
});
