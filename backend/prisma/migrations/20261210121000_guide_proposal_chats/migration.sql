ALTER TABLE "ChatRoom" ADD COLUMN "guideAssignmentId" TEXT;
CREATE UNIQUE INDEX "ChatRoom_guideAssignmentId_key" ON "ChatRoom"("guideAssignmentId");
ALTER TABLE "ChatRoom" ADD CONSTRAINT "ChatRoom_guideAssignmentId_fkey"
  FOREIGN KEY ("guideAssignmentId") REFERENCES "TripTimelineStopGuide"("id") ON DELETE CASCADE ON UPDATE CASCADE;
