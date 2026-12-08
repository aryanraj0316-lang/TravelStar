import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { env } from '../config/env';
import type { TravellerDetails } from '../lib/traveller-details';
import { travellerDetailsSchema } from '../lib/traveller-details';

const VERSION = 'v1';
const AAD = Buffer.from('yatrenzo.traveller-profile.v1');

function encryptionKey() {
  return createHash('sha256')
    .update(env.TRAVELLER_PROFILE_ENCRYPTION_KEY ?? env.JWT_SECRET)
    .update('\0yatrenzo.traveller-profile.v1')
    .digest();
}

export function encryptTravellerDetails(details: TravellerDetails): string {
  const parsed = travellerDetailsSchema.safeParse([details]);
  if (!parsed.success) throw new Error('Invalid saved traveller details');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(parsed.data[0]), 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decryptTravellerDetails(value: string | null | undefined): TravellerDetails | null {
  if (!value) return null;
  try {
    const [version, ivText, tagText, ciphertextText, extra] = value.split('.');
    if (version !== VERSION || !ivText || !tagText || !ciphertextText || extra !== undefined) return null;
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivText, 'base64url'));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    const cleartext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextText, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = travellerDetailsSchema.safeParse([JSON.parse(cleartext)]);
    return parsed.success ? parsed.data[0] ?? null : null;
  } catch {
    return null;
  }
}

export async function saveTravellerDetailsToProfile(
  tx: Prisma.TransactionClient,
  userId: string,
  details: TravellerDetails,
) {
  const encrypted = encryptTravellerDetails(details);
  const [firstName = '', ...lastName] = details.fullName.trim().split(/\s+/);
  await tx.profile.upsert({
    where: { userId },
    create: { userId, firstName, lastName: lastName.join(' '), travellerDetailsEncrypted: encrypted },
    update: { travellerDetailsEncrypted: encrypted },
  });
}
