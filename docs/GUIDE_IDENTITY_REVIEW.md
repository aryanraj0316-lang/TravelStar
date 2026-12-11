# Private guide identity review

New guide applications require a government-ID image, a separate recent
portrait, ID details and explicit consent. The professional guide licence
remains optional; a supplied licence still needs independent approval.

New Aadhaar applications require the full 12-digit number and an applicant
confirmation that the first eight digits are masked in the uploaded image.
Passport, driving licence and voter ID are alternatives. Image masking, document
authenticity and the portrait/ID correspondence require manual admin review.
This is not UIDAI authentication, OCR, liveness detection or automatic face
matching. The interface does not claim those capabilities.

## Storage and access

Documents are AES-256-GCM encrypted with random nonces and an applicant-bound
key in `GuideIdentityVerification`. No public upload URLs or object-store
links are used. The ordinary GuideProfile record contains only a submission
timestamp; document bytes and full non-Aadhaar ID numbers are never returned by
public listing or profile endpoints. Full numbers are stored only inside the encrypted payload and returned only by
the applicant or authorized admin private no-store identity endpoints. They expire
and are purged with the encrypted images. Lists retain only the last four digits.
Legacy last-four-only submissions remain readable without changing approval;
new submissions require the updated explicit full-number consent.

Set a stable server-only `GUIDE_IDENTITY_ENCRYPTION_KEY` (at least 32 characters)
before accepting production documents. The service falls back to the existing
traveller encryption key, then the JWT secret, with domain and applicant key
separation. Changing the selected key after documents are stored requires a
controlled re-encryption/migration; otherwise review fails closed.

Own-document reads use authenticated `GET /guides/identity`. Administrative
reads use the isolated admin portal under
`/payouts/admin/guides/:guideId/identity`. Both return `no-store` responses.
Only the configured owner/admin may review documents. Administrative document
views and decisions create audit entries without image/ID contents.

Large application bodies are authenticated before parsing, limited to 9 MB,
and limited to two in-flight document requests. Images must be JPEG/PNG, under
3 MB each, and no larger than 4096 pixels per side / 12 million total pixels.
Public credential URLs, unsupported files, invalid encodings, oversized images,
and repeated ID images as portraits are rejected. The Aadhaar number is supplied
separately; its uploaded photograph must remain masked.

## Review and replacement

An admin must open both images and explicitly confirm review before guide
approval. The request carries the current random submission revision. Old
revisions cannot approve or reject replaced documents. A rejected document's
encrypted images are removed immediately and the applicant can resubmit.
Resubmission revokes guide approval and creates a fresh revision atomically.

New booking/assignment/quote acceptance shares the guide row lock used by
submission and approval. Pending or replaced identity documents cannot gain
guide access through direct API requests. Existing verified guides with no
identity submission must submit documents and be reviewed before guide tools
or new guide engagements are available. Existing trip/booking records are
preserved; cancellation/completion of existing engagements remains possible.

Image access expires 90 days after an unreviewed submission or 30 days after
approval. Hourly privacy maintenance clears the expired encrypted payload,
retaining consent and review metadata. Expired documents cannot be newly
approved. Deleting the guide/account cascades to the private identity record.
Backup retention and copies downloaded by authorized recipients remain separate.

The applicant draft is kept in component memory only, discarded after submission
and remounted on account changes. Admin images are not put in the persisted
query cache; closing the review clears them and ignores late responses.

## Database and verification

Migrations: `20261210090000_private_guide_identity` and
`20261210093000_guide_identity_consent`. They add the private table, a nullable
guide submission marker and an internal consent category without assigning
approval to old records. Each submission atomically appends a consent record;
replacing documents does not overwrite earlier consent history.
It must be applied together with the updated guide form and admin portal.

Security tests: `guide-identity.test.ts` and `guide-identity-e2e.test.ts`, using
synthetic images only. Database tests refuse any database except the isolated
local service on port 55439 or the guarded CI test database. Existing guide
fixtures explicitly supply the new required fields; tests still verify that
client-supplied approval is ignored and pending applications cannot use tools.

## Application feedback and review notifications

The guide portal uses one place-search input and keeps Organizer proposals and
Profile and verification beside each other on mobile and desktop. Known form
errors identify missing consent, identity images, portrait or invalid fields
before submitting. Unknown failures retain the safe generic error handling.

Migrations `20261211090000_guide_review_notifications` and
`20261211091000_existing_guide_review_notices` add a private owner-portal inbox
and seed notices for existing pending applications and reviewed applicants.
Application and replacement transactions save both the applicant acknowledgment
and a deduplicated admin alert. Review decisions save applicant notifications
in the same transaction and mark the corresponding admin alerts read.

The owner inbox uses authenticated `/payouts/admin/notifications` and
`/payouts/admin/notifications/read` endpoints. It includes applicant names and
review status, never identity document contents or numbers. Ordinary application
accounts cannot read or manage this inbox. Read updates name explicit IDs so
concurrent incoming applications remain unread.

Applicant notifications open My guide profile. Socket updates and focused
15-second polling refresh approval status without replacing unsaved profile
edits; persisted notifications remain available if live delivery fails. Push
delivery depends on device registration, user preferences and Expo availability.
Approval preserves Demo restrictions and never makes a restricted guide public.

Additional coverage: `guide-form-validation.test.ts` and
`guide-review-notifications-e2e.test.ts`, plus mocked desktop/mobile browser
checks for the single place input, consent failure, horizontal tabs, status
refresh, owner inbox and review navigation.
