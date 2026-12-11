INSERT INTO "AdminNotification" ("id", "guideProfileId", "kind", "title", "content", "dedupeKey", "createdAt")
SELECT gen_random_uuid()::text, g."id", 'GUIDE_APPLICATION', 'Guide application awaiting review',
  'An existing guide application needs identity review. Open the application to review its current documents.',
  'guide-existing:' || g."id", COALESCE(g."identitySubmittedAt", g."createdAt")
FROM "GuideProfile" g WHERE g."verifiedStatus" = 'PENDING' AND g."identitySubmittedAt" IS NOT NULL AND g."archivedAt" IS NULL;

INSERT INTO "Notification" ("id", "userId", "subjectUserId", "type", "category", "title", "content", "time", "unread", "createdAt")
SELECT gen_random_uuid()::text, g."userId", g."userId", 'TRIP', 'GUIDE_REVIEW',
  CASE WHEN g."verifiedStatus" = 'VERIFIED' THEN 'Your guide application is approved' ELSE 'Your guide application needs changes' END,
  CASE WHEN g."verifiedStatus" = 'VERIFIED' THEN 'Open My guide profile to manage your profile and organizer proposals. Demo restrictions, if set by the admin, still apply.'
    ELSE 'Open My guide profile to submit replacement identity documents for admin review.' END,
  'Just now', true, CURRENT_TIMESTAMP
FROM "GuideProfile" g WHERE g."verifiedStatus" IN ('VERIFIED', 'REJECTED') AND g."identitySubmittedAt" IS NOT NULL AND g."archivedAt" IS NULL
AND NOT EXISTS (SELECT 1 FROM "Notification" n WHERE n."userId" = g."userId" AND n."category" = 'GUIDE_REVIEW');
