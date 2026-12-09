CREATE TABLE "DemoEntity" (
    "id" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DemoEntity_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DemoEntity_entityType_entityId_key"
ON "DemoEntity"("entityType", "entityId");

CREATE INDEX "DemoEntity_entityType_updatedAt_idx"
ON "DemoEntity"("entityType", "updatedAt");

CREATE TABLE "DemoEntityAccess" (
    "id" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DemoEntityAccess_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DemoEntityAccess_entityType_entityId_userId_key"
ON "DemoEntityAccess"("entityType", "entityId", "userId");

CREATE INDEX "DemoEntityAccess_userId_entityType_idx"
ON "DemoEntityAccess"("userId", "entityType");

ALTER TABLE "DemoEntityAccess"
ADD CONSTRAINT "DemoEntityAccess_entityType_entityId_fkey"
FOREIGN KEY ("entityType", "entityId")
REFERENCES "DemoEntity"("entityType", "entityId")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DemoEntityAccess"
ADD CONSTRAINT "DemoEntityAccess_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Notification" ADD COLUMN "bookingId" TEXT;
CREATE INDEX "Notification_bookingId_idx" ON "Notification"("bookingId");
ALTER TABLE "Notification" ADD COLUMN "demoComponentId" TEXT;
CREATE INDEX "Notification_demoComponentId_idx" ON "Notification"("demoComponentId");
ALTER TABLE "Notification"
ADD CONSTRAINT "Notification_bookingId_fkey"
FOREIGN KEY ("bookingId") REFERENCES "Booking"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
