ALTER TABLE "Trip" ADD COLUMN "payoutUpiId" TEXT;
ALTER TABLE "TripPaymentOrder"
    ADD COLUMN "payoutUpiId" TEXT,
    ADD COLUMN "payoutClaimedBy" TEXT,
    ADD COLUMN "payoutReference" TEXT,
    ADD COLUMN "payoutSentAt" TIMESTAMP(3),
    ADD COLUMN "payoutReceivedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "TripPaymentOrder_payoutReference_key" ON "TripPaymentOrder"("payoutReference");
