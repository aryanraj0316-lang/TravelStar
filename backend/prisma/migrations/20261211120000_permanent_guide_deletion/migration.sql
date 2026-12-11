CREATE TABLE "DeletedGuideBookingLedger" (
    "bookingId" TEXT NOT NULL PRIMARY KEY,
    "guideProfileId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "paymentStatus" "PaymentStatus" NOT NULL,
    "bookedAt" TIMESTAMP(3) NOT NULL,
    "payments" JSONB NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE "Notification" ADD COLUMN "guideProfileId" TEXT;
CREATE INDEX "Notification_guideProfileId_idx" ON "Notification"("guideProfileId");
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_guideProfileId_fkey"
    FOREIGN KEY ("guideProfileId") REFERENCES "GuideProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
