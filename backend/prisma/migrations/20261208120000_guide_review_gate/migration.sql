CREATE TYPE "GuideLicenseReviewStatus" AS ENUM ('NOT_PROVIDED', 'PENDING', 'APPROVED');

ALTER TABLE "GuideProfile"
  ALTER COLUMN "licenseNumber" DROP NOT NULL,
  ADD COLUMN "licenseReviewStatus" "GuideLicenseReviewStatus" NOT NULL DEFAULT 'NOT_PROVIDED';

UPDATE "GuideProfile"
SET "licenseReviewStatus" = CASE
  WHEN "verifiedStatus" = 'VERIFIED' THEN 'APPROVED'::"GuideLicenseReviewStatus"
  ELSE 'PENDING'::"GuideLicenseReviewStatus"
END
WHERE "licenseNumber" IS NOT NULL;
