ALTER TABLE "Message" ADD COLUMN "paidJoinRequestId" TEXT;
CREATE UNIQUE INDEX "Message_paidJoinRequestId_key" ON "Message"("paidJoinRequestId");
ALTER TABLE "Message" ADD CONSTRAINT "Message_paidJoinRequestId_fkey"
  FOREIGN KEY ("paidJoinRequestId") REFERENCES "JoinRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
