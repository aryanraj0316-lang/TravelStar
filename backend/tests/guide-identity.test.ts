import {
  decryptGuideIdentity,
  encryptGuideIdentity,
  guideIdentitySchema,
  identityRecord,
} from '../src/services/guide-identity';
import { guideIdentityFixture } from './guide-identity-fixture';

test('requires both images, current consent, and masked Aadhaar last-four-only input', () => {
  const value = guideIdentityFixture();
  expect(guideIdentitySchema.safeParse(value).success).toBe(true);
  for (const patch of [
    { document: undefined },
    { portrait: undefined },
    { consent: false },
    { consentVersion: 'old' },
    { documentNumber: '123456789012' },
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
