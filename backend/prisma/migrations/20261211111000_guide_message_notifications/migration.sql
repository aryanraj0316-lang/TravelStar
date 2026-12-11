ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'GUIDE_MESSAGE';
ALTER TABLE "Notification" ADD COLUMN "sourceMessageId" TEXT;
CREATE UNIQUE INDEX "Notification_sourceMessageId_userId_key" ON "Notification"("sourceMessageId", "userId");
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_sourceMessageId_fkey"
  FOREIGN KEY ("sourceMessageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
