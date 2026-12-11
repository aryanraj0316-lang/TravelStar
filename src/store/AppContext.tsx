import { ChatUnreadTracker } from '@/lib/chat-unread';
import { SEEN_APPROVALS_KEY, needsOrganizerAction, countUnseenOrganizerRequests } from '@/lib/organizer-badge';
import { readStoryMedia } from '@/lib/story-upload';
import { uploadFileToUrl } from '@/lib/upload';
import { queryClient } from '@/lib/query-client';
import { clearAccountQueryCache } from '@/lib/query-persister';
import { safeStorage } from '@/services/storage';
import type { Money } from '@/lib/money';
import { logger } from '@/lib/logger';
import { isHiddenFromNotificationList } from '@/lib/notification-visibility';
import { registerForPushNotifications, unregisterPushNotifications } from '@/lib/push';
import { toast, errorToastMessage } from '@/lib/feedback';
import { enqueueMutation, registerMutationHandler } from '@/lib/offline-mutation-queue';
import React, { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import { router, usePathname } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { prefetchLaunchData } from '@/lib/prefetch-launch';
import { apiService, clearTokens, ApiError, type CreateTripInput, type SosTriggerResult } from '../services/api';
import { socketService } from '../services/socket';
import { eventBus } from '../services/event-bus';
import type { JoinRequestSummary, JoinRequestStatus, IncomingJoinRequest, AppNotification, ChatRoomSummary, StoryPayload, TravellerDetails } from '@/types/api';
import { ACTIVE_BOOKING_STATUSES } from '@/types/api';

export interface JoinTripOpts {
  midway?: boolean;
  fromCity?: string;
  toCity?: string;
  /** Additional travellers in this booking (including full-route group bookings). */
  familyMemberCount?: number;
  fromStopId?: string;
  toStopId?: string;
  joiningDate?: string;
  /** Ticked "I agree to the Trip Rules, Guidelines and Cancellation Policy". */
  acceptedTerms?: boolean;
  /** The traveller details form, one entry per seat. */
  travellerDetails?: TravellerDetails[];
}

// Registered once at module scope — apiService is a stable singleton, and
// these are the two REST writes queued for offline retry (see
// src/lib/offline-mutation-queue.ts for why chat messages aren't included).
registerMutationHandler('join-request', async (payload) => {
  const { tripId, ...opts } = payload as { tripId: string; midway?: boolean; fromCity?: string; toCity?: string };
  await apiService.createJoinRequest(tripId, opts);
});
registerMutationHandler('sos', async (payload) => {
  const { userName, lat, lng } = payload as { userName: string; lat: number; lng: number };
  await apiService.triggerSOS(userName, lat, lng);
});

/** A request that never reached the server (offline/timeout) is queued for
 * retry rather than rolled back — the user's optimistic UI stays as-is and
 * the write completes silently once connectivity returns. Anything else
 * (validation, auth, a real server rejection) is not retryable and should
 * roll back immediately, which callers handle themselves. */
function isOfflineFailure(e: unknown): boolean {
  return e instanceof ApiError && e.statusCode === null && e.code !== 'UNAUTHORIZED';
}

export type UserRole = 'TOURIST' | 'GUIDE' | 'ORGANIZER' | 'FAMILY_TRAVELER' | 'ADMIN';

// Client-only (no backend model) — persisted inside the Profile blob via
// updateProfile, not its own endpoint.
export interface SavedPlace {
  id: string;
  name: string;
  location: string;
  image: string;
}

export interface UserProfile {
  id?: string;
  name: string;
  avatar: string;
  gender?: string;
  role: UserRole;
  isVerified: boolean;
  guideLicenseStatus: 'NONE' | 'PENDING' | 'VERIFIED';
  walletBalance: number;
  rewardPoints: number;
  email?: string;
  phoneNumber?: string;
  emergencyContact?: string;
  /** Private booking defaults fetched from the server; never persisted in the local profile cache. */
  travellerDetails?: TravellerDetails | null;
  bio?: string;
  languages?: string;
  travelStyles?: string;
  savedPlaces?: SavedPlace[];
  selectedLanguage?: string;
  pushNotifications?: boolean;
  locationSharing?: boolean;
  /** How far this user's own SOS reaches — see Profile.sosAudienceMode. */
  sosAudienceMode?: 'TRIP_GROUP' | 'NEARBY';
  /** Only meaningful when sosAudienceMode is NEARBY. */
  sosRadiusKm?: number;
}

function profileForLocalCache(profile: UserProfile): UserProfile {
  const cached = { ...profile };
  delete cached.travellerDetails;
  return cached;
}

export interface Trip {
  id: string;
  name: string;
  creator: string;
  creatorId?: string;
  creatorAvatar?: string | null;
  isMyTrip?: boolean;
  cities: string[];
  startDate: string;
  endDate: string;
  durationDays: number;
  // Money crosses the wire as a string (docs/CONVENTIONS.md §3). This was
  // typed `number` while every Trip row arrived with a string, so anything
  // calling .toLocaleString on it silently hit String.prototype and
  // rendered the digits ungrouped.
  budget: Money;
  availableSeats: number;
  totalSeats: number;
  meetingPoint: string;
  guideIncluded: boolean;
  foodIncluded: boolean;
  hotelIncluded?: boolean;
  cabIncluded?: boolean;
  privacy: 'PUBLIC' | 'PRIVATE' | 'INVITE_ONLY';
  membersCount: number;
  coverImage?: string | null;
  category?: string;
  travelStyle?: string;
  coordinates?: { latitude: number; longitude: number; name: string }[];
  chatRoomId?: string;
}

// A trip the current user is a confirmed TripMember on, returned by
// GET /trips/mine (docs/REMEDIATION.md §8.11). `status` is derived
// server-side from the trip's dates, never stored — see that route.
export interface MyTripBooking extends Trip {
  status: 'ONGOING' | 'UPCOMING' | 'COMPLETED';
  joinedAt: string;
  memberRole: 'MEMBER' | 'ORGANIZER' | 'CO_LEAD';
}

// Full destination-detail content from GET /destinations/:id
// (docs/REMEDIATION.md §8.19). No `reviews` field — there is no real
// review-authoring feature yet (§8.14, not built).
export interface DestinationDetail {
  id: string;
  name: string;
  tags: string;
  location?: string | null;
  rating: number;
  image: string;
  description: string;
  gallery: string[];
  specialties: { icon: string; title: string; desc: string }[];
}

export interface Guide {
  id: string;
  name: string;
  avatar: string;
  rating: number;
  reviewsCount: number;
  expertise: string[];
  languages: string[];
  hourlyRate: number;
  dailyRate: number;
  verified: boolean;
}

export interface Message {
  id: string;
  senderName: string;
  senderRole: string;
  senderAvatar?: string | null;
  avatar?: string | null;
  content: string;
  timestamp: string;
  createdAt?: string;
  mediaType?: 'NONE' | 'IMAGE' | 'VOICE' | 'LOCATION';
  mediaUrl?: string;
  /** Set only when mediaType is 'LOCATION' — the socket payload always
   *  carries these for a location message even before this field existed
   *  on this type, since it's a spread of the raw server payload. */
  latitude?: number | null;
  longitude?: number | null;
  roomId?: string;
  senderId?: string;
  isSystem?: boolean;
  /** Set when this message's room is a pre-join enquiry thread — carried
   *  through from the socket payload so chat.tsx can tell, on a brand-new
   *  thread's very first message, whether it belongs to the organizer's
   *  own side without waiting on a GET /chats refetch. */
  inquiryTripId?: string | null;
  inquiryOrganizerId?: string | null;
}

export interface SOSAlert {
  id: string;
  /** Who raised it — only they get the stand-down control. */
  userId?: string;
  userName: string;
  latitude: number;
  longitude: number;
  timestamp: string;
  status: 'ACTIVE' | 'RESOLVED';
  /** What they said was wrong when they raised it. */
  message?: string | null;
  /** What they said when standing it down. */
  resolutionNote?: string | null;
}

export type StoryMediaType = 'IMAGE' | 'VIDEO';

export interface Story {
  userId?: string | null;
  id: string;
  authorName: string;
  authorAvatar: string;
  title: string;
  content: string;
  /** Poster frame for a VIDEO story; the image itself on older image-only
   *  rows that predate `mediaUrl`. */
  coverImg: string;
  /** The uploaded asset (image or video). Null on rows created before
   *  video support — resolve as `mediaUrl ?? coverImg`. */
  mediaUrl?: string | null;
  mediaType?: StoryMediaType;
  likesCount: number;
  location: string;
  createdAt: string;
}

export type NewStoryInput = Pick<Story, 'title' | 'content'> &
  Partial<Pick<Story, 'coverImg' | 'location'>> & {
    /** Local uri of the picked asset. For a video this is uploaded through
     *  the presigned-URL path — never the base64 direct path, which is
     *  image-sized. */
    mediaUri?: string;
    mediaType?: StoryMediaType;
  };

/**
 * Per-collection load state, so a screen can render §0.2.5's four states
 * instead of an ambiguous empty array. Before this existed, a failed fetch
 * left the previous (fabricated) seed data on screen and logged a warning —
 * see docs/REMEDIATION.md §0.2 rule 4.
 */
export type LoadStatus = 'loading' | 'ready' | 'error';

export interface DataStatus {
  trips: LoadStatus;
  guides: LoadStatus;
  stories: LoadStatus;
}

interface AppContextType {
  currentRole: UserRole;
  setCurrentRole: (role: UserRole) => void;
  profile: UserProfile;
  updateProfile: (profile: Partial<UserProfile>) => Promise<UserProfile | null>;
  isLoggedIn: boolean;
  sessionRestored: boolean;
  /** True once the one-time first-launch onboarding flow has been shown
   *  (completed or skipped) and persisted locally. Meaningless before
   *  `sessionRestored` — see the hydrate effect below. */
  hasOnboarded: boolean;
  completeOnboarding: () => void;
  login: () => void;
  logout: () => void;
  trips: Trip[];
  addTrip: (trip: CreateTripInput) => Promise<Trip | null>;
  /**
   * Books a trip (POST /interactions/join-request). Resolves with the
   * server's booking row — PAYMENT_PENDING for a paid trip, which the
   * caller sends to the payment screen; PENDING for a free one — or null
   * when it failed or was queued offline.
   */
  joinTrip: (tripId: string, opts?: JoinTripOpts) => Promise<JoinRequestSummary | null>;
  cancelJoinRequest: (tripId: string) => void;
  guides: Guide[];
  messages: Message[];
  sendMessage: (
    content: string,
    mediaType?: 'NONE' | 'IMAGE' | 'VOICE' | 'LOCATION',
    mediaUrl?: string,
    coords?: { latitude: number; longitude: number } | null,
  ) => void;
  setTyping: (isTyping: boolean) => void;
  typingUser: { roomId: string; userId: string; userName: string; userAvatar?: string | null; isTyping: boolean } | null;
  sosAlerts: SOSAlert[];
  refreshSosAlerts: () => void;
  /**
   * Resolves with what the server says actually happened — who was reached,
   * and its own wording for it — or null when the alert could not be
   * delivered (offline, queued, or failed). Callers that only want to fire
   * it can ignore the result.
   */
  triggerSOS: (lat: number, lng: number, fix?: { accuracyMeters?: number | null; capturedAt?: string; isStale?: boolean; message?: string }) => Promise<SosTriggerResult | null>;
  resolveSOS: (id: string, resolutionNote?: string) => void;
  activeRoomId: string | null;
  setActiveRoomId: (id: string | null) => void;
  navbarHidden: boolean;
  setNavbarHidden: (hidden: boolean) => void;
  storiesList: Story[];
  addStory: (storyData: NewStoryInput) => void;
  deleteStory: (storyId: string) => Promise<boolean>;
  deletedStoryIds: Set<string>;
  requestedTrips: Set<string>;
  setRequestedTrips: React.Dispatch<React.SetStateAction<Set<string>>>;
  /**
   * The requester's own join request for each trip they have requested to
   * join, keyed by tripId — the real booking status (PENDING /
   * PAYMENT_PENDING / PAYMENT_COMPLETED / ALLOCATION_PENDING / CONFIRMED /
   * REJECTED / CANCELLED / REFUNDED), not just membership in `requestedTrips`. Added
   * because `requestedTrips` alone cannot distinguish "still waiting" from
   * "the organizer already approved this" — see TripDetailModal.tsx.
   */
  joinRequestStatuses: Map<string, JoinRequestSummary>;
  reloadJoinRequests: () => void;
  refreshTrips: () => void;
  pendingRequestsCount: number;
  reloadIncomingRequestsCount: () => void;
  hasUnreadChat: boolean;
  /** User ids with a live connection right now. */
  onlineUserIds: Set<string>;
  clearChatUnread: () => void;
  checkUnreadChats: () => void;
  markChatRoomRead: (roomId: string) => Promise<void>;
  checkUnreadNotifications: () => void;
  hasUnreadNotification: boolean;
  setHasUnreadNotification: (hasUnread: boolean) => void;
  clearNotificationUnread: () => void;
  dataStatus: DataStatus;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

// What logout resets to. A logged-out session must not carry forward any
// previous user's id, avatar, bio, wallet balance, or contact info — see
// docs/REMEDIATION.md §2.12.
const GUEST_PROFILE: UserProfile = {
  name: 'Guest Traveler',
  avatar: '',
  role: 'TOURIST',
  isVerified: false,
  guideLicenseStatus: 'NONE',
  walletBalance: 0,
  rewardPoints: 0,
};

// What the organizer still has to act on: a free-trip request to accept or
// decline, or a paid booking to verify and allocate.

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentRole, setCurrentRole] = useState<UserRole>('TOURIST');
  const [requestedTrips, setRequestedTrips] = useState<Set<string>>(new Set());
  const [joinRequestStatuses, setJoinRequestStatuses] = useState<Map<string, JoinRequestSummary>>(new Map());
  const [pendingRequestsCount, setPendingRequestsCount] = useState<number>(0);
  const [hasUnreadChat, setHasUnreadChat] = useState<boolean>(false);
  const unreadTracker = useRef(new ChatUnreadTracker());
  const readInFlight = useRef(new Map<string, Promise<void>>());
  const readAgain = useRef(new Set<string>());
  const pathname = usePathname();
  // User ids with a live socket connection right now. Fed by a snapshot on
  // connect plus deltas, so "online" means actually connected rather than
  // being inferred from a seat count.
  const [onlineUserIds, setOnlineUserIds] = useState<Set<string>>(new Set());
  // Room ids of this user's own-organizer side of a pre-join enquiry
  // thread — populated whenever chat rooms are fetched, and consulted by
  // the real-time message/addedToChat handlers below so those threads
  // never light up the Chat tab's unread dot, matching checkUnreadChats
  // and chat.tsx's own inbox filter.
  const organizerInquiryRoomIdsRef = useRef<Set<string>>(new Set());
  // Read by the socket handlers, which are subscribed once per login and so
  // cannot close over `trips`/`profile.id` without going stale.
  const tripsRef = useRef<Trip[]>([]);
  const profileIdRef = useRef<string>('');

  /**
   * Whether a chat room is the organizer's own side of a pre-join enquiry.
   * `isMyOrganizerInquiry` is the server's answer; the trips lookup is the
   * fallback for a server that predates that field, using `inquiryTripId`,
   * which GET /chats has always returned.
   */
  const isOrganizerEnquiry = useCallback(
    (room: { isMyOrganizerInquiry?: boolean; inquiryTripId?: string | null }) => {
      if (room.isMyOrganizerInquiry) return true;
      const myId = profileIdRef.current;
      if (!room.inquiryTripId || !myId) return false;
      return tripsRef.current.some((t) => t.id === room.inquiryTripId && t.creatorId === myId);
    },
    [],
  );
  // docs/REMEDIATION.md §8.7 — the last 'userTyping' event received, for
  // whichever room it was in. chat.tsx filters this down to the room it
  // currently has open; null once that room's typing indicator has cleared.
  const [typingUser, setTypingUser] = useState<{
    roomId: string;
    userId: string;
    userName: string;
    userAvatar?: string | null;
    isTyping: boolean;
  } | null>(null);
  const [hasUnreadNotification, setHasUnreadNotification] = useState<boolean>(false);
  const activeTabNameRef = useRef<string>('index');

  // activeTabNameRef will be synced in the tabChanged listener below checkUnreadChats
  // Placeholder shown only until the real profile loads (or the session
  // restores as logged-out, at which point this is what it settles on
  // anyway). Reuses GUEST_PROFILE itself rather than a second hand-typed
  // copy — this used to hardcode the name 'Aarav Sharma' and a stock photo
  // here, a specific fake identity that could flash on a cold launch before
  // the real profile (or the logged-out state) resolved. `walletBalance`/
  // `rewardPoints` used to be fabricated non-zero numbers (2450.0 / 120)
  // here too — a real fresh wallet always starts at 0 (backend/src/api/
  // routes/auth.ts's register route), so a fabricated balance could flash
  // before the real fetch resolves. `isVerified: true` was also wrong for
  // the same reason: nothing is verified before a real profile says so.
  const [profile, setProfile] = useState<UserProfile>(GUEST_PROFILE);

  const [isLoggedIn, setIsLoggedIn] = useState(false);
  // True once the local session read (isLoggedIn/savedProfile from
  // storage) has settled — see the hydrate effect below and §7.5.
  const [sessionRestored, setSessionRestored] = useState(false);
  const [hasOnboarded, setHasOnboarded] = useState(false);

  // Onboarding is shown once per device; the choice is persisted so it
  // never reappears on later launches.
  const completeOnboarding = useCallback(() => {
    setHasOnboarded(true);
    safeStorage.setItem('hasOnboarded', 'true').catch((e) => logger.warn('[Onboarding] Failed to persist:', e));
  }, []);

  // Declared here (rather than down by the other chat/SOS state, where they
  // used to live) because `logout` below reads their setters — the React
  // Compiler requires a value be declared before any hook that closes over
  // it, even though the runtime closure itself was always safe.
  // No mock seed on `messages` on purpose: these used to be three hardcoded
  // messages with no roomId, which meant they rendered in whichever chat
  // room was currently open (docs/REMEDIATION.md §3.6). Real history loads
  // via GET /chats/:id/messages; this array only accumulates live socket
  // deltas.
  const [messages, setMessages] = useState<Message[]>([]);
  const [sosAlerts, setSosAlerts] = useState<SOSAlert[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const resolvedAlertTrackerRef = useRef<Map<string, number>>(new Map());

  const login = useCallback(() => {
    setIsLoggedIn(true);
    safeStorage.setItem('isLoggedIn', 'true').catch((e) => logger.warn('[Auth] Failed to persist login state:', e));
    // Register this device for push (docs/REMEDIATION.md §8.18). Fire and
    // forget: registration handles its own errors and returns a status
    // rather than throwing, and a push problem must never block a login.
    void registerForPushNotifications().then((result) => {
      if (result.status !== 'registered') {
        logger.log('[Push] Not registered for push notifications:', result.status);
      }
    });
  }, []);

  // Logout clears every trace of the previous session: revokes it server-side,
  // wipes all local storage keys (tokens + cached profile), resets in-memory
  // state to a genuine guest default (not a partially-cleared copy of the
  // previous user), and disconnects the socket. See docs/REMEDIATION.md §2.12
  // — the old version kept id/avatar/bio/walletBalance/emergencyContact on
  // disk after "logging out".
  const logout = useCallback(() => {
    clearAccountQueryCache();
    setIsLoggedIn(false);
    // Drop this device's push token first — otherwise a signed-out phone
    // keeps receiving the previous account's notifications (§8.18).
    void unregisterPushNotifications();
    setRequestedTrips(new Set());
    setPendingRequestsCount(0);
    setActiveRoomId(null);
    setMessages([]);
    unreadTracker.current.reset();
    readInFlight.current.clear();
    readAgain.current.clear();
    profileIdRef.current = '';
    setHasUnreadChat(false);
    setSosAlerts([]);
    setProfile(GUEST_PROFILE);
    socketService.disconnect();

    apiService
      .logout()
      .catch((e) => logger.warn('[Auth] Server-side logout failed (clearing local session anyway):', e));

    Promise.all([clearTokens(), safeStorage.removeItem('isLoggedIn'), safeStorage.removeItem('savedProfile'), safeStorage.removeItem('savedStories')]).catch(
      (e) => logger.warn('[Auth] Failed to fully clear local session:', e),
    );
  }, []);

  useEffect(() => {
    const unsub = eventBus.on('sessionExpired', () => {
      logout();
    });
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Adjusted during render (see profile.tsx's identical pattern) rather than
  // in the effect below, which stays for the actual network side effect
  // only — react-hooks/set-state-in-effect flags a synchronous setProfile
  // call in an effect body. Never writes a role change from an
  // unauthenticated session — this used to fire unconditionally on every
  // mount, including logged out, and (before §2.3's fix) mutated whichever
  // profile the server last saw.
  const [prevRoleSync, setPrevRoleSync] = useState({ role: currentRole, loggedIn: isLoggedIn });
  if (isLoggedIn && (currentRole !== prevRoleSync.role || isLoggedIn !== prevRoleSync.loggedIn)) {
    setPrevRoleSync({ role: currentRole, loggedIn: isLoggedIn });
    setProfile((prev) => ({ ...prev, role: currentRole }));
  }

  useEffect(() => {
    if (!isLoggedIn) return;
    apiService
      .updateProfile({ role: currentRole })
      .catch((e) => logger.warn('[Profile] Failed to sync role change:', e));
  }, [currentRole, isLoggedIn]);

  // No hardcoded seed (docs/REMEDIATION.md §0.2 rule 4). This used to hold
  // fabricated trips with invented organizers, prices, seat counts and
  // meeting points. They were rendered by home-screen, map, and
  // group-organizer as real, bookable trips whenever GET /trips failed or
  // returned an empty list — and a join request against `trip-1` targets a
  // trip id that does not exist in any database.
  const [trips, setTrips] = useState<Trip[]>(() => queryClient.getQueryData<Trip[]>(queryKeys.trips()) ?? []);



  // Mirrored into refs so the socket handlers — subscribed once per login —
  // can answer "is this room my own enquiry thread?" against current data
  // instead of whatever was loaded when they were wired up.
  useEffect(() => {
    tripsRef.current = trips;
  }, [trips]);
  useEffect(() => {
    profileIdRef.current = profile.id ?? '';
  }, [profile.id]);

  // No hardcoded seed (docs/REMEDIATION.md §0.2 rule 4). This used to hold
  // three fabricated guides — invented names, Unsplash avatars, invented
  // ratings and rates, and `verified: true` on all three. "Verified Guide"
  // is the trust signal users pay on (§2.6), so rendering fake verified
  // guides whenever GET /guides failed was the worst instance of this bug.
  //
  // On useQuery (REMEDIATION.md §6.3 follow-up) rather than useState+effect:
  // unlike trips/sosAlerts/storiesList, nothing else in the app mutates this
  // list optimistically or pushes into it from a socket event, so there's no
  // second source of truth to keep in sync — a plain query is a strict
  // improvement (caching, refetch-on-reconnect) with no entanglement risk.
  const {
    data: guides = [],
    isLoading: guidesLoading,
    isError: guidesErrored,
  } = useQuery({
    queryKey: queryKeys.guides(),
    queryFn: async () => (await apiService.getGuides()) ?? [],
  });

  // No hardcoded seed (docs/REMEDIATION.md §0.2 rule 4). This used to hold
  // two fabricated stories with invented authors, captions and Unsplash
  // cover images, which stayed on screen — presented as real posts by real
  // people — whenever GET /stories failed or legitimately returned nothing.
  const [storiesList, setStoriesList] = useState<Story[]>([]);
  useEffect(() => {
    const prune = () => setStoriesList((stories) => stories.filter((story) => Date.parse(story.createdAt) > Date.now() - 86_400_000));
    const timer = setInterval(prune, 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => eventBus.on('safetyChanged', () => setStoriesList([])), []);
  const [deletedStoryIds, setDeletedStoryIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    safeStorage.getItem('deletedStoryIds').then((val) => {
      if (val) {
        try {
          const parsed = JSON.parse(val);
          if (Array.isArray(parsed)) {
            setDeletedStoryIds(new Set(parsed));
          }
        } catch {}
      }
    });
  }, []);


  const [dataStatus, setDataStatus] = useState<Omit<DataStatus, 'guides'>>({
    trips: queryClient.getQueryData(queryKeys.trips()) !== undefined ? 'ready' : 'loading',
    stories: 'loading',
  });
  // Restore the last trip list as soon as the persisted query cache hydrates.
  // A background refresh still replaces it with the server's current data.
  useEffect(() => queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.queryKey.length !== 1 || event.query.queryKey[0] !== 'trips') return;
    const cached = event.query.state.data as Trip[] | undefined;
    if (cached) {
      setTrips(cached);
      setDataStatus((previous) => ({ ...previous, trips: 'ready' }));
    }
  }), []);

  const [navbarHidden, setNavbarHidden] = useState(false);

  // Declared here (rather than down by the effects that call them, where
  // they used to live) so the React Compiler can see them declared before
  // the mount/reactive effects below close over them.
  const reloadJoinRequests = useCallback(() => {
    if (!isLoggedIn) return;
    apiService
      .getJoinRequests()
      .then((reqs) => {
        if (reqs && reqs.length > 0) {
          const tripIds = reqs
            .filter((r: JoinRequestSummary) => ACTIVE_BOOKING_STATUSES.includes(r.status))
            .map((r: JoinRequestSummary) => r.tripId);
          setRequestedTrips(new Set(tripIds));
          // Keyed by tripId, carrying the real status — see joinRequestStatuses'
          // doc comment. This is what fixed the "still shows 'awaiting
          // organizer' after approval" bug: TripDetailModal now reads the
          // actual status here instead of only checking requestedTrips.has().
          setJoinRequestStatuses(new Map(reqs.map((r: JoinRequestSummary) => [r.tripId, r])));
        } else {
          setRequestedTrips(new Set());
          setJoinRequestStatuses(new Map());
        }
      })
      .catch((e) => logger.warn('[Trips] Reload join requests failed:', e));
  }, [isLoggedIn]);

  const refreshTrips = useCallback(() => {
    apiService
      .getTrips()
      .then((remoteTrips) => {
        if (!remoteTrips) {
          setTrips([]);
          setDataStatus((prev) => ({ ...prev, trips: 'ready' }));
          return;
        }
        // Deduplicate remote trips by ID and name
        const seenIds = new Set<string>();
        const seenNames = new Set<string>();
        const unique = remoteTrips.filter((t) => {
          if (!t) return false;
          const idKey = t.id ? String(t.id).trim() : '';
          const nameKey = t.name ? t.name.trim().toLowerCase() : '';
          if (idKey && seenIds.has(idKey)) return false;
          if (nameKey && seenNames.has(nameKey)) return false;
          if (idKey) seenIds.add(idKey);
          if (nameKey) seenNames.add(nameKey);
          return true;
        });
        // Only the authoritative id check backfills the viewer's own
        // avatar onto a trip missing one — the previous version also
        // matched whenever the organizer's display name merely *contained*
        // the viewer's own name as a substring (and matched everything
        // when the viewer's name was empty), which stamped the viewer's
        // own DP onto other people's trips as if they were the organizer.
        const enriched = unique.map((t) => {
          if (!t.creatorAvatar && profile && (t.isMyTrip || (profile.id && t.creatorId === profile.id))) {
            return { ...t, creatorAvatar: profile.avatar || null };
          }
          return t;
        });
        setTrips(enriched);
        queryClient.setQueryData(queryKeys.trips(), enriched);
        setDataStatus((prev) => ({ ...prev, trips: 'ready' }));
      })
      .catch((e) => {
        logger.warn('[Trips] Refresh failed:', e);
        setDataStatus((prev) => ({ ...prev, trips: 'error' }));
      });
  }, []);

  // The server lists only the alerts this user was sent, and only when
  // signed in, so a signed-out device has nothing to fetch.
  const refreshSosAlerts = useCallback(() => {
    if (!isLoggedIn) return;
    apiService
      .getSOSAlerts()
      .then((alerts) => {
        if (alerts) {
          setSosAlerts(alerts.filter((a) => a.status === 'ACTIVE' || String(a.status).toUpperCase() === 'ACTIVE'));
        }
      })
      .catch((e) => logger.warn('[Safety] Refresh SOS alerts failed:', e));
  }, [isLoggedIn]);

  const reloadIncomingRequestsCount = useCallback(() => {
    if (!isLoggedIn) return;
    apiService
      .getIncomingRequests()
      .then(async (reqs) => {
        if (reqs && reqs.length > 0) {
          try {
            const savedApprovals = await safeStorage.getItem(SEEN_APPROVALS_KEY);
            const seenIds: unknown = savedApprovals ? JSON.parse(savedApprovals) : [];
            const seenSet = new Set<string>(Array.isArray(seenIds) ? seenIds.filter((id): id is string => typeof id === 'string') : []);
            const pending = countUnseenOrganizerRequests(reqs, seenSet);
            setPendingRequestsCount(pending);
          } catch {
            const pending = reqs.filter((r: IncomingJoinRequest) => needsOrganizerAction(r.status)).length;
            setPendingRequestsCount(pending);
          }
        } else {
          setPendingRequestsCount(0);
        }
      })
      .catch(() => {
        setPendingRequestsCount(0);
      });
  }, [isLoggedIn]);


  const clearNotificationUnread = useCallback(() => {
    setHasUnreadNotification(false);
  }, []);

  const checkUnreadNotifications = useCallback(() => {
    if (!isLoggedIn) {
      setHasUnreadNotification(false);
      return;
    }
    apiService
      .getNotifications()
      .then((notifs) => {
        if (notifs && notifs.length > 0) {
          // Same rule as the Notifications page and the server's count.
          const hasAnyUnread = notifs.some(
            (n: AppNotification) => n.unread === true && !isHiddenFromNotificationList(n),
          );
          setHasUnreadNotification(hasAnyUnread);
        } else {
          setHasUnreadNotification(false);
        }
      })
      .catch((e) => logger.warn('[Notifications] Unread check failed:', e));
  }, [isLoggedIn]);

  useEffect(() => eventBus.on('demoVisibilityChanged', () => {
    // Discard local and query-backed copies before refetching. A user whose
    // allowlist was revoked must not keep seeing stale content on this device.
    clearAccountQueryCache();
    setTrips([]);
    setStoriesList([]);
    setSosAlerts([]);
    setRequestedTrips(new Set());
    setJoinRequestStatuses(new Map());
    setPendingRequestsCount(0);
    refreshTrips();
    reloadJoinRequests();
    reloadIncomingRequestsCount();
    refreshSosAlerts();
    void apiService.getStories().then((stories) => setStoriesList(stories ?? []))
      .catch((error) => logger.warn('[DemoVisibility] Story refresh failed:', error));
    void safeStorage.removeItem('savedStories').catch((error) => logger.warn('[DemoVisibility] Could not clear saved stories:', error));
  }), [refreshTrips, reloadJoinRequests, reloadIncomingRequestsCount, refreshSosAlerts]);

  useEffect(() => eventBus.on('guideListingsChanged', () => { void queryClient.invalidateQueries({ queryKey: queryKeys.guides() }); }), []);

  useEffect(() => eventBus.on('profileChanged', ({ userId }) => {
    if (!isLoggedIn) return;
    // Queries include identities across trips, guides, reviews, bookings,
    // members and the feed. Inactive queries become stale for their next visit.
    void queryClient.invalidateQueries();
    refreshTrips();
    reloadJoinRequests();
    refreshSosAlerts();
    if (!userId || userId === profile.id) {
      void apiService.getProfile().then((saved) => {
        if (!saved) return;
        setProfile(saved);
        setStoriesList((stories) => stories.map((story) => story.userId === saved.id
          ? { ...story, authorName: saved.name, authorAvatar: saved.avatar } : story));
        void safeStorage.setItem('savedProfile', JSON.stringify(profileForLocalCache(saved))).catch((e) => logger.warn('[Profile] Local sync failed:', e));
      }).catch((e) => logger.warn('[Profile] Identity refresh failed:', e));
    }
  }), [isLoggedIn, profile.id, refreshTrips, reloadJoinRequests, refreshSosAlerts]);

  const checkUnreadChats = useCallback(() => {
    if (!isLoggedIn || !profile.id || profileIdRef.current !== profile.id) return;
    const ticket = unreadTracker.current.beginSnapshot();
    apiService.getChats().then(rooms => {
      const visible = (rooms ?? []).filter(room => !isOrganizerEnquiry(room));
      if (unreadTracker.current.applySnapshot(visible, ticket)) {
        organizerInquiryRoomIdsRef.current = new Set((rooms ?? []).filter(isOrganizerEnquiry).map(room => room.id));
        setHasUnreadChat(unreadTracker.current.hasUnread);
        queryClient.setQueryData(queryKeys.chats(), rooms ?? []);
      }
    }).catch(e => logger.warn('[Chats] Unread check failed:', e));
  }, [isLoggedIn, profile.id, isOrganizerEnquiry]);
  const markChatRoomRead = useCallback((roomId: string): Promise<void> => {
    if (!isLoggedIn || !profile.id || profileIdRef.current !== profile.id) return Promise.resolve();
    const current = readInFlight.current.get(roomId);
    if (current) { readAgain.current.add(roomId); return current; }
    const account = profile.id;
    unreadTracker.current.beginRead(roomId);
    setHasUnreadChat(unreadTracker.current.hasUnread);
    const pending = (async () => {
      try {
        do { readAgain.current.delete(roomId); await apiService.markChatRead(roomId); }
        while (readAgain.current.has(roomId) && profileIdRef.current === account);
      } finally {
        if (profileIdRef.current === account) {
          readInFlight.current.delete(roomId);
          readAgain.current.delete(roomId);
          unreadTracker.current.finishRead(roomId);
          setHasUnreadChat(unreadTracker.current.hasUnread);
          checkUnreadChats(); checkUnreadNotifications();
          void queryClient.invalidateQueries({ queryKey: queryKeys.notifications() });
        }
      }
    })();
    readInFlight.current.set(roomId, pending);
    return pending;
  }, [isLoggedIn, profile.id, checkUnreadChats, checkUnreadNotifications]);
  const clearChatUnread = checkUnreadChats;
  useEffect(() => {
    unreadTracker.current.reset();
    void Promise.resolve().then(checkUnreadChats);
    if (!isLoggedIn || !profile.id) return;
    const timer = setInterval(() => {
      if (AppState.currentState !== 'active') return;
      void socketService.connect();
      checkUnreadChats();
    }, 20_000);
    return () => { clearInterval(timer); unreadTracker.current.reset(); };
  }, [isLoggedIn, profile.id, checkUnreadChats]);
  useEffect(() => eventBus.on('chatConnectionRestored', checkUnreadChats), [checkUnreadChats]);
  useEffect(() => {
    activeTabNameRef.current = pathname === '/chat' ? 'chat' : pathname;
    checkUnreadChats();
  }, [pathname, checkUnreadChats]);

  useEffect(() => {
    const unsub = eventBus.on('tabChanged', (name: string) => {
      activeTabNameRef.current = name;
      if (name !== 'chat') {
        checkUnreadChats();
      }
    });
    return unsub;
  }, [checkUnreadChats]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        checkUnreadChats();
        checkUnreadNotifications();
        reloadIncomingRequestsCount();
        // Coming back to the foreground is the moment this device really
        // has everything that arrived while it was away. Without this,
        // messages in rooms the user never opens stay undelivered and
        // their sender's ticks never advance past one.
        if (isLoggedIn) {
          apiService
            .markAllChatsDelivered()
            .catch((e) => logger.warn('[Chat] Delivery sweep failed:', e));
        }
      }
    });
    return () => sub.remove();
  }, [checkUnreadChats, checkUnreadNotifications, reloadIncomingRequestsCount, isLoggedIn]);

  // ── One-time mount: hydrate auth, profile, socket, guides, wallet, SOS, stories ──
  useEffect(() => {
    // Hydrate local auth status and saved profile. sessionRestored flips
    // once both local reads have settled (success or failure) — the root
    // layout's splash screen waits on it (REMEDIATION.md §7.5) so it never
    // hides before we actually know whether the user is logged in. This is
    // deliberately NOT gated on the remote getProfile() call below, which
    // keeps running in the background and can be slow or fail offline —
    // local storage is fast and authoritative enough for "logged in or
    // not"; waiting on the network here would just make the splash hang.
    void Promise.allSettled([
      safeStorage.getItem('isLoggedIn').then((val) => {
        if (val === 'true') {
          setIsLoggedIn(true);
          // A signed-in user has been past onboarding already.
          setHasOnboarded(true);
        }
      }),
      // Story results can become restricted while this app is closed. Never
      // hydrate their content from device storage.
      safeStorage.removeItem('savedStories'),
      safeStorage.getItem('savedProfile').then((val) => {
        if (val) {
          setProfile(profileForLocalCache(JSON.parse(val) as UserProfile));
        }
      }),
      safeStorage.getItem('hasOnboarded').then((val) => {
        if (val === 'true') setHasOnboarded(true);
      }),
    ]).then((results) => {
      results.forEach((r) => {
        if (r.status === 'rejected') logger.warn('[Hydrate] Reading local session failed:', r.reason);
      });
      setSessionRestored(true);
    });

    // Auto-sign-in from backend profile (only on initial load). A 401 here
    // just means there's no valid session yet (the common case pre-login) —
    // that's expected and quiet, not an error to surface.
    apiService
      .getProfile()
      .then((remoteProfile) => {
        if (remoteProfile) {
          setProfile((prev) => {
            const merged = { ...prev, ...remoteProfile };
            if (merged.email && merged.email !== 'aarav@example.com' && merged.name !== 'Guest Traveler') {
              setIsLoggedIn(true);
            }
            safeStorage
              .setItem('savedProfile', JSON.stringify(profileForLocalCache(merged)))
              .catch((e) => logger.warn('[Hydrate] Failed to persist merged profile locally:', e));
            return merged;
          });
        }
      })
      .catch((e) => logger.warn('[Hydrate] Profile fetch failed (no session yet, or offline):', e));

    apiService
      .getSOSAlerts()
      .then((alerts) => {
        setSosAlerts(alerts ?? []);
      })
      .catch((e) => logger.warn('[Hydrate] SOS alerts fetch failed:', e));

    apiService
      .getStories()
      .then((remoteStories) => {
        setStoriesList(remoteStories ?? []);
        setDataStatus((prev) => ({ ...prev, stories: 'ready' }));
      })
      .catch((e) => {
        logger.warn('[Hydrate] Stories fetch failed:', e);
        setDataStatus((prev) => ({ ...prev, stories: 'error' }));
      });

    // Trips load on mount for everyone, not only once a session exists.
    // GET /trips is a public read (backend/src/middleware/auth.ts's
    // PUBLIC_GET_EXACT) and the app is browse-before-login, but the only
    // call site used to be the reactive effect below, which returns early
    // while logged out — so a guest's `dataStatus.trips` stayed 'loading'
    // for the life of the session and every trips section rendered a
    // skeleton forever (CONVENTIONS.md §6: no screen may show a spinner
    // forever). The reactive effect still re-runs this after login so
    // `isMyTrip` gets recomputed with the caller's token.
    refreshTrips();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only hydration; refreshTrips is a stable useCallback with no deps
  }, []);

  // ── Reactive: refresh trips, join requests, and socket when login/room changes ──
  useEffect(() => {
    if (!isLoggedIn || !profile.id) {
      socketService.disconnect();
      return;
    }

    // connect() is async but handles its own errors internally (see
    // socket.ts) and never rejects in a way this caller needs to react to.
    void socketService.connect();
    if (activeRoomId) {
      socketService.joinRoom(activeRoomId);
    }

    // Warm stories feed + chat inbox before the user opens those screens,
    // then join the same rooms so messages arrive in the background.
    void prefetchLaunchData().then(() => {
      const rooms = queryClient.getQueryData<ChatRoomSummary[]>(queryKeys.chats()) ?? [];
      if (rooms.length === 0) return;
      rooms.forEach((r) => socketService.joinRoom(r.id));
      organizerInquiryRoomIdsRef.current = new Set(
        rooms.filter((r) => isOrganizerEnquiry(r)).map((r) => r.id),
      );
      checkUnreadChats();
    });

    refreshTrips();
    reloadJoinRequests();
    reloadIncomingRequestsCount();
    refreshSosAlerts();

    // Real-time socket subscriptions
    const unsubMsg = socketService.onMessage((data) => {
      if (data && data.message) {
        const msgWithRoom = {
          ...data.message,
          roomId: data.roomId,
          inquiryTripId: data.inquiryTripId ?? null,
          inquiryOrganizerId: data.inquiryOrganizerId ?? null,
        };
        setMessages((prev) => {
          if (prev.some((m) => m.id === msgWithRoom.id)) return prev;
          return [...prev, msgWithRoom];
        });

        // Set unread chat dot and trigger in-app notification banner
        // only when a real person (not me and not system) messages
        const isOwn = profile?.id && data.message.senderId === profile.id;
        const isSystem = !!(data.message.isSystem || data.message.senderRole === 'SYSTEM' || data.message.senderName === 'System');
        // The organizer's own side of a pre-join enquiry thread never
        // surfaces in the Chat tab, so a traveller's message into it must
        // not light up that tab's dot or banner either — that pipeline
        // already runs separately, through notifyTripEnquiry's own
        // notification/push deep-linking into the organizer portal. The
        // socket payload itself now carries inquiryOrganizerId, so a
        // brand-new thread's very first message is recognized immediately
        // rather than only after organizerInquiryRoomIdsRef next catches up
        // from a GET /chats refetch.
        const isMyOrganizerInquiryRoom =
          (!!data.inquiryTripId && !!profile?.id && data.inquiryOrganizerId === profile.id) ||
          isOrganizerEnquiry({ inquiryTripId: data.inquiryTripId }) ||
          organizerInquiryRoomIdsRef.current.has(data.roomId);
        if (isMyOrganizerInquiryRoom) {
          organizerInquiryRoomIdsRef.current.add(data.roomId);
        }
        if (!isOwn && !isSystem && !isMyOrganizerInquiryRoom) {
          if (!unreadTracker.current.matches(data.roomId, activeRoomId) || activeTabNameRef.current !== 'chat' || AppState.currentState !== 'active') {
            unreadTracker.current.receive(data.roomId);
            setHasUnreadChat(unreadTracker.current.hasUnread);

            if (!data.guideAssignmentId) eventBus.emit('inAppNotification', {
              id: data.message.id || `msg-${Date.now()}`,
              title: data.message.senderName || 'New Message',
              content:
                data.message.content ||
                (data.message.mediaType === 'IMAGE'
                  ? 'Sent a photo'
                  : data.message.mediaType === 'LOCATION'
                    ? 'Shared a location'
                    : 'Sent a message'),
              chatRoomId: data.roomId,
              category: 'CHAT_MESSAGE',
            });
          } else {
            void markChatRoomRead(data.roomId).catch(e => logger.warn('[Chat] Live read failed:', e));
          }
        }
      }
    });

    const unsubSOS = socketService.onSOS((alert) => {
      if (alert) {
        const activeAlert = { ...alert, status: 'ACTIVE' as const };
        setSosAlerts((prev) => {
          if (prev.some((a) => a.id === alert.id)) {
            return prev.map((a) => (a.id === alert.id ? activeAlert : a));
          }
          return [activeAlert, ...prev];
        });
      }
    });

    const unsubTyping = socketService.onUserTyping((data) => {
      setTypingUser(data);
    });

    // The all-clear. Matches by both alert id and userId to ensure all
    // associated alerts for the tourist are cleared immediately on every device.
    const unsubSosResolved = socketService.onSOSResolved(({ id, userId, userName, resolverName, resolutionNote }) => {
      let victimName = userName;
      setSosAlerts((prev) => {
        if (!victimName) {
          const found = prev.find((a) => a.id === id || (userId && a.userId === userId));
          if (found?.userName) victimName = found.userName;
        }
        return prev.filter((alert) =>
          alert.id !== id &&
          (!userId || alert.userId !== userId) &&
          (!profile?.id || userId !== profile.id),
        );
      });

      // Deduplicate: if this alert was already resolved/notified within the last 10 seconds, do not show duplicate message
      const now = Date.now();
      const lastResolvedTime = (id ? resolvedAlertTrackerRef.current.get(id) : undefined) ??
        (userId ? resolvedAlertTrackerRef.current.get(userId) : undefined);
      if (lastResolvedTime && now - lastResolvedTime < 10000) {
        return;
      }
      if (id) resolvedAlertTrackerRef.current.set(id, now);
      if (userId) resolvedAlertTrackerRef.current.set(userId, now);

      // Do not toast for the person who resolved it (they already received their local confirmation)
      if ((userId && profile?.id && userId === profile.id) || (resolverName && profile?.name && resolverName === profile.name)) {
        return;
      }

      const displayName = victimName || resolverName || 'User';
      const msg = resolutionNote
        ? `${displayName} is safe: ${resolutionNote}`
        : `${displayName} is safe.`;

      toast(msg, 'success');
    });

    const unsubPresence = socketService.onPresence((data) => {
      setOnlineUserIds((prev) => {
        if ('userIds' in data) return new Set(data.userIds);
        const next = new Set(prev);
        if (data.online) next.add(data.userId);
        else next.delete(data.userId);
        return next;
      });
    });

    const unsubAddedToChat = socketService.onAddedToChat(() => {
      checkUnreadChats();
      refreshTrips();
      reloadJoinRequests();
    });

    const unsubNotification = socketService.onNotification((data) => {
      // Refresh notification badge count
      checkUnreadNotifications();
      if (data.category === 'GUIDE_MESSAGE') checkUnreadChats();
      // A booking's status (payment verified, allocated/confirmed,
      // rejected, refunded) changes on the server; every one of those sends
      // a trip notification, so refetch on any of them — otherwise
      // TripDetailModal keeps showing a stale state long after the
      // organizer or the payment has moved it on.
      if (data.tripId) {
        reloadJoinRequests();
      }
      // An organizer's "New join request" — refresh the pending-approvals
      // count behind the red badge on the home screen's Organizer card.
      if (data.category === 'JOIN_REQUEST' || data.category === 'PAYMENT_SUCCESS') {
        reloadIncomingRequestsCount();
      }
      // Keep an already-open Notifications & Alerts list live.
      queryClient.invalidateQueries({ queryKey: queryKeys.notifications() });
      // Show in-app banner (component handles navigation)
      if (data.category === 'GUIDE_MESSAGE' && data.chatRoomId === activeRoomId && activeTabNameRef.current === 'chat') return;
      eventBus.emit('inAppNotification', {
        id: data.id || `notif-${Date.now()}`,
        title: data.title || 'Notification',
        content: data.content || 'Your request was updated.',
        chatRoomId: data.chatRoomId ?? undefined,
        tripId: data.tripId ?? undefined,
        category: data.category ?? undefined,
        joinRequestId: data.joinRequestId ?? undefined,
      });
    });

    const unsubNotificationRead = socketService.onNotificationRead((data) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.myEnquiriesSummary() });
      checkUnreadNotifications();
      checkUnreadChats();
      queryClient.invalidateQueries({ queryKey: queryKeys.notifications() });
      if (data?.chatRoomId) {
        eventBus.emit('dismissInAppNotification', { chatRoomId: data.chatRoomId });
      }
    });

    // The server only ever emitted this over the socket — no in-app banner,
    // no cache invalidation on either side — so a guide confirming/declining
    // a booking never moved anything on the traveller's or the guide's own
    // dashboard until they manually pulled to refresh or reopened the screen.
    const unsubBookingStatus = socketService.onBookingStatusChanged(() => {
      queryClient.invalidateQueries({ queryKey: queryKeys.myBookings() });
      queryClient.invalidateQueries({ queryKey: queryKeys.incomingBookings() });
    });

    // These three were emitted by the server and dropped on the floor —
    // sending a message, joining a room, or resolving an SOS alert could
    // fail silently with no indication to the user that anything went wrong.
    const unsubSendMessageError = socketService.onSendMessageError((e) => {
      toast(e.message || "Couldn't send that message.", 'error');
    });
    const unsubRoomJoinError = socketService.onRoomJoinError((e) => {
      logger.warn('[Socket] Room join failed:', e.roomId, e.message);
    });
    const unsubResolveSOSError = socketService.onResolveSOSError((e) => {
      toast(e.message || "Couldn't mark this alert as resolved.", 'error');
    });

    return () => {
      unsubMsg();
      unsubSOS();
      unsubTyping();
      unsubPresence();
      unsubSosResolved();
      unsubAddedToChat();
      unsubNotification();
      unsubNotificationRead();
      unsubBookingStatus();
      unsubSendMessageError();
      unsubRoomJoinError();
      unsubResolveSOSError();
    };
  }, [activeRoomId, isLoggedIn, profile.id, refreshTrips, reloadJoinRequests, reloadIncomingRequestsCount, checkUnreadNotifications, checkUnreadChats, markChatRoomRead]);

  // The isLoggedIn===false branch is adjusted during render (see profile.tsx
  // and the role-sync effect above for the same pattern) rather than in the
  // effect below, which now only ever calls the reload* functions — no
  // synchronous setState of its own, so it doesn't trip
  // react-hooks/set-state-in-effect.
  const [prevIsLoggedInForReset, setPrevIsLoggedInForReset] = useState(isLoggedIn);
  if (isLoggedIn !== prevIsLoggedInForReset) {
    setPrevIsLoggedInForReset(isLoggedIn);
    if (!isLoggedIn) {
      setPendingRequestsCount(0);
      setRequestedTrips(new Set());
    }
  }

  useEffect(() => {
    if (!isLoggedIn) return;
    reloadJoinRequests();
    reloadIncomingRequestsCount();
    checkUnreadNotifications();
    checkUnreadChats();
  }, [
    isLoggedIn,
    profile?.id,
    reloadJoinRequests,
    reloadIncomingRequestsCount,
    checkUnreadNotifications,
    checkUnreadChats,
  ]);

  const updateProfile = useCallback(async (updated: Partial<UserProfile>): Promise<UserProfile | null> => {
    let previous: UserProfile | null = null;
    setProfile((prev) => {
      previous = prev;
      const next = { ...prev, ...updated };
      safeStorage
        .setItem('savedProfile', JSON.stringify(profileForLocalCache(next)))
        .catch((e) => logger.warn('[Profile] Failed to persist profile locally:', e));
      return next;
    });
    try {
      const saved = await apiService.updateProfile(updated);
      if (saved) {
        setProfile(saved);
        void safeStorage.setItem('savedProfile', JSON.stringify(profileForLocalCache(saved))).catch((e) => logger.warn('[Profile] Local save failed:', e));
        if (saved.id && (updated.name !== undefined || updated.avatar !== undefined)) {
          eventBus.emit('profileChanged', { userId: saved.id });
        }
        return saved;
      }
      return null;
    } catch (e) {
      logger.warn('[Profile] Server update failed, rolling back:', e);
      if (previous) {
        setProfile(previous);
        void safeStorage.setItem('savedProfile', JSON.stringify(profileForLocalCache(previous))).catch((error) => logger.warn('[Profile] Local rollback failed:', error));
      }
      toast(errorToastMessage(e, 'Could not save your profile changes.'), 'error');
      return null;
    }
  }, []);

  /**
   * Publishes a trip and returns the server's version of it.
   *
   * There is no optimistic local insert. The previous version built one
   * from a client-invented `trip-${Date.now()}` id, which (a) the server
   * rejects outright as a non-UUID, so creation always failed, and (b)
   * would have put a row in the list whose id matched no real trip —
   * tapping it opened nothing. The real trip arrives from the response and
   * `refreshTrips()` reconciles the list from the server, which is the only
   * place `isMyTrip` and the generated ids are authoritative.
   */
  const addTrip = useCallback(
    async (trip: CreateTripInput): Promise<Trip | null> => {
      try {
        const settings = await apiService.getOrganizerUpiSettings();
        if (!settings?.upiId) {
          setCurrentRole('ORGANIZER');
          toast('Save your organizer UPI ID before creating a trip.', 'info');
          router.push('/payouts');
          return null;
        }
        const created = await apiService.createTrip(trip);
        if (created) {
          if (!created.creatorAvatar && profile.avatar) {
            created.creatorAvatar = profile.avatar;
          }
          created.isMyTrip = true;
        }
        toast('Trip created', 'success');
        refreshTrips();
        return created;
      } catch (e) {
        logger.warn('[Trips] Create trip failed:', e);
        toast(errorToastMessage(e, 'Could not create the trip.'), 'error');
        return null;
      }
    },
    [refreshTrips],
  );

  const joinTrip = useCallback((tripId: string, opts?: JoinTripOpts): Promise<JoinRequestSummary | null> => {
    // No optimistic status. This used to write a placeholder PENDING row
    // before the server answered, which the booking panel rendered as
    // "Request submitted" — so tapping "Proceed to Payment" on a paid trip
    // flashed the old request-sent state, and when the request then failed
    // the rollback dropped the user straight back on the consent screen: a
    // loop with no payment and no visible reason. The caller shows its own
    // progress state; the booking is only recorded once the server has
    // created it, with the server's real status.
    //
    // Nor is a booking queued for offline retry any more: a paid booking
    // must go straight on to payment, so silently creating it later (with
    // the traveller no longer at the payment step) would only strand it.
    return apiService
      .createJoinRequest(tripId, opts)
      .then((created) => {
        if (!created) return null;
        // Only a free trip's request is "sent" to the organizer; a paid
        // booking goes straight to payment (the caller navigates).
        if (created.status === 'PENDING') toast('Join request sent', 'success');
        setRequestedTrips((prev) => new Set(prev).add(tripId));
        setJoinRequestStatuses((prev) => new Map(prev).set(tripId, created));
        reloadJoinRequests();
        return created;
      })
      .catch((e) => {
        if (isOfflineFailure(e)) {
          logger.warn('[Trips] Booking failed — offline:', e);
          toast("You're offline. Connect to the internet to book this trip.", 'error');
          return null;
        }
        logger.warn('[Trips] Booking failed:', e);
        toast(errorToastMessage(e, 'Could not start your booking. Please try again.'), 'error');
        return null;
      });
  }, [reloadJoinRequests]);

  const cancelJoinRequest = useCallback((tripId: string) => {
    const previousStatus = joinRequestStatuses.get(tripId);
    setRequestedTrips((prev) => {
      const next = new Set(prev);
      next.delete(tripId);
      return next;
    });
    setJoinRequestStatuses((prev) => {
      const next = new Map(prev);
      next.delete(tripId);
      return next;
    });
    apiService
      .cancelJoinRequest(tripId)
      .then(() => {
        toast('Request withdrawn', 'success');
      })
      .catch((e) => {
        logger.warn('[Trips] Cancel join request failed, rolling back:', e);
        setRequestedTrips((prev) => {
          const next = new Set(prev);
          next.add(tripId);
          return next;
        });
        if (previousStatus) {
          setJoinRequestStatuses((prev) => {
            const next = new Map(prev);
            next.set(tripId, previousStatus);
            return next;
          });
        }
        toast(errorToastMessage(e, 'Could not withdraw the request.'), 'error');
      });
  }, [joinRequestStatuses]);

  const sendMessage = useCallback(
    (
      content: string,
      mediaType: 'NONE' | 'IMAGE' | 'VOICE' | 'LOCATION' = 'NONE',
      mediaUrl?: string,
      coords?: { latitude: number; longitude: number } | null,
    ) => {
      if (!activeRoomId) return;
      socketService.sendMessage(activeRoomId, content, mediaType, mediaUrl, coords);
    },
    [activeRoomId],
  );

  // docs/REMEDIATION.md §8.7 — real typing events, replacing chat.tsx's
  // fake timer-driven simulation.
  const setTyping = useCallback(
    (isTyping: boolean) => {
      if (!activeRoomId) return;
      socketService.setTyping(activeRoomId, isTyping);
    },
    [activeRoomId],
  );

  const triggerSOS = useCallback(
    async (lat: number, lng: number, fix?: { accuracyMeters?: number | null; capturedAt?: string; isStale?: boolean; message?: string }): Promise<SosTriggerResult | null> => {
      const localId = `sos-${Date.now()}`;
      const newAlert: SOSAlert = {
        id: localId,
        userId: profile.id,
        userName: profile.name,
        latitude: lat,
        longitude: lng,
        timestamp: new Date().toLocaleTimeString(),
        status: 'ACTIVE',
        message: fix?.message ?? null,
      };
      setSosAlerts((prev) => [newAlert, ...prev]);

      return apiService
        .triggerSOS(profile.name, lat, lng, fix)
        .then((result) => {
          // Adopt the server's id. Without this the banner kept the local
          // placeholder id, so "I am safe" resolved an alert the server had
          // never heard of: it 404'd, the failure path flipped the alert
          // back to ACTIVE, and the banner could never be dismissed.
          const realId = result?.alertId ?? result?.id;
          if (realId) {
            setSosAlerts((prev) =>
              prev.map((a) => (a.id === localId ? { ...a, id: realId } : a)),
            );
          }
          return result;
        })
        .catch((e) => {
          if (isOfflineFailure(e)) {
            logger.warn('[Safety] SOS trigger offline, queued for retry the moment connectivity returns:', e);
            enqueueMutation('sos', { userName: profile.name, lat, lng }).catch((qe) =>
              logger.warn('[Safety] Failed to queue SOS trigger:', qe),
            );
            toast(
              'No connection — your SOS will be sent the instant you reconnect. Call local emergency services directly if you can.',
              'error',
            );
            return null;
          }
          // Remove the optimistic alert if server rejected it so user is not stuck with an unresolvable ghost alert
          setSosAlerts((prev) => prev.filter((a) => a.id !== localId));
          logger.warn('[Safety] SOS trigger failed to reach the server:', e);
          toast(
            errorToastMessage(
              e,
              'Could not reach emergency services. Try again or call local emergency services directly.',
            ),
            'error',
          );
          return null;
        });
    },
    [profile.name],
  );

  const resolveSOS = useCallback((id: string, resolutionNote?: string) => {
    // Immediately remove from active alerts locally so the banner disappears without delay
    setSosAlerts((prev) =>
      prev.filter((alert) =>
        alert.id !== id &&
        (!profile.id || alert.userId !== profile.id) &&
        (!profile.name || alert.userName !== profile.name),
      ),
    );

    // Record resolution locally so subsequent socket broadcasts do not double-toast on the sender's device
    resolvedAlertTrackerRef.current.set(id, Date.now());
    if (profile.id) resolvedAlertTrackerRef.current.set(profile.id, Date.now());

    // Single confirmation to the person marking themselves safe
    toast(
      resolutionNote ? `Marked safe: ${resolutionNote}` : 'You have marked yourself safe.',
      'success',
    );

    // Socket broadcasts the stand-down in real time so all devices immediately clear
    socketService.resolveSOS(id);

    // An alert that never reached the server has no row to resolve — it
    // only ever existed on this device, so clearing it locally is the whole job.
    if (id.startsWith('sos-')) return;

    apiService.resolveSOS(id, resolutionNote).then(() => {
      apiService
        .getSOSAlerts()
        .then((serverAlerts) => {
          if (serverAlerts) {
            setSosAlerts(serverAlerts.filter((a) => a.status === 'ACTIVE'));
          }
        })
        .catch(() => {});
    }).catch((e) => {
      logger.warn('[Safety] SOS resolve API notice:', e);
      // NEVER restore the alert back to ACTIVE on the device that marked itself safe.
    });
  }, [profile.id, profile.name]);

  const addStory = useCallback(
    async (storyData: NewStoryInput) => {
      const localStoryId = `story-${Date.now()}`;
      const localStory: Story = {
        userId: profile.id,
        id: localStoryId,
        authorName: profile.name,
        authorAvatar: profile.avatar,
        title: storyData.title,
        content: storyData.content,
        coverImg: storyData.coverImg || '',
        // Shown optimistically from the local file uri until the upload
        // finishes and the server row replaces it.
        mediaUrl: storyData.mediaUri || storyData.coverImg || null,
        mediaType: storyData.mediaType || 'IMAGE',
        likesCount: 0,
        location: storyData.location || '',
        createdAt: new Date().toISOString(),
      };

      setStoriesList((prev) => {
        const updated = [localStory, ...prev];
        return updated;
      });

      try {
        let remoteCoverUrl: string | undefined = undefined;
        let remoteMediaUrl: string | undefined = undefined;

        // Object storage is the preferred path, but it is not configured in
        // every environment. When it isn't, the presigned call throws and
        // the bytes go through the same direct-upload endpoint the images
        // use — which now stores video with the right extension. Silently
        // giving up here is what previously left a story pointing at a
        // `file:` uri that only rendered on the uploader's own phone.
        if (storyData.mediaType === 'VIDEO' && storyData.mediaUri) {
          if (/^https?:\/\//i.test(storyData.mediaUri)) {
            remoteMediaUrl = storyData.mediaUri;
          } else {
            const ext = storyData.mediaUri.split('.').pop()?.toLowerCase() || 'mp4';
            const contentType = ext === 'mov' || ext === 'qt' ? 'video/quicktime' : 'video/mp4';
            try {
              const { uploadUrl, publicUrl } = await apiService.getStoryMediaUploadUrl(contentType);
              await uploadFileToUrl(storyData.mediaUri, uploadUrl, contentType);
              remoteMediaUrl = publicUrl;
            } catch (presignErr) {
              logger.warn('[Stories] Presigned video upload unavailable, using direct upload:', presignErr);
              // expo-file-system's top-level readAsStringAsync is a stub that
              // always throws in this SDK — the real API is the File class.
              const media = await readStoryMedia(storyData.mediaUri, contentType);
              const direct = await apiService.uploadStoryDirect(media.base64, media.contentType);
              if (direct?.publicUrl) remoteMediaUrl = direct.publicUrl;
            }
          }
        }

        if (storyData.coverImg && /^https?:\/\//i.test(storyData.coverImg)) {
          remoteCoverUrl = storyData.coverImg;
        } else if (storyData.coverImg && /^(file:|content:|blob:|data:)/i.test(storyData.coverImg)) {
          try {
            const ext = storyData.coverImg.split('.').pop()?.toLowerCase() || 'jpg';
            const contentType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
            const media = await readStoryMedia(storyData.coverImg, contentType);
            const direct = await apiService.uploadStoryDirect(media.base64, media.contentType);
            if (direct?.publicUrl) {
              remoteCoverUrl = direct.publicUrl;
            }
          } catch (uploadErr) {
            logger.warn('[Stories] Direct upload failed, attempting cloud storage:', uploadErr);
            try {
              const ext = storyData.coverImg.split('.').pop()?.toLowerCase() || 'jpg';
              const contentType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
              const { uploadUrl, publicUrl } = await apiService.getStoryMediaUploadUrl(contentType);
              await uploadFileToUrl(storyData.coverImg, uploadUrl, contentType);
              remoteCoverUrl = publicUrl;
            } catch {}
          }
        }

        // A story whose media never reached the server is not a story — its
        // only address is a path on this phone, so every other traveller
        // would see a blank slide. The server rejects those URIs outright
        // now; failing here instead means the user is told the upload
        // failed rather than being shown a story that does not really
        // exist.
        const hadLocalMedia = !!(storyData.mediaUri || storyData.coverImg);
        const uploadedSomething = !!(remoteMediaUrl || remoteCoverUrl);
        if (hadLocalMedia && !uploadedSomething) {
          throw new Error('Story media could not be uploaded');
        }

        const isVideoStory = storyData.mediaType === 'VIDEO' && !!remoteMediaUrl;
        const payload: StoryPayload = {
          title: storyData.title || 'My Travel Story',
          content: storyData.content || '',
          location: storyData.location || '',
          hasReel: isVideoStory,
          coverImg: remoteCoverUrl,
          mediaUrl: remoteMediaUrl ?? remoteCoverUrl,
          mediaType: isVideoStory ? 'VIDEO' : 'IMAGE',
        };

        const created = await apiService.createStory(payload);
        if (created?.id) {
          setStoriesList((prev) => {
            const updated = prev.map((s) => (s.id === localStoryId ? {
              ...s, id: created.id, userId: profile.id,
              coverImg: created.coverImg ?? '',
              mediaUrl: created.mediaUrl ?? created.coverImg ?? null,
              mediaType: created.mediaType ?? s.mediaType,
              createdAt: created.createdAt,
            } : s));
            return updated;
          });
        }
        queryClient.invalidateQueries({ queryKey: queryKeys.feed() });
        toast('Story shared', 'success');
      } catch (e) {
        // The optimistic local story is rolled back rather than kept. Keeping
        // it reported "saved" for a story that exists only in this app's
        // AsyncStorage, with media nobody else can load — the user believed
        // they had posted something that was never really there.
        logger.warn('[Stories] Create story failed, rolling back the local story:', e);
        setStoriesList((prev) => {
          const updated = prev.filter((s) => s.id !== localStoryId);
          return updated;
        });
        toast(errorToastMessage(e, "Couldn't share your story. Please try again."), 'error');
      }
    },
    [profile.id, profile.name, profile.avatar],
  );


  const deleteStory = useCallback(
    async (storyId: string): Promise<boolean> => {
      let removedStory: Story | undefined;
      let removedIndex = -1;

      // 1. Optimistically remove from local device storage
      setStoriesList((prev) => {
        removedIndex = prev.findIndex((s) => s.id === storyId);
        removedStory = prev[removedIndex];
        const updated = prev.filter((s) => s.id !== storyId);
        return updated;
      });

      // 2. Optimistically purge from TanStack Query feed cache
      queryClient.setQueryData(queryKeys.feed(), (old: any) => {
        if (!old) return old;
        if (Array.isArray(old)) {
          return old.filter((item: any) => item.id !== storyId);
        }
        if (old.items && Array.isArray(old.items)) {
          return { ...old, items: old.items.filter((item: any) => item.id !== storyId) };
        }
        return old;
      });

      // 3. Send remote delete request. Failure is rolled back rather than
      // reported as success — the same rule addStory's own rollback above
      // follows: the app must not tell the user something happened on the
      // server when it did not.
      try {
        await apiService.deleteStory(storyId);
      } catch (e) {
        logger.warn('[Stories] Remote delete failed, restoring the story:', e);
        if (removedStory) {
          const restoredStory = removedStory;
          setStoriesList((prev) => {
            const restored = [...prev];
            restored.splice(Math.min(removedIndex, restored.length), 0, restoredStory);
            return restored;
          });
        }
        queryClient.invalidateQueries({ queryKey: queryKeys.feed() });
        toast(errorToastMessage(e, "Couldn't delete your story. Please try again."), 'error');
        return false;
      }

      // 4. Only a confirmed remote delete is remembered permanently — this
      // list persists across restarts and keeps a story hidden even after
      // the feed is refetched, so adding an id here for a delete that
      // actually failed would hide a story that still exists server-side.
      setDeletedStoryIds((prev) => {
        const next = new Set(prev);
        next.add(storyId);
        void safeStorage.setItem('deletedStoryIds', JSON.stringify(Array.from(next)));
        return next;
      });

      toast('Story deleted', 'success');
      return true;
    },
    [],
  );

  const combinedDataStatus: DataStatus = useMemo(
    () => ({
      ...dataStatus,
      guides: guidesLoading ? 'loading' : guidesErrored ? 'error' : 'ready',
    }),
    [dataStatus, guidesLoading, guidesErrored],
  );

  const providerValue = useMemo(
    () => ({
      currentRole,
      setCurrentRole,
      profile,
      updateProfile,
      isLoggedIn,
      sessionRestored,
      hasOnboarded,
      completeOnboarding,
      login,
      logout,
      trips,
      addTrip,
      joinTrip,
      cancelJoinRequest,
      guides,
      messages,
      sendMessage,
      setTyping,
      typingUser,
      sosAlerts,
      refreshSosAlerts,
      triggerSOS,
      resolveSOS,
      activeRoomId,
      setActiveRoomId,
      navbarHidden,
      setNavbarHidden,
      storiesList,
      addStory,
      deleteStory,
      deletedStoryIds,
      requestedTrips,
      setRequestedTrips,
      joinRequestStatuses,
      reloadJoinRequests,
      refreshTrips,
      pendingRequestsCount,
      reloadIncomingRequestsCount,
      hasUnreadChat,
      onlineUserIds,
      clearChatUnread,
      checkUnreadChats,
      markChatRoomRead,
      checkUnreadNotifications,
      hasUnreadNotification,
      setHasUnreadNotification,
      clearNotificationUnread,
      dataStatus: combinedDataStatus,
    }),
    [
      currentRole,
      profile,
      updateProfile,
      isLoggedIn,
      sessionRestored,
      hasOnboarded,
      completeOnboarding,
      login,
      logout,
      trips,
      addTrip,
      joinTrip,
      cancelJoinRequest,
      guides,
      messages,
      sendMessage,
      setTyping,
      typingUser,
      sosAlerts,
      refreshSosAlerts,
      triggerSOS,
      resolveSOS,
      activeRoomId,
      navbarHidden,
      storiesList,
      addStory,
      requestedTrips,
      joinRequestStatuses,
      reloadJoinRequests,
      refreshTrips,
      pendingRequestsCount,
      reloadIncomingRequestsCount,
      hasUnreadChat,
      onlineUserIds,
      clearChatUnread,
      checkUnreadChats,
      markChatRoomRead,
      checkUnreadNotifications,
      hasUnreadNotification,
      setHasUnreadNotification,
      clearNotificationUnread,
      combinedDataStatus,
    ],
  );

  return <AppContext.Provider value={providerValue}>{children}</AppContext.Provider>;
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
