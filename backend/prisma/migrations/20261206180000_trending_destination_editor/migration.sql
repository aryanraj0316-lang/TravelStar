ALTER TABLE "Destination" ADD COLUMN "trending" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "location" TEXT,
    ADD COLUMN "trendingOrder" INTEGER NOT NULL DEFAULT 100;
ALTER TABLE "Destination" ALTER COLUMN "trending" SET DEFAULT false;
WITH existing_order AS (
    SELECT "id", ROW_NUMBER() OVER (ORDER BY
        CASE WHEN lower("name") = 'kerala' THEN 0 ELSE 1 END,
        "rating" DESC, "rank", "id"
    ) AS position
    FROM "Destination"
)
UPDATE "Destination" AS destination
SET "trendingOrder" = existing_order.position
FROM existing_order
WHERE destination."id" = existing_order."id";
