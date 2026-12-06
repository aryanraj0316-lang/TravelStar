ALTER TABLE "User" ADD COLUMN "organizerUpiId" TEXT;

UPDATE "User" AS organizer
SET "organizerUpiId" = existing.upi_id
FROM (
    SELECT "creatorId", MIN("payoutUpiId") AS upi_id
    FROM "Trip"
    WHERE "payoutUpiId" IS NOT NULL
    GROUP BY "creatorId"
    HAVING COUNT(DISTINCT "payoutUpiId") = 1
) AS existing
WHERE organizer.id = existing."creatorId";

UPDATE "Trip" AS trip
SET "payoutUpiId" = organizer."organizerUpiId"
FROM "User" AS organizer
WHERE trip."creatorId" = organizer.id
  AND trip."payoutUpiId" IS NULL
  AND organizer."organizerUpiId" IS NOT NULL;
