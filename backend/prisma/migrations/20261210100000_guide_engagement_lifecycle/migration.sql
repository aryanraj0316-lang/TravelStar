CREATE TYPE "GuideAssignmentStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED', 'NEEDS_REVIEW');
ALTER TABLE "GuideProfile" ADD COLUMN "archivedAt" TIMESTAMP(3), ADD COLUMN "expertisePlaceIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Trip" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "TripTimelineStop" ADD COLUMN "placeId" TEXT;
ALTER TABLE "TripTimelineStopGuide" ADD COLUMN "status" "GuideAssignmentStatus" NOT NULL DEFAULT 'NEEDS_REVIEW',
  ADD COLUMN "revision" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  ADD COLUMN "offeredAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "contextHash" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "decisionAt" TIMESTAMP(3),
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "TripTimelineStopGuide_guideProfileId_status_idx" ON "TripTimelineStopGuide"("guideProfileId", "status");
CREATE INDEX "Trip_archivedAt_idx" ON "Trip"("archivedAt");
CREATE INDEX "GuideProfile_archivedAt_idx" ON "GuideProfile"("archivedAt");
