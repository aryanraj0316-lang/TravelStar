import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import { z } from 'zod';
import { env } from '../config/env';
import { decodeChatImage } from './chat-attachments';
import type { Prisma } from '@prisma/client';
import { ApiError } from '../lib/http';

export const GUIDE_IDENTITY_CONSENT = 'guide-identity-full-number-2026-12-10';
const photo = z
  .object({
    contentType: z.enum(['image/jpeg', 'image/png']),
    base64: z
      .string()
      .min(1)
      .max(4 * 1024 * 1024),
  })
  .strict();
const identityFields = z
  .object({
    documentType: z.enum(['AADHAAR', 'PASSPORT', 'DRIVING_LICENSE', 'VOTER_ID']),
    documentNumber: z.string().trim().min(4).max(32),
    aadhaarMasked: z.boolean().optional(),
    document: photo,
    portrait: photo,
    consent: z.literal(true),
    consentVersion: z.literal(GUIDE_IDENTITY_CONSENT),
  })
  .strict();
export const guideIdentitySchema = identityFields.superRefine((value, ctx) => {
  if (value.documentType === 'AADHAAR' && (!/^\d{12}$/.test(value.documentNumber) || value.aadhaarMasked !== true)) {
    ctx.addIssue({
      code: 'custom',
      path: ['documentNumber'],
      message: 'Enter the full 12-digit Aadhaar number and use a masked document image.',
    });
  }
  if (value.documentType !== 'AADHAAR' && !/^[A-Za-z0-9 -]{4,32}$/.test(value.documentNumber)) {
    ctx.addIssue({ code: 'custom', path: ['documentNumber'], message: 'Enter a valid government ID number.' });
  }
});
export type GuideIdentityInput = z.infer<typeof guideIdentitySchema>;

// Read old encrypted submissions without accepting last-four-only input on
// new requests. Existing approvals and stored documents remain valid.
const legacyIdentitySchema = identityFields
  .extend({
    consentVersion: z.literal('guide-identity-2026-12-10'),
  })
  .superRefine((value, ctx) => {
    const valid =
      value.documentType === 'AADHAAR'
        ? /^\d{4}$/.test(value.documentNumber) && value.aadhaarMasked === true
        : /^[A-Za-z0-9 -]{4,32}$/.test(value.documentNumber);
    if (!valid) ctx.addIssue({ code: 'custom', path: ['documentNumber'], message: 'Invalid legacy identity details.' });
  });
const storedIdentitySchema = z.union([guideIdentitySchema, legacyIdentitySchema]);

// Booking/assignment creation shares the same row lock as document
// replacement and admin approval, closing the approval-check/write race.
export async function requireApprovedGuide(tx: Prisma.TransactionClient, guideId: string) {
  await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guideId} FOR UPDATE`;
  const guide = await tx.guideProfile.findUnique({
    where: { id: guideId },
    select: {
      archivedAt: true,
      user: { select: { safetyStatus: true } },
      verifiedStatus: true,
      identitySubmittedAt: true,
      licenseNumber: true,
      licenseReviewStatus: true,
    },
  });
  if (
    !guide ||
    guide.archivedAt ||
    guide.user.safetyStatus?.suspended ||
    !guide.identitySubmittedAt ||
    guide.verifiedStatus !== 'VERIFIED' ||
    (guide.licenseNumber && guide.licenseReviewStatus !== 'APPROVED')
  )
    throw new ApiError(
      409,
      'CONFLICT',
      'This guide needs identity approval before accepting new bookings or assignments.',
    );
}

function dimensions(bytes: Buffer, mime: string): [number, number] | null {
  if (mime === 'image/png')
    return bytes.length >= 24 && bytes.toString('ascii', 12, 16) === 'IHDR'
      ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
      : null;
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos++] !== 0xff) return null;
    while (bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++];
    if (marker === undefined || marker === 0xda || marker === 0xd9) return null;
    const length = bytes.readUInt16BE(pos);
    if (length < 2 || pos + length > bytes.length) return null;
    if ([0xc0, 0xc1, 0xc2].includes(marker))
      return length >= 7 ? [bytes.readUInt16BE(pos + 5), bytes.readUInt16BE(pos + 3)] : null;
    pos += length;
  }
  return null;
}

function validatePhoto(value: GuideIdentityInput['document']) {
  const bytes = decodeChatImage(value.base64, value.contentType);
  const complete =
    value.contentType === 'image/png'
      ? bytes.subarray(-8).equals(Buffer.from([73, 69, 78, 68, 174, 66, 96, 130]))
      : bytes.subarray(-2).equals(Buffer.from([255, 217]));
  const size = dimensions(bytes, value.contentType);
  if (
    !complete ||
    bytes.length > 3 * 1024 * 1024 ||
    !size ||
    !size[0] ||
    !size[1] ||
    size[0] > 4096 ||
    size[1] > 4096 ||
    size[0] * size[1] > 12_000_000
  )
    throw new Error('Choose a JPEG or PNG under 3 MB and 4096 pixels per side.');
}

const aad = Buffer.from('yatrenzo.guide-identity.v1');
function key(ownerId: string) {
  return createHash('sha256')
    .update(env.GUIDE_IDENTITY_ENCRYPTION_KEY ?? env.TRAVELLER_PROFILE_ENCRYPTION_KEY ?? env.JWT_SECRET)
    .update(aad)
    .update(ownerId)
    .digest();
}
export function encryptGuideIdentity(input: GuideIdentityInput, ownerId: string): string {
  const value = guideIdentitySchema.parse(input);
  validatePhoto(value.document);
  validatePhoto(value.portrait);
  if (value.document.base64 === value.portrait.base64)
    throw new Error('Provide a separate portrait, not a second copy of the ID document.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(ownerId), iv);
  cipher.setAAD(aad);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), bytes.toString('base64url')].join(
    '.',
  );
}
export function decryptGuideIdentity(encrypted: string, ownerId: string) {
  const [version, iv, tag, bytes, extra] = encrypted.split('.');
  if (version !== 'v1' || !iv || !tag || !bytes || extra) throw new Error('Identity documents unavailable');
  const decipher = createDecipheriv('aes-256-gcm', key(ownerId), Buffer.from(iv, 'base64url'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return storedIdentitySchema.parse(
    JSON.parse(Buffer.concat([decipher.update(Buffer.from(bytes, 'base64url')), decipher.final()]).toString('utf8')),
  );
}
export function identityRecord(input: GuideIdentityInput, encrypted: string) {
  const now = new Date();
  return {
    revision: randomUUID(),
    documentType: input.documentType,
    numberLastFour: input.documentNumber.slice(-4),
    payloadEncrypted: encrypted,
    consentVersion: input.consentVersion,
    consentedAt: now,
    submittedAt: now,
    purgeAfter: new Date(now.getTime() + 90 * 86_400_000),
    reviewedAt: null,
    reviewedBy: null,
  };
}
