ALTER TABLE "TripPaymentOrder"
    ADD COLUMN "paymentMode" TEXT,
    ADD COLUMN "capturedAt" TIMESTAMP(3),
    ADD COLUMN "settlementReference" TEXT,
    ADD COLUMN "settlementAmount" DECIMAL(12,2),
    ADD COLUMN "settledAt" TIMESTAMP(3),
    ADD COLUMN "settlementRecordedAt" TIMESTAMP(3),
    ADD COLUMN "settlementRecordedBy" TEXT;
