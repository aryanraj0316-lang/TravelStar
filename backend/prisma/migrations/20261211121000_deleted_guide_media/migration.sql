CREATE TABLE "DeletedGuideMedia" (
    "source" TEXT NOT NULL PRIMARY KEY,
    "eraseAfter" TIMESTAMP(3) NOT NULL,
    "erasedAt" TIMESTAMP(3)
);
CREATE INDEX "DeletedGuideMedia_erasedAt_eraseAfter_idx" ON "DeletedGuideMedia"("erasedAt", "eraseAfter");
