import type { Notification, Prisma } from '@prisma/client';
import { emitDemoAwareNotification, emitDemoAwareUserEvent } from './demo-visibility';
import { sendPushToUsers } from '../lib/push';
import { logger } from '../lib/logger';

export const guideNoticeText = {
  SUBMITTED: [
    'Guide application submitted',
    'Your guide application is awaiting admin verification. We will notify you when it is reviewed.',
  ],
  RESUBMITTED: [
    'Guide documents submitted for review',
    'Your replacement documents are awaiting admin verification. New guide work stays paused until approval.',
  ],
  APPROVED: [
    'Your guide application is approved',
    'You can now manage your guide profile and respond to organizer proposals. Open My guide profile. Demo restrictions, if set by the admin, still apply.',
  ],
  LICENSE_APPROVED: [
    'Your guide licence is approved',
    'Your professional licence has been approved. Guide access still requires separate identity and guide approval. Check My guide profile for your current status.',
  ],
  REJECTED: [
    'Your guide application needs changes',
    'Your identity documents were not approved. Open My guide profile to submit clear replacement documents and a separate recent portrait.',
  ],
} as const;
export function createGuideNotice(
  tx: Prisma.TransactionClient,
  userId: string,
  event: keyof typeof guideNoticeText,
  reason?: string,
) {
  const [title, content] = guideNoticeText[event];
  const reasons: Record<string, string> = {
    UNMASKED_ID:
      'Your Aadhaar photograph is not masked. Cover the first eight digits in the image and submit replacement documents in My guide profile.',
    UNCLEAR:
      'Your ID document or portrait is not clear enough for verification. Upload clear replacement photographs in My guide profile.',
    MISMATCH:
      'Your identity details and portrait could not be matched. Check your details and upload the correct ID document and a recent portrait in My guide profile.',
  };
  return tx.notification.create({
    data: {
      userId,
      subjectUserId: userId,
      type: 'TRIP',
      category: 'GUIDE_REVIEW',
      title,
      content: event === 'REJECTED' && reason && reasons[reason] ? reasons[reason] : content,
      time: 'Just now',
    },
  });
}
export async function createGuideAdminNotice(
  tx: Prisma.TransactionClient,
  guideId: string,
  revision: string,
  replacement: boolean,
) {
  return tx.adminNotification.upsert({
    where: { dedupeKey: `guide-submission:${guideId}:${revision}` },
    update: {},
    create: {
      guideProfileId: guideId,
      entityType: 'GUIDE',
      entityId: guideId,
      dedupeKey: `guide-submission:${guideId}:${revision}`,
      kind: replacement ? 'GUIDE_RESUBMISSION' : 'GUIDE_APPLICATION',
      title: replacement ? 'Guide documents resubmitted' : 'New guide application',
      content: replacement
        ? 'A guide submitted replacement identity documents. Review the current application before approving access.'
        : 'A new guide application is awaiting identity and portrait verification.',
    },
  });
}
export async function deliverGuideNotice(
  io:
    | (NonNullable<Parameters<typeof emitDemoAwareNotification>[0]> & { emit?: (event: string) => unknown })
    | null
    | undefined,
  notice: Notification,
) {
  if (!notice.userId) return;
  const results = await Promise.allSettled([
    emitDemoAwareNotification(io, notice.userId, notice),
    emitDemoAwareUserEvent(
      io,
      [notice.userId],
      'profileChanged',
      { userId: notice.userId },
      { subjectUserId: notice.userId },
    ),
    sendPushToUsers([notice.userId], 'TRIP', {
      title: notice.title,
      body: notice.content,
      data: { screen: 'travel-guide', notificationId: notice.id },
    }),
  ]);
  io?.emit?.('guideListingsChanged');
  if (results.some((result) => result.status === 'rejected'))
    logger.warn(
      { notificationId: notice.id },
      '[Guides] A live delivery failed; the saved notification remains available.',
    );
}
