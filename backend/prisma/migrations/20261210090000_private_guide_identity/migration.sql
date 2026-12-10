ALTER TABLE "GuideProfile" ADD COLUMN "identitySubmittedAt" TIMESTAMP(3);
CREATE TABLE "GuideIdentityVerification" (
  "id" TEXT NOT NULL,
  "revision" TEXT NOT NULL,
  "guideProfileId" TEXT NOT NULL,
  "documentType" TEXT NOT NULL,
  "numberLastFour" TEXT NOT NULL,
  "payloadEncrypted" TEXT,
  "consentVersion" TEXT NOT NULL,
  "consentedAt" TIMESTAMP(3) NOT NULL,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  "reviewedBy" TEXT,
  "purgeAfter" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "GuideIdentityVerification_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GuideIdentityVerification_guideProfileId_fkey" FOREIGN KEY ("guideProfileId") REFERENCES "GuideProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "GuideIdentityVerification_guideProfileId_key" ON "GuideIdentityVerification"("guideProfileId");
CREATE INDEX "GuideIdentityVerification_purgeAfter_idx" ON "GuideIdentityVerification"("purgeAfter");
