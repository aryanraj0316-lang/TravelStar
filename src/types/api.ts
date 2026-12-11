// Response shapes for the endpoints apiService calls.
//
// These existed only as `any` before (70 of them in services/api.ts alone),
// which meant every screen consuming a response was unchecked: a renamed
// server field, a Decimal that arrives as a string rather than a number, or
// a null the client did not expect all typechecked fine and failed at
// runtime instead.
//
// This is the client half of §6.4's "one source for types across the
// boundary". It is hand-mirrored from the routes rather than generated,
// which is the same arrangement src/types/api-error-codes.ts already uses;
// generating both from the backend's zod schemas is the follow-up, and needs
// the monorepo tooling §6.4 flagged as absent.
//
// Money is a string everywhere it appears (docs/CONVENTIONS.md §3) because
// Postgres Decimal is serialised as one — format it with formatINR, never
// with arithmetic on a parsed float.
import type { Money } from '@/lib/money';

/** ISO 8601 UTC, per §0.2.3. Parse only through src/lib/datetime.ts. */
export type IsoDateTime = string;

// ── Auth ──────────────────────────────────────────────────────────────

export interface AuthUser {
  id: string;
  email: string;
  role: 'TOURIST' | 'GUIDE' | 'ORGANIZER' | 'ADMIN';
  name?: string;
}

export interface AuthResponse {
  user: AuthUser;
  token: string;
  refreshToken: string;
}

// ── Notifications ─────────────────────────────────────────────────────

export type NotificationCategory =
  | 'GUIDE_MESSAGE'
  | 'GUIDE_REVIEW'
  | 'JOIN_REQUEST'
  | 'JOIN_ACCEPTED'
  | 'CHAT_ADDED'
  /** A traveller's pre-join question, routed to the trip's organizer. */
  | 'TRIP_ENQUIRY'
  | 'PAYMENT_REQUIRED'
  | 'PAYMENT_SUCCESS'
  | 'HAZARD'
  | 'ANNOUNCEMENT'
  | 'SYSTEM';

export interface AdminNotificationTarget {
  entityType: 'GUIDE' | 'PAYMENT' | 'SAFETY_REPORT';
  entityId: string | null;
  targetUserId: string | null;
}
export interface AdminNotificationItem extends AdminNotificationTarget {
  id: string; guideProfileId: string | null; kind: string; title: string; content: string;
  applicantName: string; guideStatus: string | null; createdAt: string; readAt: string | null;
  context: string | null; amount: string | null; paymentMode: string | null; status: string;
  available: boolean; actionRequired: boolean;
}
export interface AdminNotificationPage {
  count: number; items: AdminNotificationItem[]; next: string | null; unreadGuideAlerts: number;
  attention: { guides: number; payouts: number; reports: number; total: number };
}

export interface AppNotification {
  id: string;
  /** null for a system-wide broadcast; unread is then computed per user. */
  userId: string | null;
  type: string;
  title: string;
  content: string;
  time: string;
  unread: boolean;
  chatRoomId?: string | null;
  tripId?: string | null;
  guideAssignmentId?: string | null;
  /** Set on PAYMENT_REQUIRED — the request the payment screen collects for. */
  joinRequestId?: string | null;
  category?: NotificationCategory | null;
  createdAt: IsoDateTime;
}

export interface NotificationPreferences {
  pushNotifications: boolean;
  pushTripUpdates: boolean;
  pushHazardAlerts: boolean;
  pushSeasonal: boolean;
}

// ── Hazard alerts ─────────────────────────────────────────────────────

export type AlertSeverity = 'CRITICAL' | 'WARNING' | 'ADVISORY';
export type AlertCategory =
  | 'FLOOD_RAIN'
  | 'LANDSLIDE'
  | 'CLOUDBURST'
  | 'TRAFFIC_RUSH'
  | 'CYCLONE'
  | 'EARTHQUAKE'
  | 'WILDFIRE';

export interface HazardAlert {
  id: string;
  severity: AlertSeverity;
  title: string;
  category: AlertCategory;
  location: string;
  time: string;
  desc: string;
  affectedRoute: string;
  precautions: string[];
  image: string;
  active: boolean;
  createdAt: IsoDateTime;
}

/** A hazard found near a specific trip's own route — GET /map/trips/:id/hazards. */
export interface TripRouteHazard {
  id: string;
  title: string;
  severity: AlertSeverity;
  category: AlertCategory;
  location: string;
  affectedRoute: string;
  desc: string;
  precautions: string[];
  distanceFromRouteKm: number;
}

/** One guide whose declared service zones cover part of a trip's route. */
export interface MatchedRouteGuide {
  guideProfileId: string;
  name: string;
  avatar: string | null;
  verifiedStatus: string;
  rating: number | null;
  reviewCount: number;
  languages: string[];
  dailyRate: Money;
  /** Timeline stop ids this guide's zones cover. */
  coveredStopIds: string[];
  coveredOrders: number[];
  coversEntireRoute: boolean;
  matchedZones: { zoneId: string; label: string; radiusKm: number; distanceKm: number }[];
}

/** GET /trips/:id/matching-guides — guides who actually work this route. */
export interface TripGuideMatches {
  waypoints: { stopId: string | null; order: number; city: string; latitude: number; longitude: number }[];
  /** Route cities that could not be placed, so the UI can say so rather
   *  than implying no guide covers them. */
  unplacedCities: string[];
  guides: MatchedRouteGuide[];
}

/** One published review of a guide. */
export interface GuideReview {
  id: string;
  rating: number;
  comment: string;
  reviewerName: string;
  reviewerAvatar: string | null;
  /** The trip this review is about, when it came from one. */
  tripName: string | null;
  createdAt: IsoDateTime;
}

/**
 * Something the caller could review this guide for. The client asks before
 * offering a review action, so nobody composes one only to be refused.
 */
export interface ReviewableEngagement {
  kind: 'BOOKING' | 'TRIP';
  id: string;
  label: string;
  concludedOn: IsoDateTime;
  alreadyReviewed: boolean;
}

/** A guide's declared operating area. */
export interface GuideServiceZone {
  id: string;
  guideProfileId: string;
  label: string;
  latitude: number;
  longitude: number;
  radiusKm: number;
}

/** "All Clear" → Trip-wise Analysis, for one trip. */
export interface TripHazardReport {
  tripId: string;
  tripName: string;
  clear: boolean;
  routeResolved: boolean;
  proximityThresholdKm: number;
  hazards: TripRouteHazard[];
}

// ── Destinations and weather ──────────────────────────────────────────

export interface Destination {
  id: string;
  name: string;
  tags: string;
  rating: number;
  image: string;
  rank: number;
  featured: boolean;
  location?: string | null;
}

export interface AdminTrendingDestination extends Destination {
  trending: boolean;
  trendingOrder: number;
  description: string;
  specialties: { icon: string; title: string; desc: string }[];
  updatedAt: string;
  demoMode: boolean;
  demoAuthorizedUserCount: number;
  demoUpdatedAt: string | null;
}

// Matches backend/prisma/schema.prisma's WeatherLocation model exactly —
// this used to describe a `city`/`temperature: number` shape that GET
// /weather (backend/src/api/routes/weather.ts) never actually returns.
export interface WeatherLocation {
  id: string;
  name: string;
  place: string;
  temp: string;
  condition: string;
  aqi: string;
  humidity: string;
  image: string;
}

// ── Stories and feed ──────────────────────────────────────────────────

export interface StoryViewerItem {
  userId: string;
  name: string;
  avatar: string | null;
  hasLiked: boolean;
  viewedAt: IsoDateTime;
}

export interface StoryInteractionsResponse {
  totalViews: number;
  totalLikes: number;
  /** The caller's own like state — resolved by user id server-side, which
   *  is what the heart on their screen reflects. */
  viewerHasLiked: boolean;
  /** Author-only. Empty for everyone else: a viewer list is the author's. */
  viewers: StoryViewerItem[];
}

export interface StoryPayload {
  title: string;
  content?: string;
  coverImg?: string;
  /** The uploaded asset from POST /stories/media-upload-url. For a video
   *  story this is the video and `coverImg` is the poster frame. */
  mediaUrl?: string;
  mediaType?: 'IMAGE' | 'VIDEO';
  location?: string;
  hasReel?: boolean;
}

// ── Trips: members, expenses, join requests ───────────────────────────

export interface TripMemberRow {
  isGuide?: boolean;
  id: string;
  /** null on a pending companion — they have no account yet. */
  userId: string | null;
  name: string;
  avatar: string;
  isCreator?: boolean;
  /** null for the organizer, who has no TripMember row. */
  checkedIn: boolean | null;
  roomAllocated: string | null;
  seatAllocated: string | null;
  /** Seats this one person booked, themselves included (Family Connect). */
  partySize?: number;
  /**
   * An extra seat from a party booking: a real, paid-for person who is
   * expected on the trip but has not joined yet. Shown on the roster as
   * "yet to join", and never counted as someone who is present.
   */
  isPendingCompanion?: boolean;
  /** Display name of the traveller whose booking this seat belongs to. */
  companionOf?: string | null;
}

export interface TripExpenseItem {
  id: string;
  description: string;
  amount: Money;
  category?: string | null;
  createdAt: IsoDateTime;
  paidById: string;
  paidByName: string;
  /** True for the payer and the organizer — the server decides, not the UI. */
  canDelete: boolean;
}

export interface TripExpenseBalance {
  userId: string;
  name: string;
  avatar: string;
  isOrganizer: boolean;
  paid: Money;
  share: Money;
  /** Positive means this member is owed; negative means they owe. */
  net: Money;
}

export interface TripExpenses {
  tripId: string;
  headCount: number;
  total: Money;
  yourShare: Money;
  yourNet: Money;
  /** The server names this `expenses`, not `items`. */
  expenses: TripExpenseItem[];
  balances: TripExpenseBalance[];
}

/**
 * The booking lifecycle (see backend schema.prisma JoinRequestStatus).
 * Paid trips: PAYMENT_PENDING → PAYMENT_COMPLETED (token issued, seat held)
 *   → ALLOCATION_PENDING (organizer verified) → CONFIRMED (Trip Pass + chat).
 * Free trips: PENDING → ALLOCATION_PENDING (approved) → CONFIRMED.
 */
export type JoinRequestStatus =
  | 'PENDING'
  | 'PAYMENT_PENDING'
  | 'PAYMENT_COMPLETED'
  | 'ALLOCATION_PENDING'
  | 'CONFIRMED'
  | 'REJECTED'
  | 'WAITLISTED'
  | 'CANCELLED'
  | 'REFUNDED';

/**
 * Maps the pre-migration status names a not-yet-updated server (or cached
 * data) can still send onto the current ones — AWAITING_PAYMENT became
 * PAYMENT_PENDING and APPROVED became CONFIRMED. Without this an old value
 * matched no booking state, so the booking panel fell through to "not
 * booked" and offered "Proceed to Payment" again for a booking that existed.
 */
export function normalizeJoinRequestStatus(status: string | null | undefined): JoinRequestStatus {
  if (status === 'AWAITING_PAYMENT') return 'PAYMENT_PENDING';
  if (status === 'APPROVED') return 'CONFIRMED';
  return (status ?? 'PENDING') as JoinRequestStatus;
}

/** Statuses in which the traveller holds seats on the trip. */
export const SEAT_HOLDING_STATUSES: readonly JoinRequestStatus[] = ['PAYMENT_COMPLETED', 'ALLOCATION_PENDING', 'CONFIRMED'];
/** Statuses that are a live booking (anything not closed). */
export const ACTIVE_BOOKING_STATUSES: readonly JoinRequestStatus[] = [
  'PENDING',
  'PAYMENT_PENDING',
  'PAYMENT_COMPLETED',
  'ALLOCATION_PENDING',
  'CONFIRMED',
];

export interface JoinRequestSummary {
  id: string;
  tripId: string;
  status: JoinRequestStatus;
  fromCity: string | null;
  toCity: string | null;
  adjustedPrice: Money | null;
  /** Family Connect Midway / day-range join — see docs/plan "Nearby, Family
   *  Connect, Guide-per-checkpoint, Chat & Seat fixes". */
  familyMemberCount: number;
  partySize: number;
  joiningDate: IsoDateTime | null;
  fromStopId: string | null;
  toStopId: string | null;
}

/** Flattened by GET /interactions/incoming-requests — not the raw row. */
export type TravellerGender = 'Male' | 'Female' | 'Other';
export type TravellerIdType = 'AADHAAR' | 'PASSPORT' | 'DRIVING_LICENCE' | 'VOTER_ID' | 'PAN';

/** One traveller on the details form filled in before payment. */
export interface TravellerDetails {
  fullName: string;
  age: number;
  gender: TravellerGender;
  /** Required for the person booking (the first entry), optional for others. */
  phone?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  idType: TravellerIdType;
  idNumber: string;
}

export interface IncomingJoinRequest {
  id: string;
  tripId: string;
  tripName: string;
  userId: string;
  applicantName: string;
  applicantAvatar: string;
  status: JoinRequestStatus;
  fromCity: string | null;
  toCity: string | null;
  adjustedPrice: Money | null;
  createdAt: IsoDateTime;
  familyMemberCount: number;
  partySize: number;
  joiningDate: IsoDateTime | null;
  fromStopId: string | null;
  toStopId: string | null;
  /** True once the organizer may see the details form (after payment). */
  detailsShared?: boolean;
  /** The details form, one entry per seat; null before payment or on older bookings. */
  travellerDetails?: TravellerDetails[] | null;
  /** Older servers only: the traveller's saved profile. */
  applicant?: {
    age: number | null;
    gender: string | null;
    city: string | null;
    state: string | null;
    country?: string | null;
    languages: string[];
    bio: string | null;
    interests: string[];
    travelStyle: string[];
    verifiedBadge: boolean;
    memberSince: IsoDateTime;
  };
  /** Phone, email and emergency contacts — sent the moment the traveller pays. */
  contact?: {
    phoneNumber: string | null;
    email?: string | null;
    emergencyContacts: { name: string; relation: string; phoneNumber: string }[];
  } | null;
}

/** GET /trips/:id/organizer-agreement. */
export interface OrganizerAgreementView {
  tripId: string;
  viewerRole: 'ORGANIZER' | 'MEMBER' | 'VISITOR';
  organizer: {
    id: string;
    name: string;
    avatarUrl: string | null;
    bio: string | null;
    age: number | null;
    gender: string | null;
    city: string | null;
    state: string | null;
    languages: string[];
    verifiedBadge: boolean;
    rating: number | null;
    memberSince: IsoDateTime;
    tripsHosted: number;
    /** Confirmed members and the organizer only. */
    phoneNumber: string | null;
  };
  /** Null for trips published before the code of conduct existed. */
  agreement: {
    termsVersion: string;
    clauses: { id: string; title: string; body: string }[];
    acceptedAt: IsoDateTime;
    organizerDrives: boolean;
    /** Masked (e.g. "MH12 •••• 2345") for everyone but the organizer. */
    drivingLicenceNumber: string | null;
    vehicleRegistrationNumber: string | null;
  } | null;
}

export interface TripItineraryDay {
  id: string;
  day: number;
  title: string;
  details: string;
}

// ── Chat ──────────────────────────────────────────────────────────────

export interface ChatRoomSummary {
  id: string;
  name: string;
  tripId: string | null;
  avatar: string;
  type: string;
  latestMessage: string;
  latestTime: string;
  unread: boolean;
  unreadCount: number;
  badge: string;
  lastMessageAt: IsoDateTime;
  /** This user's own per-room notification mute — see POST /chats/:id/mute. */
  muted: boolean;
  /** Set on a pre-join enquiry thread, so the inbox can label which trip
   *  it is about instead of showing a bare DM. */
  inquiryTripId?: string | null;
  inquiryTripName?: string | null;
  /** True only for the organizer's own side of that enquiry thread. */
  isMyOrganizerInquiry?: boolean;
}

/** One pre-join enquiry thread, as the trip organizer sees it. */
export interface TripInquiryThread {
  chatRoomId: string;
  user: { id: string | null; name: string; avatar: string | null };
  lastMessage: string | null;
  lastMessageAt: IsoDateTime;
  unreadCount: number;
  /** Whether this person has also requested a seat, and where that stands. */
  hasJoinRequest: boolean;
  joinRequestStatus: JoinRequestStatus | null;
}

/** WhatsApp-style per-message state, from the sender's point of view. */
export type MessageStatus = 'SENT' | 'DELIVERED' | 'SEEN';

/** Who has received and who has read one message (sender-only). */
export interface MessageAudienceEntry {
  userId: string;
  name: string;
  avatar: string | null;
  deliveredAt: IsoDateTime | null;
  readAt: IsoDateTime | null;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderRole: string;
  senderAvatar?: string | null;
  avatar?: string | null;
  content: string;
  timestamp: string;
  mediaType: 'NONE' | 'IMAGE' | 'VOICE' | 'LOCATION';
  mediaUrl?: string | null;
  /** Set only on the caller's own messages — ticks are the sender's view. */
  status?: MessageStatus | null;
  /** Set only when mediaType is 'LOCATION' — a shared pin's coordinates. */
  latitude?: number | null;
  longitude?: number | null;
  createdAt: IsoDateTime;
  isSystem?: boolean;
}

// GET /trips/nearby (docs/REMEDIATION.md §8.13) — a real Trip row plus the
// straight-line distance annotation the route adds. Kept as its own shape
// rather than `Trip & {...}`: AppContext's `Trip.budget` is typed `number`,
// but every Trip row's money crosses the wire as a string (see mapTrip in
// backend/src/api/routes/trips.ts) — this route's own field is typed
// correctly as `string` and left that way rather than propagating the
// `Trip` interface's pre-existing mismatch here too.
export interface NearbyTrip {
  id: string;
  name: string;
  creator: string;
  creatorId: string;
  cities: string[];
  startDate: string;
  endDate: string;
  budget: string;
  availableSeats: number;
  totalSeats: number;
  membersCount: number;
  meetingPoint: string;
  coverImage: string;
  category: string;
  guideIncluded: boolean;
  foodIncluded: boolean;
  hotelIncluded: boolean;
  cabIncluded: boolean;
  distanceKm: number | null;
  distanceIsApproximate: boolean;
  nearestCity: string | null;
}

// ── Uploads ───────────────────────────────────────────────────────────

export interface UploadUrlResponse {
  uploadUrl: string;
  publicUrl: string;
}

/** The image content types every upload endpoint accepts. */
export type UploadImageContentType = 'image/jpeg' | 'image/png' | 'image/webp';

// ── Guides ────────────────────────────────────────────────────────────

export type VerificationStatus = 'PENDING' | 'VERIFIED' | 'REJECTED';

export interface GuideProfile {
  demoVisibility?: { demoMode: boolean; authorizedUserCount: number };
  archivedAt?: string | null;
  expertisePlaceIds?: string[];
  identitySubmittedAt: string | null;
  id: string;
  userId: string;
  licenseNumber: string | null;
  licensePhotoUrl: string | null;
  licenseReviewStatus: 'NOT_PROVIDED' | 'PENDING' | 'APPROVED';
  experienceYears: number;
  expertisePlaces: string[];
  languagesSpoken: string[];
  hourlyRate: Money;
  dailyRate: Money;
  /** Only an admin action can set VERIFIED (§2.6). */
  verifiedStatus: VerificationStatus;
  /** Null until a real review exists — it used to default to 5.0. */
  rating: number | null;
  createdAt: IsoDateTime;
}

export interface GuideIdentityInput {
  documentType: 'AADHAAR' | 'PASSPORT' | 'DRIVING_LICENSE' | 'VOTER_ID';
  documentNumber: string;
  aadhaarMasked?: boolean;
  document: { contentType: 'image/jpeg' | 'image/png'; base64: string };
  portrait: { contentType: 'image/jpeg' | 'image/png'; base64: string };
  consent: true;
  consentVersion: 'guide-identity-full-number-2026-12-10';
}
export interface AdminGuideIdentity {
  /** Private review endpoint only; null for expired or legacy Aadhaar submissions. */
  documentNumber: string | null;
  revision: string;
  documentType: GuideIdentityInput['documentType'];
  numberLastFour: string;
  submittedAt: string;
  consentedAt: string;
  purgeAfter: string;
  reviewedAt: string | null;
  images: { document: string; portrait: string } | null;
}

export interface GuideEarnings {
  range: 'week' | 'month' | 'year';
  walletBalance: Money;
  totalEarnings: Money;
  completedTripsCount: number;
  /** Scoped to this guide — it used to be a global count (§5.7). */
  activeLeadsCount: number;
  /**
   * Pre-formatted server-side, same convention as WeatherLocation/
   * LiveWeather — `amtText` and `height` (0-110, a bar-chart percentage)
   * are ready to render as-is. This used to be typed `{label, value}[]`,
   * which don't exist on the real objects (`day`/`amt`/`height`/`amtText`)
   * — travel-guide.tsx's weekly chart read `c.value` as `undefined`
   * everywhere, so every bar's height/max computation went NaN.
   */
  chartData: { day: string; amt: number; height: number; amtText: string }[];
  hasActivity: boolean;
}

export interface GuidePackage {
  id: string;
  guideProfileId: string;
  title: string;
  description: string;
  price: Money;
  durationDays: number;
  citiesIncluded: string[];
  createdAt: IsoDateTime;
}

export type GuidePackageInput = Omit<GuidePackage, 'id' | 'guideProfileId' | 'createdAt'>;

export interface GuideReel {
  id: string;
  guideProfileId: string;
  videoUrl: string;
  thumbnailUrl: string | null;
  caption: string | null;
  viewsCount: number;
  likesCount: number;
  createdAt: IsoDateTime;
}

export interface GuideReelInput {
  videoUrl: string;
  thumbnailUrl?: string;
  caption?: string;
}

export interface GuideQuoteOnLead {
  id: string;
  amount: Money;
  status: QuoteStatus;
  message: string | null;
}

/**
 * A lead is a public trip going somewhere this guide lists as expertise —
 * a demand signal, not a person. It used to be built from JoinRequest rows
 * and carried the full name and photo of every traveller who had asked to
 * join a matching trip, none of whom had any relationship with the guide.
 */
export interface GuideLead {
  id: string;
  tripId: string;
  tripName: string;
  destination: string;
  cities: string[];
  groupSize: number;
  seatsFilled: number;
  interestedCount: number;
  durationDays: number;
  budget: Money;
  startDate: string;
  description: string | null;
  /** This guide's own standing bid, so the button reflects server truth. */
  quote: GuideQuoteOnLead | null;
}

export type QuoteStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED';

export interface GuideQuoteInput {
  tripId: string;
  amount: number;
  message?: string;
}

/** A quote as the guide who sent it sees it. */
export interface SentGuideQuote {
  id: string;
  tripId: string;
  tripName: string;
  destination: string;
  startDate: string;
  amount: Money;
  message: string | null;
  status: QuoteStatus;
}

/** A quote as the trip organizer who received it sees it. */
export interface ReceivedGuideQuote {
  id: string;
  guideProfileId: string;
  guideName: string | null;
  guideAvatar: string | null;
  guideVerifiedStatus: VerificationStatus;
  guideRating: number | null;
  guideReviewCount: number;
  guideExperienceYears: number;
  guideLanguages: string[];
  amount: Money;
  message: string | null;
  status: QuoteStatus;
  createdAt: IsoDateTime;
}

/**
 * A guide as a traveller browsing for one sees them. Every field is real or
 * explicitly absent: this row used to name any guide without a filled-in
 * profile "Verified Guide", score every unrated guide 5.0, and invent
 * languages and expertise the guide had never claimed.
 */
export interface PublicGuide {
  id: string;
  name: string | null;
  avatar: string | null;
  verifiedStatus: VerificationStatus;
  rating: number | null;
  reviewCount: number;
  languages: string[];
  dailyRate: Money;
  hourlyRate: Money;
  expertise: string[];
  experienceYears: number;
}
export interface GuideAssignment { id: string; revision: string; status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'CANCELLED' | 'NEEDS_REVIEW'; amount: string; customAmount: string | null; chatRoomId: string | null; city: string; note: string | null; trip: { id: string; name: string; startDate: string; endDate: string; creatorId: string } }

// ── Guide bookings ─────────────────────────────────────────────────
// v1 has no payment provider, so a booking is a request the guide accepts
// or declines. paymentStatus stays PENDING throughout; nothing claims money
// moved.

export type BookingStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'COMPLETED';

export interface GuideBooking {
  id: string;
  userId: string;
  guideProfileId: string | null;
  travelDate: string;
  bookingDate: IsoDateTime;
  amount: Money;
  status: BookingStatus;
  paymentStatus: string;
}

export interface MyGuideBooking extends GuideBooking {
  guideName: string;
}

export interface IncomingGuideBooking extends GuideBooking {
  travellerName: string;
  travellerAvatar: string | null;
}

export interface CreateBookingInput {
  packageId: string;
  travelDate: string;
}

export interface LiveLocation {
  id: string;
  userId: string;
  latitude: number;
  longitude: number;
  updatedAt: IsoDateTime;
}

export interface ActiveGuidingBooking {
  bookingId: string;
  targetId: string;
  amount: Money;
}

/** GET /guides/:id/live-status — NOT a LiveLocation itself; POST to the same
 * path returns the bare LiveLocation row (see updateGuideLiveStatus). */
export interface GuideLiveStatus {
  location: LiveLocation | null;
  activeGuiding: ActiveGuidingBooking | null;
}

// ── Safety ────────────────────────────────────────────────────────────

export interface EmergencyContact {
  id: string;
  userId: string;
  name: string;
  relation: string;
  phoneNumber: string;
}

// ── Feed ──────────────────────────────────────────────────────────────

export interface FeedItem {
  id: string;
  sourceType: 'STORY' | 'REEL';
  userId?: string | null;
  /** A reel with no caption has no title. */
  title: string | null;
  content: string;
  coverImg?: string | null;
  /** Set on REEL items — the reel's video asset. */
  videoUrl?: string | null;
  /** Set on STORY items — the uploaded asset, which may itself be a video
   *  (mediaType 'VIDEO', with coverImg as the poster frame). */
  mediaUrl?: string | null;
  mediaType?: 'IMAGE' | 'VIDEO';
  /** Null when the author has not filled in a profile name. */
  authorName: string | null;
  authorAvatar?: string | null;
  location?: string | null;
  likesCount: number;
  createdAt: IsoDateTime;
}

export interface FeedPage {
  items: FeedItem[];
  nextCursor: string | null;
}

// ── Weather (live lookup) ─────────────────────────────────────────────

// GET /weather/live (backend/src/api/routes/weather.ts) — every field below
// is already display-formatted server-side (`temp: "24°C"`, `humidity:
// "60%"`, `windSpeed: "12 km/h"`), matching WeatherLocation's convention.
// This used to be typed as raw numbers under different field names
// (`temperature`, no string units), which meant the one consumer
// (travel-guide.tsx's live-weather tab) always fell back to its "—"
// placeholder for temperature and appended a second " km/h" onto the
// wind speed string it did read correctly by accident.
export interface LiveWeather {
  latitude: number;
  longitude: number;
  temp: string;
  condition: string;
  humidity: string;
  windSpeed: string;
  fetchedAt: IsoDateTime;
}

// GET /weather/trending — live weather + air quality for this app's
// curated Destination catalogue (the same rows the Trending Destinations
// carousel reads, ordered the same way). There is no reliable free API for
// "trending this season", so this reuses that one real, non-fabricated
// definition of "trending places" rather than a second, invented one. A
// destination the server could not get a live reading for is left out of
// the array entirely — never sent with a placeholder value — so `aqi` is
// the only field that can legitimately be null (air quality is a second,
// independent upstream call and can fail on its own without failing the
// whole entry).
export interface TrendingWeatherDestination {
  id: string;
  name: string;
  tags: string;
  image: string;
  temp: string;
  condition: string;
  humidity: string;
  windSpeed: string;
  aqi: string | null;
}

/** Endpoints whose only job is to succeed; the body carries a message. */
export interface MessageResponse {
  message: string;
}

// ── Trip Payments ─────────────────────────────────────────────────────────

export type TripPaymentOrderStatus = 'CREATED' | 'PENDING' | 'CAPTURED' | 'FAILED' | 'REFUNDED' | 'PARTIALLY_REFUNDED';

export interface TripPaymentOrder {
  id: string;
  joinRequestId: string;
  userId: string;
  amount: Money;
  status: TripPaymentOrderStatus;
  gateway: string;
  razorpayOrderId: string | null;
  walletDebit: Money | null;
  gatewayDebit: Money | null;
  /** 5% platform fee / 95% organizer share of `amount`. */
  platformFee?: Money | null;
  organizerAmount?: Money | null;
  /** Issued once payment is captured, e.g. "TST-8F92A1". */
  verificationToken?: string | null;
  tripId?: string;
  partySize?: number;
  tripName?: string;
  joinRequestStatus?: JoinRequestStatus;
  walletBalance?: Money;
  /** False until the traveller details form is filled in; payment needs it. */
  travellerDetailsSubmitted?: boolean;
  /** False once live payments are on: the "Skip payment (testing)" button is hidden. */
  testPaymentsAllowed?: boolean;
}

export interface InitiatePaymentResult {
  orderId: string;
  amount: Money;
  currency: string;
  keyId?: string;
}

/**
 * The result of any successful payment (Razorpay, wallet or the test
 * bypass). The traveller now holds a seat and a verification token; they
 * are NOT a member yet — chatRoomId stays null until the organizer
 * allocates them.
 */
export interface VerifyPaymentResult {
  joinRequestId: string;
  verificationToken: string;
  amount: Money;
  status: 'PAYMENT_COMPLETED';
  chatRoomId: null;
}

export type DirectPayResult = VerifyPaymentResult;

/**
 * One captured trip payment, from the point of view of whoever is asking:
 * 'PAID' is money this user sent as a traveller, 'RECEIVED' is money their
 * own trip took in. Kept permanently — these are read straight off the
 * captured payment order.
 */
export interface TripReceipt {
  id: string;
  /** Short human-quotable code, e.g. "A1B2C3D4". */
  reference: string;
  direction: 'PAID' | 'RECEIVED';
  amount: Money;
  gateway: string;
  seats: number;
  paidAt: IsoDateTime;
  tripId: string;
  tripName: string;
  tripStartDate: IsoDateTime;
  tripCities: string[];
  counterpartyName: string;
  counterpartyRole: 'Organizer' | 'Traveller';
  platformFee: Money | null;
  organizerAmount: Money | null;
  verificationToken: string | null;
  status: TripPaymentOrderStatus;
  refundedAmount: Money | null;
  refundedAt: IsoDateTime | null;
  bookingStatus: JoinRequestStatus;
}

// ── Bookings: allocation, Trip Pass, cancellation ─────────────────────

/** One day/checkpoint assignment on a traveller's Trip Pass. */
export interface TripAllocation {
  id?: string;
  tripTimelineStopId?: string;
  dayNumber: number;
  checkpointName: string;
  hotelName: string | null;
  roomNumber: string | null;
  transitType: string | null;
  vehicleNumber: string | null;
  seatNumber: string | null;
  assemblyTime: string | null;
  notes: string | null;
}

export type RefundTier = 'FULL_LESS_FEE' | 'HALF' | 'NONE';

/** GET /trips/:tripId/my-booking — the traveller's own booking / Trip Pass. */
export interface MyBooking {
  /** The traveller details form filled in before payment (null on older bookings). */
  travellerDetails?: TravellerDetails[] | null;
  joinRequestId: string;
  status: JoinRequestStatus;
  partySize: number;
  trip: { id: string; name: string; startDate: IsoDateTime; endDate: IsoDateTime; meetingPoint: string };
  payment: {
    amount: Money;
    platformFee: Money | null;
    organizerAmount: Money | null;
    status: TripPaymentOrderStatus;
    gateway: string;
    verificationToken: string | null;
    paidAt: IsoDateTime | null;
    refundedAmount: Money | null;
  } | null;
  amountDue: Money | null;
  bookingReferenceToken: string | null;
  allocations: TripAllocation[];
  chatRoomId: string | null;
  cancellation: { tier: RefundTier; refundPercent: number; refundAmount: Money; hoursBeforeStart: number };
}

/** One traveller awaiting the organizer's allocation. */
export interface PendingAllocationTraveller {
  /** The traveller details form filled in before payment (null on older bookings). */
  travellerDetails?: TravellerDetails[] | null;
  joinRequestId: string;
  userId: string;
  name: string;
  avatarUrl: string | null;
  status: JoinRequestStatus;
  partySize: number;
  fromCity: string | null;
  toCity: string | null;
  verificationToken: string | null;
  requiresToken: boolean;
  awaitingPayoutReceipt?: boolean;
  tokenVerified: boolean;
  amountPaid: Money | null;
  organizerAmount: Money | null;
  paidAt: IsoDateTime | null;
}

/** GET /trips/:tripId/pending-allocations (organizer only). */
export interface PendingAllocations {
  trip: { id: string; name: string; startDate: IsoDateTime };
  stops: { id: string; order: number; city: string; stayDays: number; transitMode: string | null }[];
  itineraryDays: { day: number; title: string }[];
  travellers: PendingAllocationTraveller[];
}

export interface AllocationSubmission {
  tripTimelineStopId?: string;
  dayNumber: number;
  checkpointName: string;
  hotelName: string;
  roomNumber: string;
  transitType: string;
  vehicleNumber: string;
  seatNumber: string;
  assemblyTime?: string;
  notes?: string;
}

export interface CancelBookingResult {
  ok: true;
  status: 'CANCELLED' | 'REFUNDED';
  refundAmount: Money;
  tier: RefundTier;
  seatsReleased: boolean;
}

// ── Organizer payouts (Razorpay Route) ─────────────────────────────────────

/** GET /payouts/account — the organizer's linked bank (masked). */
export interface PayoutAccount {
  legalName: string;
  panMasked: string;
  beneficiaryName: string;
  bankAccountLast4: string;
  ifsc: string;
  /** Razorpay Route activation, e.g. activated / under_review / needs_clarification. */
  activationStatus: string;
  /** Bank account check: pending / verified / failed. */
  bankVerification: string;
  linkedAt: IsoDateTime;
}

export interface PayoutAccountInput {
  legalName: string;
  pan: string;
  email: string;
  phone: string;
  beneficiaryName: string;
  accountNumber: string;
  ifsc: string;
}

export type PayoutState =
  | 'AWAITING_CONFIRMATION'
  | 'AWAITING_ACCOUNT'
  | 'PROCESSING'
  | 'ON_HOLD'
  | 'RELEASED'
  | 'REVERSED'
  | 'PARTIALLY_REVERSED'
  | 'FAILED'
  | 'MANUAL'
  | 'NOT_APPLICABLE'
  | 'REFUNDED';

export interface PayoutItem {
  orderId: string;
  tripId: string;
  tripName: string;
  travellerName: string;
  seats: number;
  amountPaid: Money;
  yourShare: Money;
  reversed: Money;
  net: Money;
  state: PayoutState;
  releaseOn: IsoDateTime | null;
  paidAt: IsoDateTime;
  error: string | null;
}

/** GET /payouts/earnings */
export interface PayoutEarnings {
  totals: {
    onHold: Money;
    released: Money;
    awaitingAccount: Money;
    awaitingConfirmation: Money;
    reversed: Money;
    manual: Money;
  };
  items: PayoutItem[];
}
