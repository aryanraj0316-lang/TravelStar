ALTER TABLE "AdminNotification" ALTER COLUMN "guideProfileId" DROP NOT NULL;
ALTER TABLE "AdminNotification" ADD COLUMN "entityType" TEXT NOT NULL DEFAULT 'GUIDE';
ALTER TABLE "AdminNotification" ADD COLUMN "entityId" TEXT;
UPDATE "AdminNotification" SET "entityId" = "guideProfileId";
CREATE INDEX "AdminNotification_entityType_entityId_idx" ON "AdminNotification"("entityType", "entityId");


INSERT INTO "AdminNotification" ("id", "entityType", "entityId", "guideProfileId", "kind", "title", "content", "dedupeKey", "createdAt")
    SELECT gen_random_uuid()::text, 'GUIDE', g."id", g."id", 'GUIDE_APPLICATION', 'Guide application awaiting review',
      'Review the guide application and submitted identity documents.', 'guide-recovery:' || g."id" || ':' || COALESCE(v."revision", 'legacy'), COALESCE(g."identitySubmittedAt", g."createdAt")
    FROM "GuideProfile" g LEFT JOIN "GuideIdentityVerification" v ON v."guideProfileId" = g."id"
    WHERE g."verifiedStatus" = 'PENDING' AND g."archivedAt" IS NULL AND g."identitySubmittedAt" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "AdminNotification" n WHERE n."guideProfileId" = g."id")
    ORDER BY g."createdAt" DESC LIMIT 100 ON CONFLICT ("dedupeKey") DO NOTHING;

INSERT INTO "AdminNotification" ("id", "entityType", "entityId", "kind", "title", "content", "dedupeKey", "createdAt")
    SELECT gen_random_uuid()::text, 'PAYMENT', p."id", 'PAYMENT_CAPTURED', 'Trip booking payment received',
      'Review the captured booking payment, settlement and organizer payout.', 'payment-captured:' || p."id", COALESCE(p."capturedAt", p."createdAt")
    FROM "TripPaymentOrder" p WHERE p."status" IN ('CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED') AND p."ownerSeenAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "AdminNotification" n WHERE n."dedupeKey" = 'payment-captured:' || p."id")
    ORDER BY p."createdAt" DESC LIMIT 100 ON CONFLICT ("dedupeKey") DO NOTHING;

INSERT INTO "AdminNotification" ("id", "entityType", "entityId", "kind", "title", "content", "dedupeKey", "createdAt")
    SELECT gen_random_uuid()::text, 'SAFETY_REPORT', r."id", 'SAFETY_REPORT', 'Safety report requires review',
      'Review the reported account or content through the safety records.', 'safety-report:' || r."id", r."createdAt"
    FROM "SafetyReport" r WHERE r."status" = 'OPEN'
      AND NOT EXISTS (SELECT 1 FROM "AdminNotification" n WHERE n."dedupeKey" = 'safety-report:' || r."id")
    ORDER BY r."createdAt" DESC LIMIT 100 ON CONFLICT ("dedupeKey") DO NOTHING;
