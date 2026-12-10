ALTER TABLE "TripTimelineStopGuide" ADD COLUMN "customAmount" DECIMAL(12,2);
ALTER TABLE "ChatRoomMember" ADD COLUMN "guideOnly" BOOLEAN NOT NULL DEFAULT false;
