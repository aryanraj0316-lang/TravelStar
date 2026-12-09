ALTER TABLE "ChatAttachment" ADD COLUMN "attachedAt" TIMESTAMP(3);
CREATE INDEX "Message_private_attachment_ref_idx" ON "Message" ("mediaUrl")
WHERE "mediaUrl" LIKE 'chat-private:%' AND LENGTH("mediaUrl") = 49;
UPDATE "ChatAttachment" AS asset SET "attachedAt" = asset."createdAt"
WHERE EXISTS (
  SELECT 1 FROM "Message" AS message
  WHERE message."mediaUrl" = 'chat-private:' || asset."id"
    AND message."mediaUrl" LIKE 'chat-private:%' AND LENGTH(message."mediaUrl") = 49
);
CREATE INDEX "ChatAttachment_attachedAt_createdAt_idx" ON "ChatAttachment" ("attachedAt", "createdAt");
