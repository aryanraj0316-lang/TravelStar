import type { OrganizerAgreementInput } from '@/lib/organizer-terms';
import { secureStorage } from './secureStorage';
import { eventBus } from './event-bus';
import { logger } from '@/lib/logger';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import type { DestinationDetail, Guide, MyTripBooking, SOSAlert, Story, Trip, UserProfile } from '../store/AppContext';
import { ApiErrorCode } from '@/types/api-error-codes';
import type {
  EmergencyContact,
  FeedItem,
  FeedPage,
  GuideEarnings,
  GuideLead,
  GuideQuoteInput,
  SentGuideQuote,
  ReceivedGuideQuote,
  QuoteStatus,
  PublicGuide,
  GuideBooking,
  MyGuideBooking,
  IncomingGuideBooking,
  CreateBookingInput,
  BookingStatus,
  GuidePackage,
  GuidePackageInput,
  GuideProfile,
  GuideReel,
  GuideReelInput,
  LiveLocation,
  LiveWeather,
  MessageResponse,
  NearbyTrip,
  GuideLiveStatus,
  AppNotification,
  AuthResponse,
  ChatMessage,
  ChatRoomSummary,
  Destination,
  HazardAlert,
  TripHazardReport,
  TripGuideMatches,
  GuideServiceZone,
  GuideReview,
  MessageAudienceEntry,
  TripInquiryThread,
  ReviewableEngagement,
  IncomingJoinRequest,
  OrganizerAgreementView,
  JoinRequestSummary,
  StoryPayload,
  StoryInteractionsResponse,
  TrendingWeatherDestination,
  TripExpenses,
  TripMemberRow,
  UploadImageContentType,
  UploadUrlResponse,
  WeatherLocation,
  TripPaymentOrder,
  InitiatePaymentResult,
  VerifyPaymentResult,
  TripReceipt,
  MyBooking,
  PendingAllocations,
  AllocationSubmission,
  CancelBookingResult,
  TravellerDetails,
  PayoutAccount,
  PayoutAccountInput,
  PayoutEarnings,
} from '@/types/api';
import { normalizeJoinRequestStatus } from '@/types/api';

// Request-ID / idempotency-key generation only needs uniqueness, not
// cryptographic randomness, so this avoids pulling in expo-crypto for one
// call site. `crypto.randomUUID` is available in Hermes (RN 0.74+) and every
// modern browser; the fallback covers any environment where it isn't.
function generateRequestId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// EXPO_PUBLIC_API_URL is baked in at build time per EAS build profile (see
// eas.json — development/preview/production each point at a different
// backend). This is required for any standalone/TestFlight/Play build:
// `Constants.expoConfig?.hostUri` only exists under the Expo dev server, so a
// release build that relied on it (as this app previously did) sent every
// request to the Android emulator loopback address for every real user
// (docs/REMEDIATION.md §6.1). The dev-server host-sniffing fallback below is
// kept ONLY behind __DEV__, as a convenience for local development.
function resolveApiBaseUrl(): string {
  const configured = process.env.EXPO_PUBLIC_API_URL;
  if (configured) return configured;

  if (__DEV__) {
    if (Platform.OS === 'web') return 'http://localhost:5000';
    const host = Constants.expoConfig?.hostUri?.split(':')[0];
    if (host && host !== 'localhost' && host !== '127.0.0.1') {
      return `http://${host}:5000`;
    }
    return Platform.OS === 'android' ? 'http://10.0.2.2:5000' : 'http://localhost:5000';
  }

  // No EXPO_PUBLIC_API_URL baked into a non-dev build is a packaging bug, not
  // a runtime condition to silently paper over — every request would
  // otherwise go to whatever the dev fallback resolves to.
  throw new Error(
    'EXPO_PUBLIC_API_URL is not set. This build was not configured with an API endpoint — see eas.json build profiles.',
  );
}

export const getHostUrl = resolveApiBaseUrl;
const getApiBaseUrl = () => `${resolveApiBaseUrl()}/api/v1`;

/**
 * Thrown by every failed request(). Never returns null to signal failure —
 * see docs/REMEDIATION.md §0.2.1 / §6.2. Carries the server's error code
 * when the server responded (even with a non-2xx status); falls back to a
 * client-side code (NETWORK_ERROR, TIMEOUT) when the request never
 * completed at all.
 */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number | null;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(code: ApiErrorCode, message: string, statusCode: number | null, details?: unknown, requestId?: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
    this.requestId = requestId;
  }
}

const DEFAULT_TIMEOUT_MS = 10000;
const RETRYABLE_METHODS = new Set(['GET', 'HEAD']);

const ACCESS_TOKEN_KEY = 'accessToken';
const REFRESH_TOKEN_KEY = 'refreshToken';

/** Single place every screen/context goes through to persist or clear tokens. */
export async function setTokens(accessToken: string, refreshToken: string): Promise<void> {
  await secureStorage.setItem(ACCESS_TOKEN_KEY, accessToken);
  await secureStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
}

export async function clearTokens(): Promise<void> {
  await secureStorage.removeItem(ACCESS_TOKEN_KEY);
  await secureStorage.removeItem(REFRESH_TOKEN_KEY);
}

export async function getRefreshToken(): Promise<string | null> {
  return secureStorage.getItem(REFRESH_TOKEN_KEY);
}

// Concurrent 401s must share one refresh attempt: the refresh token rotates
// on use, so two independent refresh calls racing each other would have the
// second one present an already-dead token and trip reuse detection,
// revoking the whole session over what was really just a timing accident.
// `rejected` means the server refused the refresh token itself (expired,
// revoked, reused) — the session is truly over. `transient` means the server
// couldn't be reached or answered 5xx (offline, Render cold start); the
// session is still valid and must NOT be thrown away, or users get signed out
// just for opening the app on a bad connection.
export type RefreshOutcome = { token: string } | { rejected: true } | { transient: true };

let refreshInFlight: Promise<RefreshOutcome> | null = null;

// Exported so socket.ts can trigger the same refresh on a socket auth
// failure — the socket may be the first thing to notice an expired token
// (e.g. the user is idle in a chat with no REST calls firing), in which
// case nothing else would ever refresh it.
export async function refreshAccessToken(): Promise<string | null> {
  const outcome = await refreshSession();
  return 'token' in outcome ? outcome.token : null;
}

export async function refreshSession(): Promise<RefreshOutcome> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async (): Promise<RefreshOutcome> => {
    const refreshToken = await secureStorage.getItem(REFRESH_TOKEN_KEY);
    if (!refreshToken) return { rejected: true };

    try {
      const res = await fetch(`${getApiBaseUrl()}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      if (res.status >= 500 || res.status === 429) return { transient: true };
      if (!res.ok) return { rejected: true };

      const json = await res.json();
      const token = json?.data?.token;
      const nextRefreshToken = json?.data?.refreshToken;
      if (!token || !nextRefreshToken) return { transient: true };

      await setTokens(token, nextRefreshToken);
      return { token: token as string };
    } catch (e) {
      logger.warn('[API] Token refresh failed:', e);
      return { transient: true };
    }
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

/**
 * What POST /safety/sos answers with. `message` and `reach` describe who was
 * *actually* reached — the screen shows the server's own wording rather than
 * a fixed line, because the audience now depends on the user's SOS reach
 * setting and on who was really found nearby.
 */
export interface SosTriggerResult {
  id: string;
  alertId: string;
  latitude: number;
  longitude: number;
  notifiedCount: number;
  reach: { mode: 'TRIP_GROUP' | 'NEARBY'; radiusKm: number; nearbyCount: number };
  message: string;
}

// Real map data (docs/REMEDIATION.md §8.8).
export interface MapPin {
  id: string;
  type: 'GUIDE' | 'GROUP' | 'TOURIST' | 'ATTRACTION';
  name: string;
  latitude: number;
  longitude: number;
  detail: string;
  tripId?: string;
}

export interface MapHazard {
  id: string;
  title: string;
  severity: 'CRITICAL' | 'WARNING' | 'ADVISORY';
  category: string;
  location: string;
  affectedRoute: string;
  /** Null when the alert's free-text location could not be placed. */
  latitude: number | null;
  longitude: number | null;
}

/** How a group travels between two consecutive stops. */
export type TransitMode = 'CAB' | 'TRAIN' | 'FLIGHT' | 'BUS';

/**
 * One stop on a trip's route, as the organizer built it on the create
 * screen's Timeline tab.
 *
 * `transitTimeMinutes`/`transitMode` describe the leg travelled to REACH
 * this stop, so both are null on the first one. Everything is null when the
 * trip predates the Timeline tab being wired to the backend — the UI shows
 * the stop without stay/transit detail rather than inventing any.
 */
export interface TripTimelineStopGuide {
  userId?: string;
  customAmount?: string | null;
  revision?: string;
  assignmentId?: string;
  status?: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'CANCELLED' | 'NEEDS_REVIEW';
  amount?: string;
  guideProfileId: string;
  name: string;
  note: string | null;
}

export interface TripTimelineStop {
  placeId?: string | null;
  /** Checkpoint id — anchors Family Connect Midway's stop picker, the
   *  join-request fromStopId/toStopId pair, and per-checkpoint guide
   *  assignment. This stop IS the "checkpoint" throughout the app. */
  id: string;
  order: number;
  city: string;
  stayDays: number | null;
  transitTimeMinutes: number | null;
  transitMode: TransitMode | null;
  activities: string;
  latitude: number | null;
  longitude: number | null;
  assignedGuides: TripTimelineStopGuide[];
}

export interface TripChecklistItem {
  id: string;
  order: number;
  label: string;
}

/** A destination the signed-in user has bookmarked. */
export interface SavedDestination {
  id: string;
  name: string;
  tags: string;
  rating: number;
  image: string;
  savedAt: string;
}

/**
 * A trip plus the detail only `GET /trips/:id` returns. Everything here is
 * public: it is what someone weighing up whether to join gets to read.
 */
export interface TripDetail extends Trip {
  description: string;
  timeline: TripTimelineStop[];
  checklist: TripChecklistItem[];
}

/**
 * The create-trip request body.
 *
 * Deliberately not `Partial<Trip>`: the client must not send an `id` (the
 * database generates it — CONVENTIONS.md §5), and `Partial<Trip>` let the
 * create screen ship `trip-${Date.now()}`, which the server rejected as a
 * non-UUID. Every "Create Trip" tap failed with a 400 until this became an
 * explicit input type that has no `id` field to fill in.
 */
export interface ManualPayout {
  id: string;
  tripId: string;
  tripName: string;
  amount: string;
  upiId: string;
  paymentId: string | null;
  source: string;
  reference: string | null;
  claimedByMe: boolean;
  claimed: boolean;
  sent: boolean;
  received: boolean;
  canConfirm: boolean;
  awaitingAllocation: boolean;
  reconciliationAmount: string;
  partiallyRefunded: boolean;
}

export type ManualPayoutAction =
  | { action: 'claim' | 'release' | 'received' }
  | { action: 'sent'; reference: string };


export type PaymentAdminFilter = 'ALL' | 'NEW' | 'OPEN_PAYOUTS' | 'SENT' | 'RECEIVED' | 'REFUNDED' | 'UNCAPTURED';

export type DemoEntityType = 'TRIP' | 'USER' | 'GUIDE' | 'TRIP_BOOKING' | 'GUIDE_BOOKING' | 'DESTINATION' | 'STORY' | 'APP_COMPONENT';
export type AdminDeletionType = Exclude<DemoEntityType, 'APP_COMPONENT'>;
export type AdminDeletionPreview = { entityType: AdminDeletionType; entityId: string; title: string; impact: string[]; blockers: string[]; canDelete: boolean; confirmation: string; ticket: string | null; actionLabel?: string };
export interface DemoUserOption { id: string; name: string; email: string | null; phoneNumber: string | null; avatarUrl: string | null }
export interface AdminDemoAccess {
  entityType: DemoEntityType; entityId: string; demoMode: boolean; updatedAt: string | null; users: DemoUserOption[];
}
export type AdminDemoUserSearch = DemoUserOption;
export interface AdminDemoComponent {
  entityType: 'APP_COMPONENT'; entityId: string; title: string; demoMode: boolean; updatedAt: string | null; authorizedUserCount: number;
}

type PaymentAdminPerson = { id: string; name: string; email: string | null; phone: string | null };

export interface PaymentAdminRow {
  id: string;
  bookingId: string;
  demoMode: boolean;
  demoAuthorizedUserCount: number;
  demoUpdatedAt: string | null;
  current: boolean;
  tripId: string;
  tripName: string;
  tripStartsAt: string;
  traveller: PaymentAdminPerson;
  organizer: PaymentAdminPerson;
  bookingStatus: string;
  partySize: number;
  fromCity: string | null;
  toCity: string | null;
  joiningDate: string | null;
  passengers: {
    name: string; age: number; gender: string; phone: string | null;
    idType: string; idLastFour: string; emergencyName: string | null; emergencyPhone: string | null;
  }[];
  amount: string;
  platformFee: string | null;
  organizerShare: string | null;
  walletDebit: string | null;
  gatewayDebit: string | null;
  paymentStatus: string;
  gateway: string;
  paymentMode: string | null;
  token: string | null;
  allocationVerifiedAt: string | null;
  orderId: string | null;
  paymentId: string | null;
  createdAt: string;
  updatedAt: string;
  capturedAt: string | null;
  unread: boolean;
  refund: { amount: string | null; reference: string | null; status: string | null; date: string | null };
  settlement: {
    amount: string | null; reference: string | null; date: string | null;
    recordedAt: string | null; recordedBy: string | null; canRecord: boolean;
  };
  payout: {
    upiId: string | null; amount: string | null; due: string; reference: string | null;
    claimedBy: string | null; sentAt: string | null; receivedAt: string | null;
    routeStatus: string | null; routeTransfer: string | null; holdUntil: string | null;
    reversed: string | null; error: string | null;
  };
}

export interface PaymentAdminPage {
  totals: {
    capturedLive: string; confirmedBankCredits: string; platformFees: string;
    processedRefunds: string; recordedPayouts: string; pendingCount: number; sentCount: number;
  };
  next: string | null;
  items: PaymentAdminRow[];
}

export interface CreateTripInput {
  name: string;
  description?: string;
  cities: string[];
  startDate: string;
  endDate: string;
  budget: number;
  totalSeats: number;
  meetingPoint: string;
  guideIncluded: boolean;
  foodIncluded: boolean;
  hotelIncluded: boolean;
  cabIncluded: boolean;
  privacy: 'PUBLIC' | 'PRIVATE' | 'INVITE_ONLY';
  coverImage?: string;
  category?: string;
  timeline?: {
    city: string;
    stayDays: number;
    transitTimeMinutes?: number | null;
    transitMode?: TransitMode | null;
    activities: string;
    latitude?: number | null;
    longitude?: number | null;
  }[];
  checklist?: string[];
  /** The organizer's accepted code of conduct — required by the server. */
  organizerAgreement: OrganizerAgreementInput;
}

export interface TripRoute {
  tripId: string;
  name: string;
  meetingPoint: string;
  /** Trip start date (ISO `YYYY-MM-DD`), the anchor for each stop's day numbers. */
  startDate: string;
  /** Straight lines between city centres — never a real road route. */
  approximate: boolean;
  /** True when the stops carry the organizer's real timeline detail. */
  hasTimeline: boolean;
  /** Cities the server could not place, so the UI can say so. */
  unplacedCities: number;
  points: {
    name: string;
    latitude: number;
    longitude: number;
    order: number;
    stayDays: number | null;
    /** 1-based day of the trip the group reaches this stop. */
    arrivalDay: number | null;
    departureDay: number | null;
    transitTimeMinutes: number | null;
    transitMode: TransitMode | null;
    activities: string;
  }[];
}

// Per-category push opt-outs plus the master switch
// (docs/REMEDIATION.md §8.18). The categories mirror the backend's
// NotificationType.
export interface NotificationPreferences {
  pushNotifications: boolean;
  pushTripUpdates: boolean;
  pushHazardAlerts: boolean;
  pushSeasonal: boolean;
}

// Explicit consent capture (docs/REMEDIATION.md §12.3) — append-only on the
// server, so GET returns only the latest row per category.
export type ConsentCategory = 'LOCATION' | 'CAMERA' | 'PHOTOS' | 'NOTIFICATIONS';

export interface ConsentRecordRow {
  id: string;
  category: ConsentCategory;
  granted: boolean;
  policyVersion: string;
  createdAt: string;
}

export interface ConsentState {
  current: Record<ConsentCategory, ConsentRecordRow | null>;
  policyVersion: string;
}

/** The §0.2.1 API response envelope, as parsed straight off the wire — every
 * field is optional/loosely typed here because this is what a non-2xx or
 * malformed response looks like before it's been checked; `data`'s real
 * shape is asserted by each caller via requestEnvelope<T>'s generic. */
interface ApiEnvelope {
  ok?: boolean;
  data?: unknown;
  meta?: { cursor?: string | null; total?: number };
  error?: { code?: ApiErrorCode; message?: string; details?: unknown };
}

interface RequestOptions extends RequestInit {
  /** Admin sessions use an explicit bearer and never refresh the traveller session. */
  isolatedToken?: string | null;
  /** Override the default 10s timeout for a slow endpoint (e.g. an upload). */
  timeoutMs?: number;
  /** Skip the automatic retry-on-5xx/network-error for non-idempotent calls
   * that already have their own retry semantics, or where a duplicate side
   * effect would be worse than a visible failure. */
  noRetry?: boolean;
}

const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 400;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableNetworkError(err: unknown): boolean {
  // AbortError (our own timeout) and TypeError (fetch's generic "Network
  // request failed") are the two shapes a dropped connection takes here —
  // anything else (a thrown ApiError from a non-2xx response we've already
  // decided isn't retryable, a programming error) should not be retried.
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof TypeError) return true;
  return false;
}

/**
 * The single HTTP entry point for the whole app. Always throws a typed
 * ApiError on failure — never returns null to signal one (docs/REMEDIATION.md
 * §0.2.1, §6.2). A network-level failure (timeout, offline, DNS) gets a
 * client-side code; a server response with `ok: false` gets the server's own
 * code, message, and details verbatim so the UI can react to specific cases
 * (e.g. ACCOUNT_LOCKED) without string-matching a message.
 */
async function requestEnvelope<T>(
  endpoint: string,
  options?: RequestOptions,
  isAuthRetry = false,
  attempt = 0,
): Promise<{ data: T; meta?: { cursor?: string | null; total?: number } }> {
  const url = `${getApiBaseUrl()}${endpoint}`;
  const method = (options?.method ?? 'GET').toUpperCase();
  const requestId = generateRequestId();
  const { timeoutMs, noRetry, isolatedToken, ...fetchInit } = options ?? {};
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const token = isolatedToken === undefined ? await secureStorage.getItem(ACCESS_TOKEN_KEY).catch(() => null) : isolatedToken;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Request-Id': requestId,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(url, {
      ...fetchInit,
      signal: controller.signal,
      headers: { ...headers, ...(fetchInit.headers as Record<string, string>) },
    });
  } catch (err) {
      if (isRetryableNetworkError(err) && !options?.noRetry && attempt < MAX_RETRIES) {
        await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt);
        return requestEnvelope<T>(endpoint, options, isAuthRetry, attempt + 1);
      }
      const timedOut = err instanceof DOMException && err.name === 'AbortError';
      logger.warn(
        `[API] ${timedOut ? 'Timed out' : 'Network error'} for ${method} ${endpoint} (request ${requestId}):`,
        err,
      );
      throw new ApiError(
        timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
        timedOut
          ? 'The request took too long. Please check your connection and try again.'
          : 'Could not reach the server. Please check your connection.',
        null,
        undefined,
        requestId,
      );
    } finally {
      clearTimeout(timeout);
    }

    if (res.status === 401 && !isAuthRetry && isolatedToken === undefined) {
      const refreshToken = await secureStorage.getItem(REFRESH_TOKEN_KEY).catch(() => null);

      // A 401 with no access token and no refresh token means there was
      // never a session to begin with (an anonymous caller hitting a
      // protected endpoint, or the initial hydration probe before any
      // login). That's an expected, quiet case — not a session dying, so
      // there is nothing to refresh and nothing to announce. Without this
      // check, apiService.logout() calling POST /auth/logout while already
      // logged out would itself 401, emit sessionExpired, re-trigger
      // logout(), and loop forever.
      if (!token && !refreshToken) {
        throw new ApiError('UNAUTHORIZED', 'Not signed in.', 401, undefined, requestId);
      }

      const outcome = await refreshSession();
      if ('token' in outcome) {
        return requestEnvelope<T>(endpoint, options, true, attempt);
      }
      if ('transient' in outcome) {
        // Couldn't reach the server to refresh — keep the session and let
        // the caller treat it like any other network failure.
        throw new ApiError('NETWORK_ERROR', 'Could not reach the server. Please check your connection.', null, undefined, requestId);
      }
      // A real session existed and refresh failed — the session is gone. Let
      // AppContext react (clear state, show a "session expired" toast, route
      // to /auth) rather than every screen silently rendering empty forever.
      await clearTokens();
      eventBus.emit('sessionExpired', undefined);
      throw new ApiError('UNAUTHORIZED', 'Your session has expired. Please sign in again.', 401, undefined, requestId);
    }

    if (res.status >= 500 && !options?.noRetry && RETRYABLE_METHODS.has(method) && attempt < MAX_RETRIES) {
      await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt);
      return requestEnvelope<T>(endpoint, options, isAuthRetry, attempt + 1);
    }

    let json: ApiEnvelope | null = null;
    try {
      json = await res.json();
    } catch {
      // Not JSON (e.g. a proxy error page) — fall through to the generic error below.
    }

    if (!res.ok || json?.ok === false) {
      const code: ApiErrorCode = json?.error?.code ?? 'UNKNOWN';
      const message: string = json?.error?.message ?? `Request failed (${res.status}).`;
      logger.warn(`[API] ${method} ${endpoint} -> ${res.status} ${code} (request ${requestId})`);
      if (code === 'ACCOUNT_SUSPENDED' && isolatedToken === undefined) {
        await clearTokens();
        eventBus.emit('sessionExpired', undefined);
        throw new ApiError(code, message, res.status, json?.error?.details, requestId);
      }

      // A valid, unexpired token whose account no longer exists server-side
      // (the account was deleted, or the database was reset) — every
      // USER_NOT_FOUND response in the backend is this same "look up the
      // authenticated caller's own row" check (auth.ts's /profile,
      // /delete-account, etc.; trips.ts's create-trip), never a lookup of
      // someone else's account, so treating it as a dead session here is
      // safe everywhere it can occur. Without this, the client stays
      // "logged in" against nothing and every write fails with an opaque
      // ApiError instead of the same clean re-auth prompt a 401 gets below.
      if (code === 'USER_NOT_FOUND' && isolatedToken === undefined) {
        await clearTokens();
        eventBus.emit('sessionExpired', undefined);
        throw new ApiError(code, 'Your account is no longer available. Please sign in again.', res.status, json?.error?.details, requestId);
      }

      throw new ApiError(code, message, res.status, json?.error?.details, requestId);
    }

    return { data: (json?.data !== undefined ? json.data : json) as T, meta: json?.meta };
}

/**
 * Thin wrapper over requestEnvelope for the overwhelming majority of call
 * sites, which only ever want the unwrapped `data`. Kept as the default so
 * every existing `apiService` method stays untouched by the pagination work
 * below — only paginated endpoints need requestWithMeta.
 */
async function request<T>(endpoint: string, options?: RequestOptions, isAuthRetry = false, attempt = 0): Promise<T> {
  return (await requestEnvelope<T>(endpoint, options, isAuthRetry, attempt)).data;
}

/**
 * Same contract as `request()`, but also returns the envelope's `meta`
 * (currently just `cursor`, docs/REMEDIATION.md §0.2.1) — every paginated
 * endpoint (feed, trips search) needs this to reach its next page; plain
 * `request()` silently drops `meta`, which is why feed pagination has never
 * been reachable from the client (§8.16) despite the backend supporting it.
 */
async function requestWithMeta<T>(
  endpoint: string,
  options?: RequestOptions,
): Promise<{ data: T; meta?: { cursor?: string | null; total?: number } }> {
  return requestEnvelope<T>(endpoint, options);
}

export const apiService = {
  safety<T>(path: string, method = 'GET', body?: unknown): Promise<T | null> {
    return request<T>('/moderation' + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  },
  // Auth & Account
  /** Mobile number + password — the only way an account signs in. */
  async login(phoneNumber: string, password: string) {
    return request<AuthResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ phoneNumber, password }),
    });
  },

  async register(userData: { name: string; email: string; phoneNumber: string; password: string; role?: string }) {
    return request<AuthResponse>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ ...userData, termsAccepted: true }),
    });
  },

  async logout(): Promise<void> {
    const refreshToken = await getRefreshToken();
    await request('/auth/logout', {
      method: 'POST',
      body: JSON.stringify(refreshToken ? { refreshToken } : {}),
    }).catch((e) => logger.warn('[API] Logout request failed (clearing session locally anyway):', e));
  },

  /**
   * Emails a 6-digit reset code to the address the account registered with.
   * Unregistered numbers fail with PHONE_NOT_REGISTERED.
   * `maskedEmail` identifies the account email used for the code.
   */
  async forgotPassword(phoneNumber: string) {
    return request<{ message: string; maskedEmail?: string; retryAfterSeconds?: number }>(
      '/auth/forgot-password',
      { method: 'POST', body: JSON.stringify({ phoneNumber }) },
    );
  },

  async resetPassword(phoneNumber: string, otp: string, password: string) {
    return request<{ message: string }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ phoneNumber, otp, password }),
    });
  },

  async getProfile(): Promise<UserProfile | null> {
    return request<UserProfile>('/auth/profile');
  },

  // Right to access — everything the service holds about the caller
  // (docs/REMEDIATION.md §12.4).
  async exportMyData(): Promise<unknown> {
    return request<unknown>('/auth/export');
  },

  // Right to erasure — requires the current password (docs/REMEDIATION.md
  // §12.4). Revokes all sessions and hard-deletes the account server-side.
  async deleteAccount(password: string): Promise<{ deleted: boolean } | null> {
    return request<{ deleted: boolean }>('/auth/delete-account', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
  },

  async updateProfile(updates: Partial<UserProfile>): Promise<UserProfile | null> {
    return request<UserProfile>('/auth/profile', {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  // docs/REMEDIATION.md §8.2 — a presigned URL to PUT an avatar image
  // directly to object storage (never through this server). Throws
  // ApiError('STORAGE_UNAVAILABLE') when the backend has no bucket
  // configured — see src/lib/upload.ts, which is what actually calls this
  // and uploads the file.
  async getAvatarUploadUrl(contentType: UploadImageContentType) {
    return request<UploadUrlResponse>('/auth/avatar-upload-url', {
      method: 'POST',
      body: JSON.stringify({ contentType }),
    });
  },

  // Same as getAvatarUploadUrl, for create.tsx's custom trip-cover picker
  // (docs/REMEDIATION.md §8.4).
  async getTripCoverUploadUrl(contentType: UploadImageContentType) {
    return request<UploadUrlResponse>('/trips/cover-upload-url', {
      method: 'POST',
      body: JSON.stringify({ contentType }),
    });
  },

  // Same as getAvatarUploadUrl, for chat.tsx's photo attachment
  // (docs/REMEDIATION.md §8.7). Chat photos used to be sent as the
  // sender's own device-local file:// URI, which no other member could
  // load.
  async getChatMediaUploadUrl(contentType: UploadImageContentType) {
    return request<UploadUrlResponse>('/chats/media-upload-url', {
      method: 'POST',
      body: JSON.stringify({ contentType }),
    });
  },

  async uploadPrivateChatImage(chatRoomId: string, contentType: string, base64: string) {
    return request<{ mediaUrl: string }>('/chats/attachments', { method: 'POST', body: JSON.stringify({ chatRoomId, contentType, base64 }) });
  },

  async uploadOwnedMedia(objectKey: string, contentType: string, bytes: Blob) {
    return request<{ publicUrl: string }>(`/media/upload?objectKey=${encodeURIComponent(objectKey)}`, {
      method: 'PUT', headers: { 'Content-Type': contentType }, body: bytes,
      timeoutMs: 60000,
    });
  },
  async getPrivateChatImage(id: string) {
    return request<{ uri: string }>(`/chats/attachments/${id}`);
  },

  // Trips
  // `query` is an optional pre-built query string, e.g.
  // "?maxBudget=15000&limit=50" or "?category=Nature&search=kerala".
  async getTrips(query = ''): Promise<Trip[] | null> {
    return request<Trip[]>(`/trips${query}`);
  },

  // Paginated variant for search.tsx's browse list (docs/REMEDIATION.md
  // §8.3). `getTrips` above still exists for the several other screens/
  // AppContext that just want "the first page" — this is additive, not a
  // replacement. `cursor` comes from a previous call's own return value;
  // omit it for the first page.
  async getTripsPage(params: {
    search?: string;
    category?: string;
    maxBudget?: number;
    guideRequired?: boolean;
    verifiedOnly?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<{ trips: Trip[]; nextCursor?: string }> {
    const qs = new URLSearchParams();
    if (params.search) qs.set('search', params.search);
    if (params.category && params.category !== 'All') qs.set('category', params.category);
    if (params.maxBudget !== undefined) qs.set('maxBudget', String(params.maxBudget));
    if (params.guideRequired) qs.set('guideRequired', 'true');
    if (params.verifiedOnly) qs.set('verifiedOnly', 'true');
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.limit) qs.set('limit', String(params.limit));

    const { data, meta } = await requestWithMeta<Trip[]>(`/trips?${qs.toString()}`);
    return { trips: data, nextCursor: meta?.cursor ?? undefined };
  },

  // Trips the current user is a confirmed member of — real data backing
  // the "My Bookings" screen now that payments/wallet are removed for v1
  // (docs/REMEDIATION.md §8.11).
  async getMyTrips(): Promise<MyTripBooking[] | null> {
    return request<MyTripBooking[]>('/trips/mine');
  },

  /**
   * One trip with everything a prospective joiner needs to decide: the
   * organizer's description, the full route timeline (stay length, transit
   * leg and planned activities per stop) and the packing checklist.
   *
   * Public — deliberately reachable without a token, because the whole
   * point is to be seen *before* joining. The list endpoint stays lean and
   * does not carry any of this.
   */
  async getTripDetail(tripId: string): Promise<TripDetail | null> {
    return request<TripDetail>(`/trips/${tripId}`);
  },

  /** "All Clear" → Trip-wise Analysis: active hazards near this trip's own route. */
  async getTripHazards(tripId: string): Promise<TripHazardReport | null> {
    return request<TripHazardReport>(`/map/trips/${tripId}/hazards`);
  },

  /**
   * The guides whose declared service zones actually cover this trip's
   * route, with which stops each one covers. Replaces offering every guide
   * in the app regardless of where they work.
   */
  async getMatchingGuides(tripId: string): Promise<TripGuideMatches | null> {
    return request<TripGuideMatches>(`/trips/${tripId}/matching-guides`);
  },

  /** Public: the ratings and written reviews shown on a guide's card. */
  async getGuideReviews(guideProfileId: string): Promise<GuideReview[] | null> {
    return request<GuideReview[]>(`/guides/${guideProfileId}/reviews`);
  },

  /**
   * What the signed-in caller may review this guide for. Empty means no
   * concluded trip or booking with them — so no review action is offered.
   */
  async getGuideReviewEligibility(guideProfileId: string): Promise<ReviewableEngagement[] | null> {
    return request<ReviewableEngagement[]>(`/guides/${guideProfileId}/reviews/eligibility`);
  },

  async submitGuideReview(
    guideProfileId: string,
    review: { rating: number; comment: string; tripId?: string; bookingId?: string },
  ): Promise<{ id: string; guideAverageRating: number | null } | null> {
    return request(`/guides/${guideProfileId}/reviews`, {
      method: 'POST',
      body: JSON.stringify(review),
    });
  },

  async getGuideServiceZones(guideProfileId: string): Promise<GuideServiceZone[] | null> {
    return request<GuideServiceZone[]>(`/guides/${guideProfileId}/service-zones`);
  },

  async createGuideServiceZone(
    guideProfileId: string,
    zone: { label: string; latitude: number; longitude: number; radiusKm: number },
  ): Promise<GuideServiceZone | null> {
    return request<GuideServiceZone>(`/guides/${guideProfileId}/service-zones`, {
      method: 'POST',
      body: JSON.stringify(zone),
    });
  },

  async deleteGuideServiceZone(guideProfileId: string, zoneId: string): Promise<MessageResponse | null> {
    return request(`/guides/${guideProfileId}/service-zones/${zoneId}`, { method: 'DELETE' });
  },

  // Organizer-only: offer a specific guide at a specific checkpoint
  // (TripTimelineStop). See backend/src/api/routes/trips.ts.
  async assignCheckpointGuide(tripId: string, stopId: string, guideProfileId: string, note?: string, amount?: number): Promise<unknown> {
    return request(`/trips/${tripId}/timeline/${stopId}/guide`, {
      method: 'POST',
      body: JSON.stringify({ guideProfileId, note, amount }), noRetry: true,
    });
  },

  async unassignCheckpointGuide(tripId: string, stopId: string, guideProfileId: string): Promise<unknown> {
    return request(`/trips/${tripId}/timeline/${stopId}/guide/${guideProfileId}`, {
      method: 'DELETE',
    });
  },

  async deleteTrip(tripId: string): Promise<{ deleted: boolean } | null> {
    return request(`/trips/${tripId}`, { method: 'DELETE' });
  },

  async createTrip(tripData: CreateTripInput): Promise<Trip | null> {
    return request<Trip>('/trips', {
      method: 'POST',
      body: JSON.stringify(tripData),
    });
  },

  async updateTrip(
    tripId: string,
    updates: {
      name?: string;
      description?: string;
      meetingPoint?: string;
      budget?: number;
      /** Every edit re-accepts the organizer code of conduct. */
      organizerAgreement: OrganizerAgreementInput;
    }
  ): Promise<Trip | null> {
    return request<Trip>(`/trips/${tripId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  async joinTrip(tripId: string): Promise<Trip | null> {
    return request<Trip>(`/trips/${tripId}/join`, {
      method: 'POST',
    });
  },

  /** The organizer's signed agreement and profile, as this viewer may see them. */
  async getOrganizerAgreement(tripId: string): Promise<OrganizerAgreementView | null> {
    return request<OrganizerAgreementView>(`/trips/${tripId}/organizer-agreement`);
  },

  async getTripMembers(tripId: string, includeGuides = false, chatMembers = false): Promise<TripMemberRow[] | null> {
    const query = new URLSearchParams();
    if (includeGuides) query.set('includeGuides', 'true');
    if (chatMembers) query.set('chatMembers', 'true');
    const suffix = query.toString();
    return request<TripMemberRow[]>(`/trips/${tripId}/members${suffix ? `?${suffix}` : ''}`);
  },

  // docs/REMEDIATION.md §8.6 — organizer roster tools (check-in, room/seat
  // allocation). Organizer-only server-side; any subset of the three
  // fields.
  async updateTripRoster(
    tripId: string,
    userId: string,
    updates: { checkedIn?: boolean; roomAllocated?: string | null; seatAllocated?: string | null }
  ): Promise<{ userId: string; checkedIn: boolean; roomAllocated: string | null; seatAllocated: string | null }> {
    return request(`/trips/${tripId}/members/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  // docs/REMEDIATION.md §8.6 — real announcement fan-out to trip members
  // (was a local-only Alert.alert claiming a push notification had been
  // sent).
  async postTripAnnouncement(
    tripId: string,
    announcement: { title: string; content: string }
  ): Promise<{ message: string; recipientCount: number }> {
    return request(`/trips/${tripId}/announcements`, {
      method: 'POST',
      body: JSON.stringify(announcement),
    });
  },

  // Trip itinerary / day schedule (docs/REMEDIATION.md §8.6). Readable by
  // any trip participant; only the organizer can add or delete a day.
  async getTripItinerary(
    tripId: string
  ): Promise<{ tripId: string; canEdit: boolean; days: { id: string; day: number; title: string; plan: string }[] }> {
    return request(`/trips/${tripId}/itinerary`);
  },

  async addTripItineraryDay(
    tripId: string,
    day: { title: string; plan: string }
  ): Promise<{ id: string; day: number }> {
    return request(`/trips/${tripId}/itinerary`, {
      method: 'POST',
      body: JSON.stringify(day),
    });
  },

  async updateTripItineraryDay(
    tripId: string,
    dayId: string,
    updates: { title?: string; plan?: string }
  ): Promise<{ id: string; day: number; title: string; plan: string }> {
    return request(`/trips/${tripId}/itinerary/${dayId}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  async deleteTripItineraryDay(tripId: string, dayId: string): Promise<{ id: string }> {
    return request(`/trips/${tripId}/itinerary/${dayId}`, { method: 'DELETE' });
  },

  // Shared trip expenses / budget tracker (docs/REMEDIATION.md §8.12).
  async getTripExpenses(tripId: string): Promise<TripExpenses | null> {
    return request<TripExpenses>(`/trips/${tripId}/expenses`);
  },

  async addTripExpense(
    tripId: string,
    data: { description: string; amount: number; category: string },
  ): Promise<{ id: string } | null> {
    return request<{ id: string }>(`/trips/${tripId}/expenses`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async deleteTripExpense(tripId: string, expenseId: string): Promise<{ id: string } | null> {
    return request<{ id: string }>(`/trips/${tripId}/expenses/${expenseId}`, {
      method: 'DELETE',
    });
  },

  async midwayJoin(tripId: string, fromCity: string, toCity: string) {
    return request(`/trips/${tripId}/midway-join`, {
      method: 'POST',
      body: JSON.stringify({ fromCity, toCity }),
    });
  },

  // Real upcoming public trips, optionally sorted by straight-line distance
  // from the caller's device location (docs/REMEDIATION.md §8.13). `query`
  // is a pre-built query string like "?lat=28.6&lng=77.2" or "".
  async getNearbyTrips(query = ''): Promise<NearbyTrip[] | null> {
    return request<NearbyTrip[]>(`/trips/nearby${query}`);
  },

  // Guides
  async getGuides(): Promise<Guide[] | null> {
    return request<Guide[]>('/guides');
  },

  // Stories & Blogs
  async getStories(): Promise<Story[] | null> {
    return request<Story[]>('/stories');
  },

  async uploadStoryDirect(base64: string, contentType: string): Promise<{ publicUrl: string } | null> {
    return request<{ publicUrl: string }>('/stories/upload-direct', {
      method: 'POST',
      body: JSON.stringify({ base64, contentType }),
    });
  },

  async getStoryMediaUploadUrl(contentType: UploadImageContentType | 'video/mp4' | 'video/quicktime') {
    return request<UploadUrlResponse>('/stories/media-upload-url', {
      method: 'POST',
      body: JSON.stringify({ contentType }),
    });
  },

  async createStory(storyData: StoryPayload): Promise<Story | null> {
    return request<Story>('/stories', {
      method: 'POST',
      body: JSON.stringify(storyData),
    });
  },

  async deleteStory(storyId: string): Promise<{ deleted: boolean } | null> {
    try {
      return await request<{ deleted: boolean }>(`/stories/${storyId}`, {
        method: 'DELETE',
      });
    } catch (err) {
      logger.warn('[Stories] Delete story failed:', err);
      return null;
    }
  },

  // No viewer identity in the body: the server takes it from the token.
  // Passing it was how a view could be attributed to someone else.
  async recordStoryView(storyId: string): Promise<void> {
    try {
      await request(`/stories/${storyId}/view`, { method: 'POST' });
    } catch {
      // A missed view is not worth interrupting the viewer for.
    }
  },

  async getStoryInteractions(storyId: string): Promise<StoryInteractionsResponse | null> {
    try {
      return await request<StoryInteractionsResponse>(`/stories/${storyId}/interactions`);
    } catch {
      return null;
    }
  },

  async likeStory(storyId: string): Promise<{ liked: boolean; totalLikes: number; likesCount: number } | null> {
    return request(`/stories/${storyId}/like`, { method: 'POST' });
  },

  // Safety
  async getSOSAlerts(): Promise<SOSAlert[] | null> {
    return request<SOSAlert[]>('/safety/sos');
  },

  async triggerSOS(
    userName: string,
    latitude: number,
    longitude: number,
    fix?: { accuracyMeters?: number | null; capturedAt?: string; isStale?: boolean; message?: string },
  ): Promise<SosTriggerResult | null> {
    return request<SosTriggerResult>('/safety/sos', {
      method: 'POST',
      // Provenance travels with the coordinates so the alert can say how
      // much to trust them, rather than presenting a remembered position as
      // a live one.
      body: JSON.stringify({
        userName,
        latitude,
        longitude,
        accuracyMeters: fix?.accuracyMeters ?? undefined,
        capturedAt: fix?.capturedAt,
        isStale: fix?.isStale ?? false,
        message: fix?.message,
      }),
    });
  },

  async resolveSOS(id: string, resolutionNote?: string) {
    return request(`/safety/sos/${id}/resolve`, {
      method: 'POST',
      // What the person says when standing down is the all-clear everyone
      // who was woken by the alert actually reads.
      body: JSON.stringify({ resolutionNote }),
    });
  },

  async getEmergencyContacts(city: string) {
    return request(`/safety/contacts?city=${encodeURIComponent(city)}`);
  },

  async getMonsoonAdvisories() {
    return request('/safety/monsoon-advisory');
  },

  async getNotifications(): Promise<AppNotification[] | null> {
    // The list keeps read notifications as history, so ask for more than
    // the default page of 20.
    return request<AppNotification[]>('/notifications?limit=50');
  },

  async markNotificationsRead(): Promise<MessageResponse | null> {
    return request('/notifications/read-all', {
      method: 'POST',
    });
  },

  async markNotificationRead(id: string): Promise<MessageResponse | null> {
    return request(`/notifications/${id}/read`, {
      method: 'POST',
    });
  },

  async deleteNotification(id: string): Promise<MessageResponse | null> {
    return request(`/notifications/${id}`, {
      method: 'DELETE',
    });
  },

  // Map data (docs/REMEDIATION.md §8.8). map.tsx / map.web.tsx used to
  // render four hardcoded pins and a hardcoded Ranchi→Vrindavan route for
  // every user; these are the real rows behind them.
  async getMapPins(): Promise<MapPin[]> {
    return request('/map/pins');
  },

  async getMapHazards(): Promise<MapHazard[]> {
    return request('/map/hazards');
  },

  async getTripRoute(tripId: string): Promise<TripRoute> {
    return request(`/map/trips/${tripId}/route`);
  },

  // Push notifications (docs/REMEDIATION.md §8.18). Before this the
  // `pushNotifications` profile toggle wrote a boolean nobody read —
  // there was no device-token endpoint to call at all.
  async registerDeviceToken(token: string, platform: 'ios' | 'android' | 'web'): Promise<{ registered: boolean }> {
    return request('/notifications/device-token', {
      method: 'POST',
      body: JSON.stringify({ token, platform }),
    });
  },

  async unregisterDeviceToken(token: string): Promise<{ registered: boolean }> {
    return request('/notifications/device-token', {
      method: 'DELETE',
      body: JSON.stringify({ token }),
    });
  },

  async getNotificationPreferences(): Promise<NotificationPreferences> {
    return request('/notifications/preferences');
  },

  async updateNotificationPreferences(
    updates: Partial<NotificationPreferences>
  ): Promise<NotificationPreferences> {
    return request('/notifications/preferences', {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  async recordConsent(category: ConsentCategory, granted: boolean, policyVersion: string): Promise<ConsentRecordRow> {
    return request('/consent', {
      method: 'POST',
      body: JSON.stringify({ category, granted, policyVersion }),
    });
  },

  async getConsentState(): Promise<ConsentState> {
    return request('/consent');
  },

  /** The unread count behind the bell dot and app-icon badge, with what is unread. */
  async getUnreadNotificationCount(): Promise<{ count: number; ids?: string[]; titles?: string[] }> {
    return request('/notifications/unread-count');
  },

  // Homepage — Destinations
  async getDestinations(): Promise<Destination[] | null> {
    return request<Destination[]>('/destinations');
  },

  async getAdminTrendingDestinations(token: string): Promise<import('@/types/api').AdminTrendingDestination[]> {
    return request('/payouts/admin/destinations', { isolatedToken: token });
  },

  async saveAdminTrendingDestination(token: string, data: Omit<import('@/types/api').AdminTrendingDestination,
    'featured' | 'id' | 'rank' | 'updatedAt' | 'demoMode' | 'demoAuthorizedUserCount' | 'demoUpdatedAt'>,
    current?: Pick<import('@/types/api').AdminTrendingDestination, 'id' | 'updatedAt'>): Promise<unknown> {
    return request(current ? `/payouts/admin/destinations/${current.id}` : '/payouts/admin/destinations', {
      isolatedToken: token, method: current ? 'PUT' : 'POST', noRetry: true,
      body: JSON.stringify(current ? { ...data, updatedAt: current.updatedAt } : data),
    });
  },

  async getDestination(id: string): Promise<DestinationDetail | null> {
    return request<DestinationDetail>(`/destinations/${id}`);
  },

  // ── Saved destinations (profile > Saved Destinations) ──
  //
  // These replace the old `profile.savedPlaces` field, which only ever
  // existed in this client's UserProfile type: the server's updateProfile
  // schema had no such key, so it was stripped on the way in and the
  // profile screen's list could never hold anything. All three are
  // authenticated — a bookmark list is private to the user who made it.

  async getSavedDestinations(): Promise<SavedDestination[] | null> {
    return request<SavedDestination[]>('/destinations/saved');
  },

  /** Idempotent — saving an already-saved destination succeeds. */
  async saveDestination(destinationId: string): Promise<{ destinationId: string; saved: boolean } | null> {
    return request(`/destinations/${destinationId}/saved`, { method: 'PUT' });
  },

  async unsaveDestination(destinationId: string): Promise<{ destinationId: string; saved: boolean } | null> {
    return request(`/destinations/${destinationId}/saved`, { method: 'DELETE' });
  },

  async createDestination(data: Omit<Destination, 'id'>): Promise<Destination | null> {
    return request('/destinations', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Homepage — Weather
  async getWeatherLocations(): Promise<WeatherLocation[] | null> {
    return request<WeatherLocation[]>('/weather');
  },

  // Homepage — Alerts
  async getAlerts(): Promise<HazardAlert[] | null> {
    return request<HazardAlert[]>('/alerts');
  },

  async createAlert(data: Omit<HazardAlert, 'id' | 'active' | 'createdAt'>): Promise<HazardAlert | null> {
    return request('/alerts', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // ── Interactions (Likes, Join Requests, Unread Count) ──────

  async toggleLikeTrip(tripId: string, userId?: string): Promise<{ liked: boolean; likesCount: number } | null> {
    return request('/interactions/like', {
      method: 'POST',
      body: JSON.stringify({ tripId, userId }),
    });
  },

  async getLikedTrips(userId?: string): Promise<string[] | null> {
    const qs = userId ? `?userId=${encodeURIComponent(userId)}` : '';
    return request<string[]>(`/interactions/likes${qs}`);
  },

  // adjustedPrice is never a param here — the server computes it
  // authoritatively from the trip's route (docs/REMEDIATION.md §8.6).
  async createJoinRequest(
    tripId: string,
    opts?: {
      midway?: boolean;
      fromCity?: string;
      toCity?: string;
      /** Additional travellers in this booking (including full-route group bookings). */
      familyMemberCount?: number;
      fromStopId?: string;
      toStopId?: string;
      joiningDate?: string;
      /** The traveller ticked the rules / cancellation-policy consent box. */
      acceptedTerms?: boolean;
      /** The details form, one entry per seat. */
      travellerDetails?: TravellerDetails[];
    },
  ): Promise<JoinRequestSummary> {
    const created = await request<JoinRequestSummary>('/interactions/join-request', {
      method: 'POST',
      body: JSON.stringify({ tripId, ...opts }),
    });
    return created ? { ...created, status: normalizeJoinRequestStatus(created.status) } : created;
  },

  // ── Organizer payouts ────────────────────────────────────────────────
  async loginAdminPortal(username: string, password: string): Promise<{ token: string }> {
    return request('/auth/admin-portal/login', {
      method: 'POST', isolatedToken: null, noRetry: true,
      body: JSON.stringify({ username, password }),
    });
  },

  async openLocalAdminSession(): Promise<{ token: string }> {
    return request('/auth/local-admin-session', {
      method: 'POST', isolatedToken: null, noRetry: true,
    });
  },

  async getAdminManagement(token: string): Promise<{
    users: number; organizers: number; trips: number; activeTrips: number; guides: number;
    tripRequests: number; bookings: number; guideBookings: number; openReports: number;
    recentUsers: { id: string; name: string; role: string; createdAt: string }[];
    recentTrips: { id: string; name: string; status: string; cities: string[]; startDate: string; availableSeats: number; totalSeats: number }[];
    recentBookings: { id: string; status: string; partySize: number; updatedAt: string; userId: string; travellerName: string; tripName: string }[];
    recentReports: { id: string; kind: string; reason: string; subjectUserId: string | null; reporterId: string | null; createdAt: string }[];
  }> {
    return request('/payouts/admin/management', { isolatedToken: token });
  },

  async getAdminUserOverview(token: string, id: string): Promise<{ title: string; fields: Record<string, unknown> }> {
    return request(`/payouts/admin/users/${id}`, { isolatedToken: token });
  },

  async getAdminUserRecords(token: string, id: string, section: string, after?: string): Promise<{
    next: string | null;
    items: ({ id: string } & Record<string, unknown>)[];
  }> {
    const params = new URLSearchParams({ section });
    if (after) params.set('after', after);
    return request(`/payouts/admin/users/${id}?${params}`, { isolatedToken: token });
  },

  async getAdminDirectory(token: string, section: 'users' | 'organizers' | 'trips' | 'guides', search: string, after?: string): Promise<{
    next: string | null;
    items: { id: string; title: string; fields: Record<string, unknown>; demoMode: boolean; demoAuthorizedUserCount: number; demoUpdatedAt: string | null }[];
  } | null> {
    const params = new URLSearchParams({ section, search });
    if (after) params.set('after', after);
    return request(`/payouts/admin/directory?${params}`, { isolatedToken: token });
  },

  async approveAdminGuideLicense(token: string, guideId: string): Promise<{ id: string; licenseReviewStatus: string } | null> {
    return request(`/payouts/admin/guides/${guideId}/license/approve`, {
      isolatedToken: token, method: 'POST', body: JSON.stringify({ decision: 'APPROVED' }),
    });
  },

  async approveAdminGuide(token: string, guideId: string, expectedIdentityRevision: string): Promise<{ id: string; verifiedStatus: string } | null> {
    return request(`/payouts/admin/guides/${guideId}/guide/approve`, {
      isolatedToken: token, method: 'POST', body: JSON.stringify({ decision: 'APPROVED', identityReviewed: true, expectedIdentityRevision }),
    });
  },

  async getAdminGuideIdentity(token: string, guideId: string): Promise<import('@/types/api').AdminGuideIdentity | null> {
    return request(`/payouts/admin/guides/${guideId}/identity`, { isolatedToken: token });
  },

  async previewAdminDeletion(token: string, type: AdminDeletionType, id: string): Promise<AdminDeletionPreview | null> {
    return request(`/payouts/admin/delete/${type}/${id}/preview`, { isolatedToken: token, method: 'POST', noRetry: true });
  },
  async previewAdminLifecycle(token: string, type: AdminDeletionType, id: string): Promise<AdminDeletionPreview | null> {
    return request(`/payouts/admin/delete/lifecycle/${type}/${id}/preview`, { isolatedToken: token, method: 'POST', noRetry: true });
  },
  async confirmAdminLifecycle(token: string, type: AdminDeletionType, id: string, data: { ticket: string; confirmation: string; password: string }): Promise<{ deleted: boolean } | null> {
    return request(`/payouts/admin/delete/lifecycle/${type}/${id}/confirm`, { isolatedToken: token, method: 'POST', noRetry: true, body: JSON.stringify(data) });
  },
  async getAdminNotifications(token: string, after?: string): Promise<import('@/types/api').AdminNotificationPage> { return request(`/payouts/admin/notifications${after ? '?after='+encodeURIComponent(after) : ''}`, { isolatedToken: token }); },
  async markAdminNotificationsRead(token: string, ids: string[]): Promise<unknown> { return request('/payouts/admin/notifications/read', { isolatedToken: token, method: 'POST', noRetry: true, body: JSON.stringify({ ids }) }); },
  async getGuidePlaceCatalog(): Promise<{ id: string; name: string; state: string }[]> { return request('/guides/places'); },
  async updateMyGuidePlaces(places: string[]): Promise<unknown> { return request('/guides/profile/places', { method: 'PUT', noRetry: true, body: JSON.stringify({ places }) }); },
  async updateMyGuideProfile(data: { experienceYears: number; expertisePlaces: string[]; languagesSpoken: string[]; hourlyRate: number; dailyRate: number }): Promise<GuideProfile> { return request('/guides/profile', { method: 'PUT', noRetry: true, body: JSON.stringify(data) }); },
  async proposeGuideRate(id: string, revision: string, amount: number): Promise<unknown> { return request(`/guides/assignments/${id}/rate`, { method: 'POST', noRetry: true, body: JSON.stringify({ revision, amount }) }); },
  async decideGuideRate(id: string, revision: string, decision: 'ACCEPTED' | 'DECLINED'): Promise<unknown> { return request(`/guides/assignments/${id}/rate-decision`, { method: 'POST', noRetry: true, body: JSON.stringify({ revision, decision }) }); },
  async openGuideProposalChat(id: string): Promise<{ chatRoomId: string }> { return request(`/guides/assignments/${id}/chat`, { method: 'POST', noRetry: true, body: '{}' }); },
  async getGuideAssignments(): Promise<import('@/types/api').GuideAssignment[]> { return request('/guides/assignments'); },
  async decideGuideAssignment(id: string, revision: string, decision: 'ACCEPTED' | 'DECLINED'): Promise<unknown> { return request(`/guides/assignments/${id}/decision`, { method: 'POST', noRetry: true, body: JSON.stringify({ revision, decision }) }); },
  async confirmAdminDeletion(token: string, type: AdminDeletionType, id: string, data: { ticket: string; confirmation: string; password: string }): Promise<{ deleted: boolean } | null> {
    return request(`/payouts/admin/delete/${type}/${id}/confirm`, { isolatedToken: token, method: 'POST', noRetry: true, body: JSON.stringify(data) });
  },

  async rejectAdminGuideIdentity(token: string, guideId: string, expectedIdentityRevision: string, reason: 'UNMASKED_ID' | 'UNCLEAR' | 'MISMATCH' | 'OTHER'): Promise<unknown> {
    return request(`/payouts/admin/guides/${guideId}/identity/reject`, { isolatedToken: token, method: 'POST', body: JSON.stringify({ expectedIdentityRevision, reason }) });
  },

  async getAdminDemoAccess(token: string, entityType: DemoEntityType, entityId: string): Promise<AdminDemoAccess | null> {
    return request(`/payouts/admin/demo/${entityType}/${entityId}`, { isolatedToken: token });
  },

  async getAdminDemoComponents(token: string): Promise<AdminDemoComponent[] | null> {
    return request('/payouts/admin/demo/components', { isolatedToken: token });
  },

  async searchAdminDemoUsers(token: string, search: string): Promise<AdminDemoUserSearch[] | null> {
    const params = new URLSearchParams({ search });
    return request(`/payouts/admin/demo/users?${params}`, { isolatedToken: token });
  },

  async saveAdminDemoAccess(token: string, entityType: DemoEntityType, entityId: string, data: {
    demoMode: boolean; userIds: string[]; expectedUpdatedAt: string | null;
  }): Promise<AdminDemoAccess | null> {
    return request(`/payouts/admin/demo/${entityType}/${entityId}`, {
      isolatedToken: token, method: 'PUT', body: JSON.stringify(data),
    });
  },

  async getUnreadAdminPayments(token: string): Promise<{ count: number } | null> {
    return request('/payouts/admin/unread-payments', { isolatedToken: token });
  },

  async markAdminPaymentsSeen(token: string, ids: string[]): Promise<unknown> {
    return request('/payouts/admin/unread-payments/seen', { isolatedToken: token, method: 'POST', body: JSON.stringify({ ids }) });
  },

  async preparePayoutHandoff(token: string, id: string): Promise<{ upiId: string; amount: string; organizer: string } | null> {
    return request(`/payouts/admin/${id}/upi-handoff`, { isolatedToken: token, method: 'POST' });
  },

  async getPaymentAdminPage(token: string, filter: PaymentAdminFilter, search: string, after?: string): Promise<PaymentAdminPage | null> {
    const params = new URLSearchParams({ filter, search });
    if (after) params.set('after', after);
    return request(`/payouts/admin?${params}`, { isolatedToken: token });
  },

  async recordPaymentSettlement(token: string, id: string, data: { amount: string; reference: string; date: string }): Promise<unknown> {
    return request(`/payouts/admin/${id}/settlement`, { isolatedToken: token, method: 'PUT', body: JSON.stringify(data) });
  },

  async getManualPayouts(): Promise<{
    canManage: boolean;
    items: ManualPayout[];
  } | null> {
    return request('/payouts/manual');
  },

  async getOrganizerUpiSettings(): Promise<{ upiId: string | null } | null> {
    return request('/payouts/upi-settings');
  },

  async saveOrganizerUpiSettings(upiId: string): Promise<{ upiId: string } | null> {
    return request('/payouts/upi-settings', { method: 'PUT', body: JSON.stringify({ upiId }) });
  },

  async updateManualPayout(orderId: string, action: ManualPayoutAction, token?: string): Promise<unknown> {
    return request(`/payouts/manual/${orderId}`, { ...(token ? { isolatedToken: token } : {}), method: 'POST', body: JSON.stringify(action) });
  },

  async getPayoutAccount(): Promise<{ account: PayoutAccount | null; payoutsAvailable: boolean } | null> {
    return request('/payouts/account');
  },

  async linkPayoutAccount(input: PayoutAccountInput): Promise<{ account: PayoutAccount } | null> {
    return request('/payouts/account', { method: 'POST', body: JSON.stringify(input) });
  },

  async getPayoutEarnings(): Promise<PayoutEarnings | null> {
    return request('/payouts/earnings');
  },

  /** Fills in the details form for a booking already waiting for payment. */
  async saveTravellerDetails(joinRequestId: string, travellerDetails: TravellerDetails[]): Promise<unknown> {
    return request(`/interactions/join-request/${joinRequestId}/traveller-details`, {
      method: 'PUT',
      body: JSON.stringify({ travellerDetails }),
    });
  },

  async getJoinRequests(): Promise<JoinRequestSummary[] | null> {
    const rows = await request<JoinRequestSummary[]>('/interactions/join-requests');
    return rows ? rows.map((r) => ({ ...r, status: normalizeJoinRequestStatus(r.status) })) : rows;
  },

  async cancelJoinRequest(tripId: string): Promise<MessageResponse | null> {
    return request(`/interactions/join-request/${tripId}`, {
      method: 'DELETE',
    });
  },

  async getIncomingRequests(): Promise<IncomingJoinRequest[] | null> {
    const rows = await request<IncomingJoinRequest[]>('/interactions/incoming-requests');
    return rows ? rows.map((r) => ({ ...r, status: normalizeJoinRequestStatus(r.status) })) : rows;
  },

  async updateJoinRequestStatus(requestId: string, status: 'APPROVED' | 'REJECTED'): Promise<MessageResponse | null> {
    return request(`/interactions/join-request/${requestId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
  },

  async getMyGuideProfile(): Promise<GuideProfile | null> {
    return request<GuideProfile>('/guides/profile');
  },

  // The backend endpoint (POST /guides/profile) has existed since the guide
  // feature was built — nothing in the client ever called it, so there was
  // no way to actually become a guide through the app. Always starts
  // PENDING; the admin portal reviews any supplied licence and separately approves the guide.
  async applyGuideProfile(data: {
    identity: import('@/types/api').GuideIdentityInput;
    licenseNumber?: string;
    licensePhotoUrl?: string;
    experienceYears: number;
    expertisePlaces: string[];
    languagesSpoken: string[];
    hourlyRate: number;
    dailyRate: number;
  }): Promise<GuideProfile | null> {
    return request('/guides/profile', {
      method: 'POST',
      body: JSON.stringify(data),
      noRetry: true,
    });
  },

  async submitGuideIdentity(data: import('@/types/api').GuideIdentityInput): Promise<GuideProfile | null> {
    return request('/guides/identity', { method: 'PUT', body: JSON.stringify(data), noRetry: true });
  },

  async getEarnings(guideId: string): Promise<GuideEarnings | null> {
    return request<GuideEarnings>(`/guides/${guideId}/earnings`);
  },

  async getGuidePackages(guideId: string): Promise<GuidePackage[] | null> {
    return request<GuidePackage[]>(`/guides/${guideId}/packages`);
  },

  async createGuidePackage(guideId: string, data: GuidePackageInput): Promise<GuidePackage | null> {
    return request(`/guides/${guideId}/packages`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async updateGuidePackage(guideId: string, pkgId: string, data: Partial<GuidePackageInput>): Promise<GuidePackage | null> {
    return request(`/guides/${guideId}/packages/${pkgId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  async deleteGuidePackage(guideId: string, pkgId: string): Promise<MessageResponse | null> {
    return request(`/guides/${guideId}/packages/${pkgId}`, {
      method: 'DELETE',
    });
  },

  async getGuideReels(guideId: string): Promise<GuideReel[] | null> {
    return request<GuideReel[]>(`/guides/${guideId}/reels`);
  },

  async uploadGuideReel(guideId: string, data: GuideReelInput): Promise<GuideReel | null> {
    return request(`/guides/${guideId}/reels`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // A story cover photo, reel video, or reel thumbnail (docs/REMEDIATION.md
  // §8.17) — same pattern as getAvatarUploadUrl/getTripCoverUploadUrl.
  async getGuideMediaUploadUrl(
    contentType: UploadImageContentType | 'video/mp4' | 'video/quicktime',
  ) {
    return request<UploadUrlResponse>('/guides/media-upload-url', {
      method: 'POST',
      body: JSON.stringify({ contentType }),
    });
  },

  async getGuideLiveStatus(guideId: string): Promise<GuideLiveStatus | null> {
    return request<GuideLiveStatus>(`/guides/${guideId}/live-status`);
  },

  async startGuideBroadcast(guideId: string) {
    return request(`/guides/${guideId}/live-status/start`, { method: 'POST' });
  },
  async stopGuideBroadcast(guideId: string) {
    return request(`/guides/${guideId}/live-status`, { method: 'DELETE' });
  },
  async updateGuideLiveStatus(guideId: string, coords: { latitude: number; longitude: number }): Promise<LiveLocation | null> {
    return request(`/guides/${guideId}/live-status`, {
      method: 'POST',
      body: JSON.stringify(coords),
    });
  },

  // Chats
  async getChats(): Promise<ChatRoomSummary[] | null> {
    return request<ChatRoomSummary[]>('/chats');
  },

  /**
   * Open (or reopen) the enquiry thread with a trip's organizer. Safe to
   * call repeatedly — the server returns the same thread.
   */
  async openTripInquiry(tripId: string): Promise<{ chatRoomId: string; tripId: string; tripName: string } | null> {
    return request('/chats/inquiry', { method: 'POST', body: JSON.stringify({ tripId }) });
  },

  /** Organizer-only: the pre-join enquiry threads for one trip. */
  async getTripInquiries(tripId: string): Promise<TripInquiryThread[] | null> {
    return request<TripInquiryThread[]>(`/trips/${tripId}/inquiries`);
  },

  /**
   * Open (or reopen) a plain 1:1 direct-message thread with another user.
   * Safe to call repeatedly — the server returns the same thread.
   */
  async openDirectMessage(userId: string): Promise<{ chatRoomId: string } | null> {
    return request('/chats/dm', { method: 'POST', body: JSON.stringify({ userId }) });
  },

  /**
   * Real money collected across every trip the caller organizes, from
   * CAPTURED TripPaymentOrder rows only — never a guess derived from seat
   * counts. Trips with no payment activity at all are simply absent.
   */
  async getMyTripPaymentSummaries(): Promise<
    { tripId: string; collected: string; capturedCount: number; pendingCount: number }[] | null
  > {
    return request('/trips/mine/payment-summaries');
  },

  /**
   * How many unread traveller messages are waiting across every trip the
   * caller organizes — the real signal behind the Organizer role card's
   * notification badge on the home screen.
   */
  async getMyEnquiriesSummary(): Promise<{
    totalUnread: number;
    trips: { tripId: string; tripName: string; unreadCount: number }[];
  } | null> {
    return request('/trips/mine/enquiries-summary');
  },

  async getChatDetails(id: string): Promise<ChatRoomSummary | null> {
    return request<ChatRoomSummary>(`/chats/${id}`);
  },

  async getChatMessages(id: string): Promise<ChatMessage[] | null> {
    return request<ChatMessage[]>(`/chats/${id}/messages`);
  },

  /**
   * Sweep every room this device is a member of. Run on app foreground: the
   * per-room sweep only fires when a room is opened, so messages in rooms
   * the user never visits would otherwise never be marked delivered.
   */
  async markAllChatsDelivered(): Promise<{ delivered: number; rooms: number } | null> {
    return request('/chats/delivered', { method: 'POST' });
  },

  /** Catch-up sweep for one room, when it is opened. */
  async markChatDelivered(id: string): Promise<{ delivered: number } | null> {
    return request(`/chats/${id}/delivered`, { method: 'POST' });
  },

  /** Who has received and who has read one of the caller's own messages. */
  async getMessageInfo(roomId: string, messageId: string): Promise<MessageAudienceEntry[] | null> {
    return request<MessageAudienceEntry[]>(`/chats/${roomId}/messages/${messageId}/info`);
  },

  /** Sender-only, permanent. Removes the message for every participant, not just locally. */
  async deleteMessage(roomId: string, messageId: string): Promise<{ messageId: string }> {
    return request<{ messageId: string }>(`/chats/${roomId}/messages/${messageId}`, {
      method: 'DELETE',
    });
  },

  async markChatRead(id: string): Promise<MessageResponse | null> {
    return request(`/chats/${id}/read`, {
      method: 'POST',
    });
  },

  // docs/REMEDIATION.md §8.7 — real leave-group, replacing chat.tsx's
  // client-side-only list filter.
  async deleteChatRoom(id: string): Promise<{ message: string }> {
    try {
      return await request<{ message: string }>(`/chats/${id}`, {
        method: 'DELETE',
      });
    } catch {
      return await this.leaveChatRoom(id);
    }
  },

  async leaveChatRoom(id: string): Promise<{ message: string }> {
    return request<{ message: string }>(`/chats/${id}/members/me`, {
      method: 'DELETE',
    });
  },

  // Real per-room notification mute — the chat "Settings" panel's actual
  // setting, backed by ChatRoomMember.muted.
  async setChatRoomMuted(id: string, muted: boolean): Promise<{ muted: boolean } | null> {
    return request(`/chats/${id}/mute`, {
      method: 'POST',
      body: JSON.stringify({ muted }),
    });
  },

  // ── Unified Feed (Stories + Guide Reels merged) ──────
  // GET /feed returns { data: FeedItem[], meta: { cursor } } — a plain
  // `request<FeedPage>()` call returned just the item array with `.items`/
  // `.nextCursor` both undefined, so every caller's `Array.isArray(res.items)`
  // check silently failed and the merged feed (with guide reels) never
  // rendered; home-screen.tsx always fell through to stories-only. Fixed by
  // using requestWithMeta, same as getTrips' search pagination.
  async getFeed(limit: number = 20, cursor?: string): Promise<FeedPage> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set('cursor', cursor);
    const { data, meta } = await requestWithMeta<FeedItem[]>(`/feed?${params.toString()}`);
    return { items: data, nextCursor: meta?.cursor ?? null };
  },

  // ── Guide leads (public trips matching the guide's expertise) ──────
  async getGuideLeads(guideId: string): Promise<GuideLead[] | null> {
    return request<GuideLead[]>(`/guides/${guideId}/leads`);
  },


  // ── Browsing guides as a traveller ──────
  // GET /guides is public, so a logged-out visitor can browse before
  // deciding to sign up. Until now nothing in the app called it: a guide
  // could publish a full profile, packages and reels that no user of the
  // app could reach.
  async getPublicGuides(): Promise<PublicGuide[] | null> {
    return request<PublicGuide[]>('/guides');
  },

  // ── Guide quotes ──────
  async sendGuideQuote(guideId: string, input: GuideQuoteInput): Promise<SentGuideQuote | null> {
    return request<SentGuideQuote>(`/guides/${guideId}/quotes`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async getSentGuideQuotes(guideId: string): Promise<SentGuideQuote[] | null> {
    return request<SentGuideQuote[]>(`/guides/${guideId}/quotes`);
  },

  async getTripQuotes(tripId: string): Promise<ReceivedGuideQuote[] | null> {
    return request<ReceivedGuideQuote[]>(`/trips/${tripId}/quotes`);
  },

  async decideTripQuote(
    tripId: string,
    quoteId: string,
    status: Extract<QuoteStatus, 'ACCEPTED' | 'DECLINED'>,
  ): Promise<{ id: string; status: QuoteStatus } | null> {
    return request(`/trips/${tripId}/quotes/${quoteId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
  },

  // ── Guide bookings ──────
  // The backend has had these four routes all along; nothing on the client
  // called any of them, so no Booking row carrying a guideProfileId could
  // ever be created and every guide's earnings were zero by construction.
  async createGuideBooking(input: CreateBookingInput): Promise<GuideBooking | null> {
    return request<GuideBooking>('/bookings', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async getMyGuideBookings(): Promise<MyGuideBooking[] | null> {
    return request<MyGuideBooking[]>('/bookings/mine');
  },

  async getIncomingGuideBookings(): Promise<IncomingGuideBooking[] | null> {
    return request<IncomingGuideBooking[]>('/bookings/incoming');
  },

  async updateGuideBookingStatus(
    bookingId: string,
    status: Extract<BookingStatus, 'CONFIRMED' | 'CANCELLED' | 'COMPLETED'>,
  ): Promise<GuideBooking | null> {
    return request<GuideBooking>(`/bookings/${bookingId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
  },

  // ── Live Weather (at specific coordinates) ──────
  async getLiveWeather(lat: number, lon: number): Promise<LiveWeather | null> {
    return request<LiveWeather>(`/weather/live?lat=${lat}&lon=${lon}`);
  },

  // ── Trending destinations' live weather + air quality ──────
  async getTrendingWeather(): Promise<TrendingWeatherDestination[] | null> {
    return request<TrendingWeatherDestination[]>('/weather/trending');
  },

  // ── Emergency Contacts CRUD ──────
  async getMyEmergencyContacts(): Promise<EmergencyContact[] | null> {
    return request<EmergencyContact[]>('/safety/contacts');
  },

  async createEmergencyContact(data: { name: string; relation: string; phoneNumber: string }): Promise<EmergencyContact | null> {
    return request('/safety/contacts', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async deleteEmergencyContact(id: string): Promise<MessageResponse | null> {
    return request(`/safety/contacts/${id}`, {
      method: 'DELETE',
    });
  },
  // ── Trip Payments ──────────────────────────────
  async getTripPaymentOrder(joinRequestId: string): Promise<TripPaymentOrder | null> {
    const order = await request<TripPaymentOrder>(`/trip-payments/order/${joinRequestId}`);
    return order?.joinRequestStatus ? { ...order, joinRequestStatus: normalizeJoinRequestStatus(order.joinRequestStatus) } : order;
  },

  async initiateTripPayment(input: { joinRequestId: string; idempotencyKey: string }): Promise<InitiatePaymentResult | null> {
    return request<InitiatePaymentResult>('/trip-payments/initiate', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async verifyTripPayment(input: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }): Promise<VerifyPaymentResult | null> {
    return request<VerifyPaymentResult>('/trip-payments/verify', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async payTripFromWallet(input: { joinRequestId: string }): Promise<VerifyPaymentResult | null> {
    return request<VerifyPaymentResult>('/trip-payments/wallet-pay', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /** Every payment this user was a party to — as payer and as organizer. */
  async getTripReceipts(): Promise<TripReceipt[] | null> {
    return request<TripReceipt[]>('/trip-payments/receipts');
  },

  // ── Bookings: Trip Pass, allocation, cancellation ─────────────
  /** The caller's own booking on a trip — status, token, Trip Pass. */
  async getMyBooking(tripId: string): Promise<MyBooking | null> {
    return request<MyBooking>(`/trips/${tripId}/my-booking`);
  },

  async cancelBooking(tripId: string): Promise<CancelBookingResult | null> {
    return request<CancelBookingResult>(`/trips/${tripId}/cancel-booking`, { method: 'POST' });
  },

  /** Organizer: bookings awaiting allocation, plus the trip's stops/days. */
  async getPendingAllocations(tripId: string): Promise<PendingAllocations | null> {
    return request<PendingAllocations>(`/trips/${tripId}/pending-allocations`);
  },

  async verifyBookingToken(tripId: string, input: { joinRequestId: string; verificationToken: string }) {
    return request<{ joinRequestId: string; status: 'ALLOCATION_PENDING'; verified: true }>(`/trips/${tripId}/verify-token`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async approveAndAllocate(
    tripId: string,
    input: { joinRequestId: string; verificationToken?: string; allocations: AllocationSubmission[] },
  ) {
    return request<{ joinRequestId: string; status: 'CONFIRMED'; tripMemberId: string; chatRoomId: string | null }>(
      `/trips/${tripId}/approve-and-allocate`,
      { method: 'POST', body: JSON.stringify(input) },
    );
  },
};
