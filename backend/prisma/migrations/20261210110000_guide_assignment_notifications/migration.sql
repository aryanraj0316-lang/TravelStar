ALTER TABLE "Notification" ADD COLUMN "guideAssignmentId" TEXT;
CREATE INDEX "Notification_guideAssignmentId_idx" ON "Notification"("guideAssignmentId");
