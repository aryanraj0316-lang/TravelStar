ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'GUIDE_REVIEW';
CREATE TABLE "AdminNotification" (
  "id" TEXT NOT NULL, "guideProfileId" TEXT NOT NULL,
  "kind" TEXT NOT NULL, "title" TEXT NOT NULL, "content" TEXT NOT NULL,
  "dedupeKey" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "readAt" TIMESTAMP(3), CONSTRAINT "AdminNotification_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdminNotification_dedupeKey_key" ON "AdminNotification"("dedupeKey");
CREATE INDEX "AdminNotification_readAt_createdAt_idx" ON "AdminNotification"("readAt", "createdAt");
CREATE INDEX "AdminNotification_guideProfileId_idx" ON "AdminNotification"("guideProfileId");
ALTER TABLE "AdminNotification" ADD CONSTRAINT "AdminNotification_guideProfileId_fkey"
  FOREIGN KEY ("guideProfileId") REFERENCES "GuideProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
