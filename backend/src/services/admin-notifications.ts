import type { Prisma } from '@prisma/client';

type NoticeInput = {
  entityType: 'PAYMENT' | 'GUIDE' | 'SAFETY_REPORT';
  entityId: string;
  kind: string;
  title: string;
  content: string;
  dedupeKey: string;
};

/** Owner-only inbox. It never uses public notification or socket channels. */
export function createAdminNotice(tx: Prisma.TransactionClient, input: NoticeInput) {
  return tx.adminNotification.upsert({
    where: { dedupeKey: input.dedupeKey }, update: {},
    create: { ...input, ...(input.entityType === 'GUIDE' ? { guideProfileId: input.entityId } : {}) },
  });
}
