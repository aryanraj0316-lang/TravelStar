-- Existing assignments never recorded guide consent. Preserve them as
-- NEEDS_REVIEW and notify both parties about upcoming engagements once.
INSERT INTO "Notification" ("id", "userId", "type", "title", "content", "time", "tripId", "guideAssignmentId")
SELECT gen_random_uuid()::text, r.recipient, 'TRIP'::"NotificationType",
  CASE WHEN r.recipient = r.guide_user THEN 'Guide request needs review' ELSE 'Guide assignment needs review' END,
  'Guide acceptance is now required. The organizer must send a fresh request with the dates and fee, and the guide must accept it. Existing records are retained.',
  'Just now', r.trip_id, r.assignment_id
FROM (
  SELECT a.id AS assignment_id, t."creatorId" AS recipient, g."userId" AS guide_user, t.id AS trip_id
  FROM "TripTimelineStopGuide" a JOIN "TripTimelineStop" s ON s.id = a."tripTimelineStopId"
  JOIN "Trip" t ON t.id = s."tripId" JOIN "GuideProfile" g ON g.id = a."guideProfileId"
  WHERE a.status = 'NEEDS_REVIEW' AND a."contextHash" = '' AND t."endDate" >= CURRENT_TIMESTAMP
  UNION
  SELECT a.id, g."userId", g."userId", t.id
  FROM "TripTimelineStopGuide" a JOIN "TripTimelineStop" s ON s.id = a."tripTimelineStopId"
  JOIN "Trip" t ON t.id = s."tripId" JOIN "GuideProfile" g ON g.id = a."guideProfileId"
  WHERE a.status = 'NEEDS_REVIEW' AND a."contextHash" = '' AND t."endDate" >= CURRENT_TIMESTAMP
) r
WHERE NOT EXISTS (SELECT 1 FROM "Notification" n WHERE n."guideAssignmentId" = r.assignment_id AND n."userId" = r.recipient);
