# Guide requests and retained administration

Organizer requests contain a fee offer and the trip date range. They start
PENDING. Only the selected, approved guide can accept or decline the current
revision. Acceptance reserves availability for the full trip range; the
timeline does not yet record authoritative per-stop arrival/departure dates.
The fee defaults to the listed daily rate times the stop's stay days and is
shown to both parties before consent. Acceptance does not collect payment.

Confirmed guide bookings and ACCEPTED assignments share a guide-row lock and
calendar check. Two overlapping requests cannot both be accepted. Work on
several stops of the same trip is treated as the same availability commitment.
Guide assignments do not create traveller seats. Confirmed guides receive
group-chat membership with a Guide label. This membership is marked separately
from paid traveller access and is checked on HTTP and socket operations. Cancellation,
coverage/identity invalidation or changed trip scope revokes guide-only access;
an independent traveller membership remains intact.
Only accepted assignments are shown as guides to ordinary trip viewers or
used for guide review eligibility and trip SOS audiences.

The guide workspace contains Profile and Organizer proposals only. Guides keep
the same normal account for booking and creating trips. Proposal chat uses the
existing private chat transport, linked to its proposal, trip and guide. Block
and Demo restrictions are rechecked for history, messages and realtime events. A guide can
submit a custom total fee against the exact proposal revision. The organizer must
accept that rate before confirmation; accepting a custom rate reserves availability
and adds group access atomically. A stale decision cannot accept a replaced rate.
Profile rates are unchanged by a custom proposal rate. Legacy package/booking data
and APIs are retained for compatibility; the workspace no longer presents the
package, earnings, reel, planning or broadcast dashboards.

Place matching uses canonical IDs with an explicit city alias catalog and
exact normalization for custom places. Geographic zones further constrain
named coverage. Coverage edits recheck future consent; loss of coverage
invalidates it, while adding unrelated service places preserves valid work. Current request
revisions, approval, dates and coverage are checked again on acceptance and
when assignments are displayed. Completed historical engagements are kept.
Legacy assignments start NEEDS_REVIEW, with a migration notice for upcoming
trips; they are not silently treated as consent.

Admin actions sit beside Demo controls. Permanent deletion has a three-step
review and refuses financial/history dependencies. Archive/restore and
suspend/restore use the same typed record confirmation, owner-password
verification and short-lived session-bound reviews. Archiving hides listings
and stops new work while preserving participant and admin history. Active
bookings/requests prevent archival. Restoration preserves existing privacy,
Demo restrictions and approval status.

Suspension reuses UserSafetyStatus, revokes refresh sessions and advances the
access-token version. HTTP, socket handshakes and socket packets enforce the
version and suspension status. Restoring an account requires a fresh sign-in;
old tokens do not become valid again. Financial records remain intact.

Assignment notifications carry a stored assignment ID. Listing, unread-count,
push and realtime authorization check the linked guide, user and trip, so a
Demo permission change cannot expose related activity through notifications.

Rollout requires migrations 20261210100000 through 20261210121000 before the
updated server serves traffic, plus the web build and compatible app OTA.
No new native dependencies are introduced. Guide-payment collection and guide
payout automation remain outside this workflow; existing traveller trip
payments and organizer payouts retain their existing behavior.
