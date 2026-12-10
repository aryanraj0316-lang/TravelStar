import { useIdentityRevision } from '@/hooks/useIdentityRevision';
import React, { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { logger } from '@/lib/logger';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  View,
  TouchableOpacity,
  Text,
  StatusBar,
  TextInput,
  Image,
  Dimensions,
  Linking,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';
import { uploadFileToUrl } from '@/lib/upload';
import { GuideAssignments } from '@/components/guide/GuideAssignments';
import { GuideCoverageSettings, GuidePlacesPicker } from '@/components/guide/GuidePlacesPicker';
import { recordConsent } from '@/lib/consent';
import { Avatar, Button, CoverImage, Input, ScreenEmpty, ScreenError, ScreenLoading, Sheet } from '@/components/ui';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import { useApp } from '@/store/AppContext';
import { apiService, ApiError } from '@/services/api';
import type {
  GuideLead,
  GuideProfile,
  GuideEarnings,
  GuidePackage,
  GuideReel,
  GuideLiveStatus,
  LiveWeather,
  QuoteStatus,
  IncomingGuideBooking,
} from '@/types/api';
import type { SOSAlert } from '@/store/AppContext';
import { formatDate, formatDateShort } from '@/lib/datetime';
import { formatINR } from '@/lib/money';
import { getCurrentDeviceLocation } from '@/lib/device-location';
import * as ImagePicker from 'expo-image-picker';
import { GuideIdentityForm, emptyGuideIdentity, identitySubmission } from '@/components/guide/GuideIdentityForm';
import ArrowLeft from 'lucide-react-native/icons/arrow-left';
import Search from 'lucide-react-native/icons/search';
import MapPin from 'lucide-react-native/icons/map-pin';
import Calendar from 'lucide-react-native/icons/calendar';
import TrendingUp from 'lucide-react-native/icons/trending-up';
import UploadCloud from 'lucide-react-native/icons/cloud-upload';
import ImageIcon from 'lucide-react-native/icons/image';
import Video from 'lucide-react-native/icons/video';
import Plus from 'lucide-react-native/icons/plus';
import FileText from 'lucide-react-native/icons/file-text';
import Camera from 'lucide-react-native/icons/camera';
import Clock from 'lucide-react-native/icons/clock';
import Compass from 'lucide-react-native/icons/compass';
import Car from 'lucide-react-native/icons/car';
import Train from 'lucide-react-native/icons/tram-front';
import Plane from 'lucide-react-native/icons/plane';
import Calculator from 'lucide-react-native/icons/calculator';
import Hotel from 'lucide-react-native/icons/hotel';
import Sun from 'lucide-react-native/icons/sun';
import Wind from 'lucide-react-native/icons/wind';
import ShieldAlert from 'lucide-react-native/icons/shield-alert';
import PhoneCall from 'lucide-react-native/icons/phone-call';
import HeartPulse from 'lucide-react-native/icons/heart-pulse';
import Shield from 'lucide-react-native/icons/shield';
import AlertTriangle from 'lucide-react-native/icons/triangle-alert';
import CheckCircle from 'lucide-react-native/icons/circle-check-big';
import { C, MIN_TOUCH_TARGET } from '@/theme/tokens';

const { width: SCREEN_WIDTH } = Dimensions.get('window');


// ─── Interfaces ───
// A real GuideLead is a JoinRequest row (docs/REMEDIATION.md §8.17 /
// §8.16's GET /:id/leads) — it carries no avatar, budget, group size,
// duration, or free-text description. There is no backend model for those
// fields yet (a real "lead" quote/response flow needs a schema of its own),
// so the lead card below shows only what the row actually has rather than
// inventing the rest, and `handleSendQuote` below stays local-only per that
// same flagged gap.

interface UploadedMedia {
  id: string;
  type: 'STORY' | 'REEL';
  title: string;
  category: 'LOCATION' | 'PRICING';
  image: string;
  /** Real user input for a locally-tracked STORY upload; GuideReel has no
   *  location field at all, so a mapped REEL leaves this unset rather than
   *  showing an invented "Guided Tour Route" for every reel. */
  location?: string;
  price?: string;
  likes: number;
  date: string;
}

const TRANSIT_MODE_LABEL_KEYS: Record<'BIKE' | 'CAR' | 'TRAIN' | 'PLANE', string> = {
  BIKE: 'travelGuide.modeBike',
  CAR: 'travelGuide.modeCarSuv',
  TRAIN: 'travelGuide.modeTrain',
  PLANE: 'travelGuide.modeFlight',
};

const ALERT_TYPE_LABEL_KEYS: Record<string, string> = {
  DANGER: 'travelGuide.alertTypeDanger',
  WARNING: 'travelGuide.alertTypeWarning',
  INFO: 'travelGuide.alertTypeInfo',
};

const QUOTE_STATUS_LABEL_KEYS: Record<QuoteStatus, string> = {
  PENDING: 'travelGuide.quoteStatusPending',
  ACCEPTED: 'travelGuide.quoteStatusAccepted',
  DECLINED: 'travelGuide.quoteStatusDeclined',
};

const BOOKING_DONE_LABEL_KEYS: Record<'CONFIRMED' | 'CANCELLED' | 'COMPLETED', string> = {
  CONFIRMED: 'travelGuide.bookingConfirmed',
  CANCELLED: 'travelGuide.bookingDeclined',
  COMPLETED: 'travelGuide.bookingCompleted',
};

const BOOKING_STATUS_LABEL_KEYS: Record<string, string> = {
  PENDING: 'travelGuide.bookingStatusPending',
  CONFIRMED: 'travelGuide.bookingStatusConfirmed',
  CANCELLED: 'travelGuide.bookingStatusCancelled',
  COMPLETED: 'travelGuide.bookingStatusCompleted',
};

const QUOTE_STATUS_COLORS: Record<QuoteStatus, string> = {
  PENDING: C.amberGlow,
  ACCEPTED: C.greenGlow,
  DECLINED: C.textMuted,
};

const BUDGET_CATEGORY_LABEL_KEYS: Record<string, string> = {
  Transport: 'travelGuide.budgetCategoryTransport',
  Food: 'travelGuide.budgetCategoryFood',
  Lodging: 'travelGuide.budgetCategoryLodging',
  'Guide Fee': 'travelGuide.budgetCategoryGuideFee',
  Misc: 'travelGuide.budgetCategoryMisc',
};

// Sunrise/sunset, AQI, crowd level, and a 5-day forecast all used to render
// here too — entirely invented, with no field on LiveWeather (src/types/
// api.ts: latitude/longitude/temp/condition/humidity/windSpeed/fetchedAt
// only) or any other real source backing any of them. Removed rather than
// kept faked, same call as the group-organizer.tsx GPS-map/driver-info
// features this mirrors. Only what LiveWeather actually returns stays.
interface WeatherData {
  city: string;
  temp: string;
  condition: string;
  wind: string;
}

export default function TravelGuideScreen() {
  const { isLoggedIn, profile } = useApp();
  // Remount on account changes so selected ID images and pending responses
  // cannot survive into another person's guide application.
  return <TravelGuideWorkspace key={isLoggedIn ? `account:${profile.id}` : 'guest'} />;
}

function TravelGuideWorkspace() {
  const identityRevision = useIdentityRevision();
  const { t } = useTranslation();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { isLoggedIn, setCurrentRole } = useApp();

  useEffect(() => {
    return () => {
      setCurrentRole('TOURIST');
    };
  }, [setCurrentRole]);
  const confirm = useConfirm();

  const [activeTab, setActiveTab] = useState<'leads' | 'upload' | 'planning' | 'weather' | 'safety'>('leads');
  const [guideProfile, setGuideProfile] = useState<GuideProfile | null>(null);
  // Distinguishes "still checking" from "checked, and there really is no
  // guide profile yet" from "the check itself failed" — collapsing all
  // three into one `guideProfile === null` used to render the exact same
  // full dashboard (with fabricated stats standing in for the missing
  // data) in every case, including for a brand-new user who has never
  // applied to be a guide at all and has no way to do so from this screen.
  const [guideStatus, setGuideStatus] = useState<'loading' | 'notSignedIn' | 'notApplied' | 'identityRequired' | 'pendingReview' | 'rejected' | 'ready' | 'error'>(
    'loading',
  );
  const [applying, setApplying] = useState(false);
  const [identityDraft, setIdentityDraft] = useState(emptyGuideIdentity);
  const [applyLicenseNumber, setApplyLicenseNumber] = useState('');
  const [applyExperienceYears, setApplyExperienceYears] = useState('');
  const [applyExpertisePlaces, setApplyExpertisePlaces] = useState('');
  const [applyLanguagesSpoken, setApplyLanguagesSpoken] = useState('');
  const [applyHourlyRate, setApplyHourlyRate] = useState('');
  const [applyDailyRate, setApplyDailyRate] = useState('');
  const [earnings, setEarnings] = useState<GuideEarnings | null>(null);
  const [packages, setPackages] = useState<GuidePackage[]>([]);
  const [reels, setReels] = useState<GuideReel[]>([]);
  const [liveStatus, setLiveStatus] = useState<GuideLiveStatus | null>(null);
  const broadcastGeneration = useRef(0);
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [selectedVideoUri, setSelectedVideoUri] = useState<string | null>(null);

  // Live weather state (fetched from API)
  const [liveWeatherData, setLiveWeatherData] = useState<LiveWeather | null>(null);
  const [, setWeatherLoading] = useState(false);
  const [weatherLocationUnavailable, setWeatherLocationUnavailable] = useState(false);

  // Safety state (fetched from API). monsoonAdvisories/userEmergencyContacts
  // were fetched into write-only state (never read anywhere in this
  // component) — removed rather than given a real type for the sake of it.
  const [sosAlerts, setSosAlerts] = useState<SOSAlert[]>([]);
  const [, setSafetyLoading] = useState(false);

  // Leads state (fetched from API)
  const [leadsLoading, setLeadsLoading] = useState(false);

  // CRUD state variables for packages modal
  const [pkgModalVisible, setPkgModalVisible] = useState(false);
  const [editingPackage, setEditingPackage] = useState<GuidePackage | null>(null);
  const [pkgTitle, setPkgTitle] = useState('');
  const [pkgDesc, setPkgDesc] = useState('');
  const [pkgPrice, setPkgPrice] = useState('');
  const [pkgDuration, setPkgDuration] = useState('');
  const [pkgCities, setPkgCities] = useState('');

  // ────────────────────────────────────────────────────────
  // TABS 1: LEADS & EARNINGS STATE
  // ────────────────────────────────────────────────────────
  const [searchLeadQuery, setSearchLeadQuery] = useState('');
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [quoteInputs, setQuoteInputs] = useState<Record<string, string>>({});

  const loadGuideProfile = async () => {
    // GET /guides/me is behind a required token, so a logged-out visitor
    // used to land on the generic error screen — which reads as "the guide
    // dashboard is broken" rather than "this needs an account". The home
    // screen already prompts before routing here; this covers a deep link.
    if (!isLoggedIn) {
      setGuideStatus('notSignedIn');
      return;
    }
    setGuideStatus('loading');
    try {
      const guide = await apiService.getMyGuideProfile();
      if (!guide) {
        setGuideStatus('notApplied');
        return;
      }
      setGuideProfile(guide);
      if (!guide.identitySubmittedAt) { setGuideStatus('identityRequired'); return; }
      if (guide.verifiedStatus !== 'VERIFIED') {
        setGuideStatus(guide.verifiedStatus === 'REJECTED' ? 'rejected' : 'pendingReview');
        return;
      }
      setGuideStatus('ready');
      // Deliberately not awaited — these run in parallel, each with its
      // own try/catch (see below), so one failing doesn't block the rest.
      void fetchEarnings(guide.id);
      void fetchPackages(guide.id);
      void fetchReels(guide.id);
      void fetchLiveStatus(guide.id);
      void fetchLeads(guide.id);
      void fetchBookings();
      void fetchSafetyData();
      void fetchLiveWeather(guide.id);
    } catch (e) {
      // GUIDE_PROFILE_NOT_FOUND is the expected, ordinary state for anyone
      // who hasn't applied yet — not an error to log or retry.
      if (e instanceof ApiError && e.code === 'GUIDE_PROFILE_NOT_FOUND') {
        setGuideStatus('notApplied');
        return;
      }
      logger.warn('[TravelGuide] Load profile failed:', e);
      setGuideStatus('error');
    }
  };

  const handleApplyToBeGuide = async () => {
    const experienceYears = parseInt(applyExperienceYears, 10);
    const hourlyRate = parseFloat(applyHourlyRate);
    const dailyRate = parseFloat(applyDailyRate);
    const expertisePlaces = applyExpertisePlaces.split(',').map((s) => s.trim()).filter(Boolean);
    const languagesSpoken = applyLanguagesSpoken.split(',').map((s) => s.trim()).filter(Boolean);

    if (
      !Number.isFinite(experienceYears) ||
      expertisePlaces.length === 0 ||
      languagesSpoken.length === 0 ||
      !Number.isFinite(hourlyRate) ||
      !Number.isFinite(dailyRate)
    ) {
      toast(t('travelGuide.applyFieldsRequired'), 'error');
      return;
    }

    setApplying(true);
    try {
      const guide = await apiService.applyGuideProfile({
        identity: identitySubmission(identityDraft),
        ...(applyLicenseNumber.trim() ? { licenseNumber: applyLicenseNumber.trim() } : {}),
        experienceYears,
        expertisePlaces,
        languagesSpoken,
        hourlyRate,
        dailyRate,
      });
      if (!guide) throw new Error('No guide profile returned.');
      setGuideProfile(guide);
      setIdentityDraft(emptyGuideIdentity());
      setGuideStatus('pendingReview');
      toast(t('travelGuide.applySubmitted'), 'success');
    } catch (e) {
      toast(errorToastMessage(e, t('travelGuide.applyFailed')), 'error');
    } finally {
      setApplying(false);
    }
  };

  const handleSubmitIdentity = async () => {
    setApplying(true);
    try {
      const guide = await apiService.submitGuideIdentity(identitySubmission(identityDraft));
      if (!guide) throw new Error('Submission could not be saved.');
      setIdentityDraft(emptyGuideIdentity());
      setGuideProfile(guide);
      setGuideStatus('pendingReview');
      toast('Documents submitted for admin review.', 'success');
    } catch (error) { toast(errorToastMessage(error, 'Could not submit your identity documents.'), 'error'); }
    finally { setApplying(false); }
  };

  const fetchBookings = async () => {
    try {
      const res = await apiService.getIncomingGuideBookings();
      if (res) setBookings(res);
    } catch (e) {
      logger.warn('[TravelGuide] Fetch incoming bookings failed:', e);
    }
  };

  const decideBooking = async (
    bookingId: string,
    status: 'CONFIRMED' | 'CANCELLED' | 'COMPLETED',
  ) => {
    setDecidingBookingId(bookingId);
    try {
      await apiService.updateGuideBookingStatus(bookingId, status);
      toast(t(BOOKING_DONE_LABEL_KEYS[status]), 'success');
      await fetchBookings();
      if (guideProfile) await fetchEarnings(guideProfile.id);
    } catch (e) {
      logger.warn('[TravelGuide] Booking decision failed:', e);
      toast(errorToastMessage(e, t('travelGuide.bookingDecisionFailed')), 'error');
    } finally {
      setDecidingBookingId(null);
    }
  };

  const fetchLeads = async (guideId: string) => {
    try {
      setLeadsLoading(true);
      const res = await apiService.getGuideLeads(guideId);
      if (res && Array.isArray(res)) {
        setLeads(res);
      }
    } catch (e) {
      logger.warn('[TravelGuide] Fetch leads failed:', e);
    } finally {
      setLeadsLoading(false);
    }
  };

  const fetchSafetyData = async () => {
    try {
      setSafetyLoading(true);
      const sosRes = await apiService.getSOSAlerts();
      if (sosRes && Array.isArray(sosRes)) setSosAlerts(sosRes);
    } catch (e) {
      logger.warn('[TravelGuide] Fetch safety data failed:', e);
    } finally {
      setSafetyLoading(false);
    }
  };

  const fetchLiveWeather = async (guideId: string) => {
    try {
      setWeatherLoading(true);
      // Prefer the guide's last-broadcast live position; a hardcoded
      // Jaipur coordinate used to stand in whenever this was unset, which
      // silently showed every guide who had never gone live the weather
      // for a city they may never have been to. Falling back to the
      // device's real current position — never a guessed one — matches
      // src/lib/device-location.ts's rule for every other location use in
      // the app.
      const statusRes = await apiService.getGuideLiveStatus(guideId);
      const loc = statusRes?.location;
      let lat = loc?.latitude;
      let lon = loc?.longitude;
      if (lat == null || lon == null) {
        const device = await getCurrentDeviceLocation();
        if (device.ok) {
          lat = device.latitude;
          lon = device.longitude;
        }
      }
      if (lat == null || lon == null) {
        setWeatherLocationUnavailable(true);
        return;
      }
      const weatherRes = await apiService.getLiveWeather(lat, lon);
      if (weatherRes) {
        setLiveWeatherData(weatherRes);
      }
    } catch (e) {
      logger.warn('[TravelGuide] Fetch live weather failed:', e);
    } finally {
      setWeatherLoading(false);
    }
  };

  const fetchEarnings = async (guideId: string) => {
    try {
      const res = await apiService.getEarnings(guideId);
      if (res) {
        setEarnings(res);
      }
    } catch (e) {
      logger.warn('[TravelGuide] Fetch earnings failed:', e);
    }
  };

  const fetchPackages = async (guideId: string) => {
    try {
      const res = await apiService.getGuidePackages(guideId);
      if (res) {
        setPackages(res);
      }
    } catch (e) {
      logger.warn('[TravelGuide] Fetch packages failed:', e);
    }
  };

  const fetchReels = async (guideId: string) => {
    try {
      const res = await apiService.getGuideReels(guideId);
      if (res) {
        setReels(res);
      }
    } catch (e) {
      logger.warn('[TravelGuide] Fetch reels failed:', e);
    }
  };

  const fetchLiveStatus = async (guideId: string) => {
    try {
      const res = await apiService.getGuideLiveStatus(guideId);
      if (res) {
        setLiveStatus(res);
      }
    } catch (e) {
      logger.warn('[TravelGuide] Fetch live status failed:', e);
    }
  };

  // This used to broadcast a random point jittered around Jaipur's
  // coordinates regardless of where the guide actually was — tourists
  // trusting a guide's "live location" would see a fake position with no
  // relation to reality. Real device GPS only, same rule as every other
  // location use in the app (src/lib/device-location.ts); a guide who
  // denies location permission simply cannot go live, rather than going
  // live with an invented position.
  const triggerLiveBroadcast = async () => {
    if (!guideProfile) return;
    const generation = broadcastGeneration.current;
    const device = await getCurrentDeviceLocation();
    if (generation !== broadcastGeneration.current) return;
    if (!device.ok) {
      setIsBroadcasting(false);
      void apiService.stopGuideBroadcast(guideProfile.id).catch(() => undefined);
      toast(
        device.reason === 'PERMISSION_DENIED'
          ? t('travelGuide.locationPermissionRequiredForLive')
          : t('travelGuide.locationUnavailableForLive'),
        'error',
      );
      return;
    }
    try {
      const res = await apiService.updateGuideLiveStatus(guideProfile.id, {
        latitude: device.latitude,
        longitude: device.longitude,
      });
      if (res) {
        setLiveStatus((prev) => (prev ? { ...prev, location: res } : { location: res, activeGuiding: null }));
      }
    } catch (e) {
      if (generation !== broadcastGeneration.current) return;
      setIsBroadcasting(false);
      setLiveStatus(prev => prev ? { ...prev, location: null } : prev);
      logger.warn('Failed to broadcast live location:', e);
      toast(errorToastMessage(e, 'Location sharing stopped. Check your Privacy Settings.'), 'error');
    }
  };

  const toggleGuideBroadcast = async () => {
    if (!guideProfile) return;
    try {
      if (isBroadcasting) {
        broadcastGeneration.current += 1;
        await apiService.stopGuideBroadcast(guideProfile.id);
        setIsBroadcasting(false);
        setLiveStatus(prev => prev ? { ...prev, location: null } : prev);
      } else {
        await apiService.startGuideBroadcast(guideProfile.id);
        setIsBroadcasting(true);
        await triggerLiveBroadcast();
      }
    } catch (e) { toast(errorToastMessage(e, 'Could not change location sharing.'), 'error'); }
  };

  const handleSavePackage = async () => {
    if (!pkgTitle || !pkgPrice || !pkgDuration) {
      toast(t('travelGuide.packageFieldsRequired'), 'error');
      return;
    }
    if (!guideProfile) return;

    const payload = {
      title: pkgTitle,
      description: pkgDesc,
      price: parseFloat(pkgPrice),
      durationDays: parseInt(pkgDuration),
      citiesIncluded: pkgCities
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean),
    };

    try {
      if (editingPackage) {
        await apiService.updateGuidePackage(guideProfile.id, editingPackage.id, payload);
        toast(t('travelGuide.packageUpdated'), 'success');
      } else {
        await apiService.createGuidePackage(guideProfile.id, payload);
        toast(t('travelGuide.packageCreated'), 'success');
      }
      setPkgModalVisible(false);
      void fetchPackages(guideProfile.id);
    } catch {
      toast(t('travelGuide.failedToSavePackage'), 'error');
    }
  };

  const handleDeletePackage = async (pkgId: string) => {
    if (!guideProfile) return;
    const ok = await confirm({
      title: t('travelGuide.deletePackageTitle'),
      message: t('travelGuide.deletePackageMessage'),
      confirmLabel: t('travelGuide.delete'),
      destructive: true,
    });
    if (!ok) return;
    try {
      await apiService.deleteGuidePackage(guideProfile.id, pkgId);
      void fetchPackages(guideProfile.id);
      toast(t('travelGuide.packageDeleted'), 'success');
    } catch (e) {
      // Previously `catch {}` around an Alert — the underlying error was
      // discarded entirely, so a 403 and a network drop looked identical
      // (docs/REMEDIATION.md §0.3).
      logger.warn('[TravelGuide] Delete package failed:', e);
      toast(errorToastMessage(e, t('travelGuide.couldNotDeletePackage')), 'error');
    }
  };

  // docs/REMEDIATION.md §8.17: this used to set the picked video's local
  // file://(/blob:/data: on web) uri directly as videoUrl — reachable only
  // on this guide's own device. Same fix as §8.2/§8.4: upload first, only
  // ever keep the real, publicly-readable URL.
  const handlePickVideo = async () => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      recordConsent('PHOTOS', permission.granted);
      if (!permission.granted) {
        toast(t('travelGuide.galleryPermissionRequiredReels'), 'error');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['videos'],
        allowsEditing: true,
        quality: 1,
      });
      if (result.canceled || !result.assets || result.assets.length === 0) return;

      const asset = result.assets[0];
      const contentType = asset.mimeType === 'video/quicktime' ? 'video/quicktime' : 'video/mp4';
      setMediaUploading(true);
      try {
        const { uploadUrl, publicUrl } = await apiService.getGuideMediaUploadUrl(contentType);
        await uploadFileToUrl(asset.uri, uploadUrl, contentType);
        setSelectedVideoUri(publicUrl);
      } catch (uploadErr) {
        logger.warn('[TravelGuide] Video upload failed:', uploadErr);
        toast(errorToastMessage(uploadErr, t('travelGuide.couldNotUploadVideo')), 'error');
      } finally {
        setMediaUploading(false);
      }
    } catch (e) {
      logger.warn('Video pick error:', e);
    }
  };

  // loadGuideProfile (and the fetch* functions it calls) are plain functions
  // redeclared every render, not stable useCallbacks — adding it to the deps
  // array would refire this on every render instead of once on mount, which
  // is the intended behavior here.
  useEffect(() => {
    // False positive: loadGuideProfile's own setState calls happen after an
    // `await`, inside its promise continuation, not synchronously here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadGuideProfile();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identityRevision]);

  // Same reasoning applies to triggerLiveBroadcast below — it isn't a stable
  // reference either, so it's deliberately left out of the deps array rather
  // than tearing down and resetting this interval on every render.
  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | undefined;
    if (isBroadcasting && guideProfile) {
      intervalId = setInterval(() => {
        void triggerLiveBroadcast();
      }, 5000);
    }
    return () => {
      if (intervalId) clearInterval(intervalId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBroadcasting, guideProfile]);

  const [leads, setLeads] = useState<GuideLead[]>([]);
  const [sendingQuoteFor, setSendingQuoteFor] = useState<string | null>(null);
  // Bookings travellers have requested against this guide's packages.
  // GET /bookings/incoming has existed all along with nothing calling it,
  // so a request could arrive and the guide had no way to answer it - which
  // is also why no booking ever reached CONFIRMED and the earnings panel
  // could only ever read zero.
  const [bookings, setBookings] = useState<IncomingGuideBooking[]>([]);
  const [decidingBookingId, setDecidingBookingId] = useState<string | null>(null);

  // This used to add the lead id to a local Set and toast "your bid has
  // been sent to the traveler. They will be notified immediately." No
  // endpoint existed, nothing was stored, and nobody was notified. The
  // quote now persists and the organizer gets a real notification; whether
  // a lead has been quoted comes back on the lead itself, so it survives
  // leaving the screen.
  const handleSendQuote = async (lead: GuideLead) => {
    if (!guideProfile) return;
    const raw = (quoteInputs[lead.id] || '').trim();
    const amount = Number(raw);
    if (!raw || !Number.isFinite(amount) || amount <= 0) {
      toast(t('travelGuide.quoteInvalid'), 'error');
      return;
    }

    setSendingQuoteFor(lead.id);
    try {
      await apiService.sendGuideQuote(guideProfile.id, { tripId: lead.tripId, amount });
      toast(t('travelGuide.quoteSent', { amount: formatINR(amount) }), 'success');
      setQuoteInputs((prev) => ({ ...prev, [lead.id]: '' }));
      setSelectedLeadId(null);
      await fetchLeads(guideProfile.id);
    } catch (e) {
      logger.warn('[TravelGuide] Send quote failed:', e);
      toast(t('travelGuide.quoteFailed'), 'error');
    } finally {
      setSendingQuoteFor(null);
    }
  };

  // Filtered Leads
  const filteredLeads = leads.filter((l) => {
    const q = searchLeadQuery.toLowerCase();
    return l.tripName.toLowerCase().includes(q) || l.destination.toLowerCase().includes(q);
  });

  // ────────────────────────────────────────────────────────
  // TABS 2: UPLOAD STORIES & REELS STATE
  // ────────────────────────────────────────────────────────
  const [uploadCategory, setUploadCategory] = useState<'STORY' | 'REEL'>('STORY');
  const [uploadTheme, setUploadTheme] = useState<'LOCATION' | 'PRICING'>('LOCATION');
  const [mediaTitle, setMediaTitle] = useState('');
  const [mediaLocation, setMediaLocation] = useState('');
  const [mediaPrice, setMediaPrice] = useState('');
  // docs/REMEDIATION.md §8.17: these used to default to a hardcoded
  // Unsplash URL and offer a "Simulated media selection gallery" (the
  // original code's own comment) of 5 more hardcoded stock photos in place
  // of a real picker — publishing without ever picking anything just
  // published that stock photo as if it were the guide's own content.
  // Null until a real photo is picked and uploaded; the publish button is
  // disabled until then (see the JSX below).
  const [selectedCoverImage, setSelectedCoverImage] = useState<string | null>(null);
  const [selectedThumbnailUri, setSelectedThumbnailUri] = useState<string | null>(null);
  // True while a cover photo, thumbnail, or video is uploading to object
  // storage — the picker row disables itself and shows a spinner.
  const [mediaUploading, setMediaUploading] = useState(false);

  const [activeMedia, setActiveMedia] = useState<UploadedMedia[]>([]);

  const pickAndUploadImage = async (onUploaded: (publicUrl: string) => void) => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      recordConsent('PHOTOS', permission.granted);
      if (!permission.granted) {
        toast(t('travelGuide.galleryPermissionRequiredPhoto'), 'error');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [3, 4],
        quality: 0.85,
      });
      if (result.canceled || !result.assets || result.assets.length === 0) return;

      const asset = result.assets[0];
      const contentType =
        asset.mimeType === 'image/png' || asset.mimeType === 'image/webp' ? asset.mimeType : 'image/jpeg';
      setMediaUploading(true);
      try {
        const { uploadUrl, publicUrl } = await apiService.getGuideMediaUploadUrl(contentType);
        await uploadFileToUrl(asset.uri, uploadUrl, contentType);
        onUploaded(publicUrl);
      } catch (uploadErr) {
        logger.warn('[TravelGuide] Photo upload failed:', uploadErr);
        toast(errorToastMessage(uploadErr, t('travelGuide.couldNotUploadPhoto')), 'error');
      } finally {
        setMediaUploading(false);
      }
    } catch (e) {
      logger.warn('Image pick error:', e);
    }
  };

  const pickCoverImage = () => pickAndUploadImage(setSelectedCoverImage);
  const pickThumbnail = () => pickAndUploadImage(setSelectedThumbnailUri);

  const handlePublishMedia = async () => {
    if (!mediaTitle.trim() || !mediaLocation.trim()) {
      toast(t('travelGuide.fillTitleLocation'), 'error');
      return;
    }
    if (uploadCategory === 'REEL' && !selectedVideoUri) {
      toast(t('travelGuide.noVideoSelected'), 'error');
      return;
    }
    if (uploadCategory === 'STORY' && !selectedCoverImage) {
      toast(t('travelGuide.noPhotoSelected'), 'error');
      return;
    }
    if (!guideProfile) return;

    const caption = `${mediaTitle.trim()} | ${mediaLocation.trim()}${uploadTheme === 'PRICING' && mediaPrice.trim() ? ` | ₹${mediaPrice.trim()}/Day` : ''}`;

    try {
      // docs/REMEDIATION.md §8.17: this always called uploadGuideReel
      // regardless of uploadCategory, so a "Quick Story" post silently
      // created a GuideReel row instead of a TravelStory. STORY and REEL
      // are different content types with different backend homes.
      if (uploadCategory === 'STORY') {
        await apiService.createStory({
          title: mediaTitle.trim(),
          content: caption,
          coverImg: selectedCoverImage ?? undefined,
          location: mediaLocation.trim(),
          hasReel: false,
        });
      } else {
        // Guaranteed by the uploadCategory === 'REEL' guard at the top of
        // this function, but TS can't narrow selectedVideoUri across that
        // compound `uploadCategory === 'REEL' && !selectedVideoUri` check.
        if (!selectedVideoUri) return;
        await apiService.uploadGuideReel(guideProfile.id, {
          videoUrl: selectedVideoUri,
          thumbnailUrl: selectedThumbnailUri || undefined,
          caption,
        });
      }

      // Also add to local state for immediate UI feedback
      const newItem: UploadedMedia = {
        id: `m-${Date.now()}`,
        type: uploadCategory,
        title: mediaTitle.trim(),
        category: uploadTheme,
        image: (uploadCategory === 'STORY' ? selectedCoverImage : selectedThumbnailUri) ?? '',
        location: mediaLocation.trim(),
        price: uploadTheme === 'PRICING' ? (mediaPrice.trim() ? `₹${mediaPrice.trim()}/Day` : undefined) : undefined,
        likes: 0,
        date: t('travelGuide.justNow'),
      };
      setActiveMedia([newItem, ...activeMedia]);

      // Refresh reels from server
      void fetchReels(guideProfile.id);

      setMediaTitle('');
      setMediaLocation('');
      setMediaPrice('');
      setSelectedCoverImage(null);
      setSelectedThumbnailUri(null);
      setSelectedVideoUri(null);
      toast(
        uploadCategory === 'STORY' ? t('travelGuide.publishedStory') : t('travelGuide.publishedReel'),
        'success',
      );
    } catch (e) {
      logger.warn('[TravelGuide] Publish media failed:', e);
      toast(errorToastMessage(e, t('travelGuide.couldNotPublishContent')), 'error');
    }
  };

  // ────────────────────────────────────────────────────────
  // TABS 3: PLANNING, ESTIMATOR, BUDGET & LODGING STATE
  // ────────────────────────────────────────────────────────
  const [plannerTab, setPlannerTab] = useState<'itinerary' | 'estimator' | 'budget' | 'lodging'>('itinerary');

  // docs/REMEDIATION.md §9.3/§9.4 follow-up: an itineraryDays/handleAddDay
  // feature (seeded with hardcoded "Arrival & Local Market Walk"-style fake
  // days) used to live here but was never rendered anywhere in this file's
  // JSX — no form, no list, nothing called handleAddDay. Removed rather than
  // wired up, since there's no UI to connect it to and inventing one is a
  // product decision, not a lint fix.

  // Time Estimator
  const [estFrom, setEstFrom] = useState('');
  const [estTo, setEstTo] = useState('');
  const [estDist, setEstDist] = useState('');
  const [estMode, setEstMode] = useState<'BIKE' | 'CAR' | 'TRAIN' | 'PLANE'>('CAR');
  const [estimationResult, setEstimationResult] = useState<string | null>(null);

  const calculateEstimation = () => {
    const distanceVal = parseFloat(estDist);
    if (!estFrom.trim() || !estTo.trim() || isNaN(distanceVal) || distanceVal <= 0) {
      toast(t('travelGuide.provideValidRoute'), 'error');
      return;
    }

    let avgSpeed = 45; // km/h
    let loadingBuffer = 0.5; // hrs
    if (estMode === 'BIKE') avgSpeed = 38;
    if (estMode === 'TRAIN') {
      avgSpeed = 65;
      loadingBuffer = 1.0;
    }
    if (estMode === 'PLANE') {
      avgSpeed = 600;
      loadingBuffer = 2.5; // check-in/airport buffer
    }

    const travelHrs = distanceVal / avgSpeed;
    const totalTime = travelHrs + loadingBuffer;
    const hours = Math.floor(totalTime);
    const minutes = Math.round((totalTime - hours) * 60);

    const timeString = `${hours > 0 ? `${hours}h ` : ''}${minutes}m`;
    setEstimationResult(
      t('travelGuide.estimationResultText', {
        from: estFrom.trim(),
        to: estTo.trim(),
        distance: distanceVal,
        mode: t(TRANSIT_MODE_LABEL_KEYS[estMode]),
        time: timeString,
      }),
    );
  };

  // Budget Calculator — starts empty. These used to be pre-filled with
  // invented amounts (1500/800/2200/1500/500) that looked like real
  // defaults; a user who tapped "Run Cost Analysis" without touching a
  // field got a total built entirely out of numbers nobody entered.
  const [costTransport, setCostTransport] = useState('');
  const [costFood, setCostFood] = useState('');
  const [costLodge, setCostLodge] = useState('');
  const [costGuide, setCostGuide] = useState('');
  const [costMisc, setCostMisc] = useState('');
  const [budgetBreakdown, setBudgetBreakdown] = useState<{ total: number; percentages: Record<string, number> } | null>(
    null,
  );

  const calculateBudgetBreakdown = () => {
    const tr = parseFloat(costTransport) || 0;
    const fd = parseFloat(costFood) || 0;
    const ld = parseFloat(costLodge) || 0;
    const gd = parseFloat(costGuide) || 0;
    const ms = parseFloat(costMisc) || 0;

    const total = tr + fd + ld + gd + ms;
    if (total === 0) {
      toast(t('travelGuide.zeroCostError'), 'error');
      return;
    }

    setBudgetBreakdown({
      total,
      percentages: {
        Transport: (tr / total) * 100,
        Food: (fd / total) * 100,
        Lodging: (ld / total) * 100,
        'Guide Fee': (gd / total) * 100,
        Misc: (ms / total) * 100,
      },
    });
  };

  // Accommodations: no accommodation-booking model exists yet — see the
  // comment on the lodging sub-tab's render below for why the previous
  // fully-invented listings were removed rather than kept.

  // ────────────────────────────────────────────────────────
  // TABS 4: LIVE WEATHER
  // ────────────────────────────────────────────────────────
  // Only ever one real location (wherever the guide's device/last broadcast
  // actually is) — the multi-city selector this used to have made no sense
  // once every other city in it was fake anyway.
  const currentW: WeatherData | null = liveWeatherData
    ? {
        city: t('travelGuide.guideLocationFallback'),
        temp: liveWeatherData.temp || '—',
        condition: liveWeatherData.condition || '—',
        wind: liveWeatherData.windSpeed || '—',
      }
    : null;

  // ────────────────────────────────────────────────────────
  // TABS 5: SAFETY HUB & EMERGENCY CONTACTS
  // ────────────────────────────────────────────────────────
  // Places a real call. This used to pop an Alert reading "Initiating
  // cellular call to ..." and dial nothing — a helpline button on a safety
  // screen that did not work, which is the §8.9 hazard again.
  const handleEmergencyCall = (name: string, phone: string) => {
    const dialable = phone.replace(/[^\d+]/g, '');
    Linking.openURL(`tel:${dialable}`).catch((e: unknown) => {
      logger.warn('[TravelGuide] Failed to open the phone dialer:', e);
      toast(t('travelGuide.couldNotOpenDialerFor', { phone, name }), 'error');
    });
  };

  // Static helpline contacts (always shown)
  const emergencyContacts = [
    {
      titleKey: 'travelGuide.contactNationalTouristHelpline',
      phone: '1800-11-1363',
      descKey: 'travelGuide.contactNationalTouristHelplineDesc',
      color: C.blue,
      Icon: PhoneCall,
    },
    {
      titleKey: 'travelGuide.contactPoliceEmergency',
      phone: '112',
      descKey: 'travelGuide.contactPoliceEmergencyDesc',
      color: C.rose,
      Icon: Shield,
    },
    {
      titleKey: 'travelGuide.contactNationalMedicalHelpline',
      phone: '102',
      descKey: 'travelGuide.contactNationalMedicalHelplineDesc',
      color: C.green,
      Icon: HeartPulse,
    },
    {
      titleKey: 'travelGuide.contactStateDisasterDesk',
      phone: '1070',
      descKey: 'travelGuide.contactStateDisasterDeskDesc',
      color: C.amber,
      Icon: AlertTriangle,
    },
  ];

  // Safety alerts now come from DB (sosAlerts state) — map for display
  const safetyAlerts =
    sosAlerts.length > 0
      ? sosAlerts.map((a) => ({
          id: a.id,
          type: a.status === 'ACTIVE' ? 'DANGER' : 'INFO',
          location: t('travelGuide.sosAlertLocation', { lat: a.latitude?.toFixed(4), lon: a.longitude?.toFixed(4) }),
          message: t('travelGuide.sosAlertMessage', {
            name: a.userName || t('travelGuide.unknownUser'),
            time: a.timestamp || t('travelGuide.unknownTime'),
          }),
        }))
      : [{ id: 'empty', type: 'INFO', location: t('travelGuide.allClear'), message: t('travelGuide.noActiveSosAlerts') }];

  // Real zero week, shown only until the actual GuideEarnings response
  // (which always has this same shape) arrives — see the chart render below.
  const EMPTY_WEEK_CHART = [
    { day: t('createTrip.weekdayMon'), amt: 0, height: 5, amtText: '₹0' },
    { day: t('createTrip.weekdayTue'), amt: 0, height: 5, amtText: '₹0' },
    { day: t('createTrip.weekdayWed'), amt: 0, height: 5, amtText: '₹0' },
    { day: t('createTrip.weekdayThu'), amt: 0, height: 5, amtText: '₹0' },
    { day: t('createTrip.weekdayFri'), amt: 0, height: 5, amtText: '₹0' },
    { day: t('createTrip.weekdaySat'), amt: 0, height: 5, amtText: '₹0' },
    { day: t('createTrip.weekdaySun'), amt: 0, height: 5, amtText: '₹0' },
  ];

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.container}>
      <StatusBar barStyle="dark-content" backgroundColor="#FFFFFF" />

      {/* Executive Clean Header */}
      <View style={styles.headerGradient}>
        <View style={styles.header}>
          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => {
              setCurrentRole('TOURIST');
              if (router.canGoBack()) {
                router.back();
              } else {
                router.replace('/');
              }
            }}
            style={styles.backBtn}
            accessibilityRole="button"
            accessibilityLabel={t('travelGuide.goBack')}
          >
            <ArrowLeft size={18} color={C.text} />
          </TouchableOpacity>
          <View style={styles.headerTitleWrap}>
            <Text style={styles.headerTitle}>{t('travelGuide.headerTitle')}</Text>
            <Text style={styles.headerSub}>{t('travelGuide.headerSub')}</Text>
          </View>
          {/* Used to render unconditionally for every guide regardless of
              verifiedStatus — a fake trust signal identical to the one
              §2.6 already removed server-side. Only a real VERIFIED
              profile gets the green badge now; PENDING gets an honest
              amber one instead of nothing standing out as false. */}
          {guideStatus === 'ready' && guideProfile && (
            <View style={[styles.badgeOfficialGradient, guideProfile.verifiedStatus !== 'VERIFIED' && styles.badgePendingGradient]}>
              <Shield size={12} color={guideProfile.verifiedStatus === 'VERIFIED' ? '#047857' : '#B45309'} strokeWidth={2.5} />
              <Text style={[styles.badgeOfficialText, guideProfile.verifiedStatus !== 'VERIFIED' && styles.badgePendingText]}>
                {guideProfile.verifiedStatus === 'VERIFIED'
                  ? t('travelGuide.verifiedBadge')
                  : t('travelGuide.pendingVerificationBadge')}
              </Text>
            </View>
          )}
          {guideStatus === 'pendingReview' ? <Text style={styles.reviewGateBadge}>PENDING REVIEW · GUIDE ACCESS LOCKED</Text> : null}
          {guideStatus === 'rejected' ? <Text style={styles.reviewRejectedBadge}>APPLICATION NOT APPROVED</Text> : null}
        </View>

        {/* Floating Capsule Navigation Bar — only once there's a real
            dashboard behind it to navigate. */}
        {guideStatus === 'ready' && (
        <View style={styles.tabBarContainer}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabBarScroll}>
            {[
              { key: 'leads', labelKey: 'travelGuide.tabHubEarnings', Icon: TrendingUp },
              { key: 'upload', labelKey: 'travelGuide.tabUploadReels', Icon: UploadCloud },
              { key: 'planning', labelKey: 'travelGuide.tabGuidance', Icon: Compass },
              { key: 'weather', labelKey: 'travelGuide.tabLiveInfo', Icon: Sun },
              { key: 'safety', labelKey: 'travelGuide.tabSafetyDesk', Icon: ShieldAlert },
            ].map((tab) => {
              const isActive = activeTab === tab.key;
              return (
                <TouchableOpacity
                  key={tab.key}
                  style={[styles.tabItem, isActive && styles.tabItemActive]}
                  onPress={() => setActiveTab(tab.key as typeof activeTab)}
                  activeOpacity={0.85}
                  accessibilityRole="tab"
                  accessibilityLabel={t(tab.labelKey)}
                  accessibilityState={{ selected: isActive }}
                >
                  <tab.Icon size={14} color={isActive ? C.white : C.textSec} strokeWidth={isActive ? 2.5 : 1.8} />
                  <Text style={[styles.tabLabel, { color: isActive ? C.white : C.textSec }]}>{t(tab.labelKey)}</Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        </View>
        )}
      </View>

      {guideStatus === 'notSignedIn' && (
        <ScreenEmpty
          title={t('travelGuide.signInTitle')}
          message={t('travelGuide.signInMessage')}
          actionLabel={t('travelGuide.signIn')}
          onAction={() => router.push('/auth')}
        />
      )}

      {guideStatus === 'loading' && <ScreenLoading label={t('travelGuide.loadingGuideDashboard')} />}

      {guideStatus === 'error' && (
        <ScreenError
          title={t('travelGuide.loadFailedTitle')}
          message={t('travelGuide.loadFailedMessage')}
          onRetry={() => void loadGuideProfile()}
        />
      )}

      {guideStatus === 'notApplied' && (
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[
            styles.applyScrollContent,
            { paddingBottom: Math.max(insets.bottom, 24) + 80 },
          ]}
        >
          <View style={styles.applyCard}>
            <View style={styles.applyIconWrap}>
              <Compass size={24} color={C.blue} />
            </View>
            <Text style={styles.applyTitle}>{t('travelGuide.applyTitle')}</Text>
            <Text style={styles.applyBody}>{t('travelGuide.applyBody')}</Text>

            <Input
              label={t('travelGuide.applyLicenseNumber')}
              value={applyLicenseNumber}
              onChangeText={setApplyLicenseNumber}
              placeholder={t('travelGuide.applyLicenseNumberPlaceholder')}
            />
            <Text style={styles.applyOptionalNote}>{t('travelGuide.applyLicenseOptionalHelp')}</Text>
            <Input
              label={t('travelGuide.applyExperienceYears')}
              value={applyExperienceYears}
              onChangeText={setApplyExperienceYears}
              placeholder="3"
              keyboardType="numeric"
            />
            <GuidePlacesPicker value={applyExpertisePlaces} onChange={setApplyExpertisePlaces} />
            <Input
              label={t('travelGuide.applyLanguagesSpoken')}
              value={applyLanguagesSpoken}
              onChangeText={setApplyLanguagesSpoken}
              placeholder={t('travelGuide.applyLanguagesSpokenPlaceholder')}
            />
            <Input
              label={t('travelGuide.applyHourlyRate')}
              value={applyHourlyRate}
              onChangeText={setApplyHourlyRate}
              placeholder="350"
              keyboardType="numeric"
            />
            <Input
              label={t('travelGuide.applyDailyRate')}
              value={applyDailyRate}
              onChangeText={setApplyDailyRate}
              placeholder="2500"
              keyboardType="numeric"
            />

            <GuideIdentityForm value={identityDraft} onChange={setIdentityDraft} disabled={applying} />
            <Button
              label={t('travelGuide.applySubmit')}
              onPress={() => void handleApplyToBeGuide()}
              loading={applying}
              fullWidth
              style={{ marginTop: 10, marginBottom: 12 }}
            />
          </View>
        </ScrollView>
      )}

      {guideStatus === 'identityRequired' && guideProfile && <ScrollView contentContainerStyle={styles.applyScrollContent}>
        <View style={styles.applyCard}>
          <Text style={styles.applyTitle}>Complete your guide identity documents</Text>
          <Text style={styles.applyBody}>A government ID and recent portrait are required for admin approval. Submitting replacement documents starts a new guide review.</Text>
          <GuideIdentityForm value={identityDraft} onChange={setIdentityDraft} disabled={applying} />
          <Button label="Submit documents for review" onPress={() => void handleSubmitIdentity()} loading={applying} fullWidth />
        </View>
      </ScrollView>}

      {guideStatus === 'pendingReview' && guideProfile && (
        <View style={{ flex: 1 }}>
        <ScreenEmpty
          title={t('travelGuide.pendingReviewTitle')}
          message={guideProfile.licenseNumber && guideProfile.licenseReviewStatus !== 'APPROVED'
            ? t('travelGuide.pendingLicenseReviewMessage')
            : t('travelGuide.pendingGuideReviewMessage')}
          actionLabel={t('travelGuide.checkReviewStatus')}
          onAction={() => void loadGuideProfile()}
        />
        <Button label="Replace identity documents" onPress={() => { setIdentityDraft(emptyGuideIdentity()); setGuideStatus('identityRequired'); }} />
        </View>
      )}

      {guideStatus === 'rejected' && (
        <View style={{ flex: 1 }}><ScreenEmpty title={t('travelGuide.guideReviewRejectedTitle')} message={t('travelGuide.guideReviewRejectedMessage')} /><Button label="Submit replacement identity documents" onPress={() => { setIdentityDraft(emptyGuideIdentity()); setGuideStatus('identityRequired'); }} /></View>
      )}

      {guideStatus === 'ready' && (
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(insets.bottom, 24) + 60 }]}>
        {/* ========================================================
            TAB 1: LEADS & EARNINGS DASHBOARD
            ======================================================== */}
        {activeTab === 'leads' && (
          <View>
            {guideProfile?.archivedAt ? <Text style={{ color: '#b91c1c', marginBottom: 12 }}>Your guide listing is archived. Existing history is retained; contact the admin to restore new guide work.</Text> : null}
            <GuideAssignments />
            {/* Premium Executive Sapphire Wallet Card */}
            <LinearGradient
              colors={['#0F2952', '#0A1E3D']}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={styles.walletCard}
            >
              <View style={styles.walletCardAccent} />
              <View style={styles.walletHeader}>
                <View>
                  <Text style={styles.walletLabel}>{t('travelGuide.totalWalletBalance')}</Text>
                  <View style={styles.amountRow}>
                    <Text style={styles.walletBalance}>
                      {formatINR(earnings?.walletBalance, { fallback: t('common.notAvailable') })}
                    </Text>
                  </View>
                </View>
              </View>

              <View style={styles.walletDivider} />

              <View style={styles.statsRow}>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t('travelGuide.activeLeads')}</Text>
                  <Text style={[styles.statValue, { color: C.cyan }]}>
                    {earnings ? earnings.activeLeadsCount : leads.length}
                  </Text>
                </View>
                <View style={styles.statBoxVerticalDivider} />
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t('travelGuide.rating')}</Text>
                  <Text style={[styles.statValue, { color: C.amberGlow }]}>
                    {/* Null until a real review exists. The column used to
                        default to 5.0, so a brand-new unverified guide was
                        shown top marks they had not earned. */}
                    {guideProfile?.rating != null ? `${guideProfile.rating.toFixed(1)} ★` : t('travelGuide.noRatingYet')}
                  </Text>
                </View>
                <View style={styles.statBoxVerticalDivider} />
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t('travelGuide.completedTrips')}</Text>
                  <Text style={[styles.statValue, { color: C.greenGlow }]}>
                    {earnings ? earnings.completedTripsCount : 0}
                  </Text>
                </View>
              </View>

              {/* Earnings Mini Chart Graphic */}
              <Text style={styles.sectionLabelInline}>{t('travelGuide.weeklyEarningsProgress')}</Text>
              <View style={styles.chartContainer}>
                {(
                  // No fabricated non-zero week (₹1.5k/₹2.2k/...) here while
                  // earnings hasn't loaded yet — the real all-zero week
                  // (matching exactly what the backend itself returns for a
                  // guide with no bookings, backend/src/api/routes/
                  // guides.ts's /:id/earnings) is the honest placeholder.
                  earnings?.chartData ?? EMPTY_WEEK_CHART
                ).map((item, idx) => {
                  const isWeekend = idx === 5 || idx === 6;
                  return (
                    <View key={idx} style={styles.chartCol}>
                      <Text style={styles.chartBarValue}>{item.amtText}</Text>
                      <LinearGradient
                        colors={isWeekend ? [C.purpleGlow, C.purple] : [C.blueGlow, C.blue]}
                        style={[styles.chartBar, { height: item.height }]}
                      />
                      <Text style={[styles.chartDayText, isWeekend && { color: C.purpleGlow }]}>{item.day}</Text>
                    </View>
                  );
                })}
              </View>
            </LinearGradient>

            {/* Booking requests from travellers */}
            {bookings.length > 0 && (
              <View style={styles.bookingsBlock}>
                <Text style={styles.subTitle}>{t('travelGuide.bookingRequests')}</Text>
                {bookings.map((b) => {
                  const busy = decidingBookingId === b.id;
                  return (
                    <View key={b.id} style={styles.bookingCard}>
                      <View style={styles.bookingHeaderRow}>
                        <Avatar uri={b.travellerAvatar} name={b.travellerName} size={34} />
                        <View style={{ flex: 1 }}>
                          <Text style={styles.bookingName} numberOfLines={1}>
                            {b.travellerName}
                          </Text>
                          <Text style={styles.bookingMeta}>
                            {t('travelGuide.bookingTravelDate', { date: formatDateShort(b.travelDate) })}
                          </Text>
                        </View>
                        <Text style={styles.bookingAmount}>{formatINR(b.amount)}</Text>
                      </View>

                      {b.status === 'PENDING' ? (
                        <View style={styles.bookingActions}>
                          <Button
                            label={t('travelGuide.declineBooking')}
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onPress={() => void decideBooking(b.id, 'CANCELLED')}
                          />
                          <Button
                            label={t('travelGuide.confirmBooking')}
                            size="sm"
                            loading={busy}
                            onPress={() => void decideBooking(b.id, 'CONFIRMED')}
                          />
                        </View>
                      ) : b.status === 'CONFIRMED' ? (
                        <View style={styles.bookingActions}>
                          <Button
                            label={t('travelGuide.markCompleted')}
                            size="sm"
                            loading={busy}
                            onPress={() => void decideBooking(b.id, 'COMPLETED')}
                          />
                        </View>
                      ) : (
                        <Text style={styles.bookingMeta}>
                          {t(BOOKING_STATUS_LABEL_KEYS[b.status] ?? 'travelGuide.bookingStatusPending')}
                        </Text>
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            {/* Tourist Customers Lead Search */}
            <View style={styles.leadHeader}>
              <View>
                <Text style={styles.subTitle}>{t('travelGuide.touristLeadFinder')}</Text>
                <Text style={styles.descSec}>{t('travelGuide.connectWithTravellersDesc')}</Text>
              </View>
              <View style={styles.badgeLive}>
                <View style={styles.liveDot} />
                <Text style={styles.liveLabel}>{t('travelGuide.liveFeeds')}</Text>
              </View>
            </View>

            <Input
              placeholder={t('travelGuide.searchLeadsPlaceholder')}
              value={searchLeadQuery}
              onChangeText={setSearchLeadQuery}
              icon={<Search size={16} color={C.textSec} />}
              containerStyle={{ marginBottom: 14 }}
            />

            {leadsLoading ? (
              <ScreenLoading label={t('travelGuide.loadingLeads')} />
            ) : filteredLeads.length === 0 ? (
              <ScreenEmpty
                title={t('travelGuide.noMatchingLeadsTitle')}
                message={
                  leads.length === 0
                    ? t('travelGuide.noLeadsYetMessage')
                    : t('travelGuide.noLeadsMatchSearchMessage')
                }
              />
            ) : null}

            {filteredLeads.map((lead) => {
              const isSelected = selectedLeadId === lead.id;
              // Server truth, not a local Set that died on unmount.
              const existingQuote = lead.quote;
              const isSending = sendingQuoteFor === lead.id;

              return (
                <View key={lead.id} style={[styles.leadCard, isSelected && styles.leadCardSelected]}>
                  {isSelected && <View style={styles.activeBorderGlow} />}
                  <View style={styles.leadHeaderRow}>
                    {/* A lead is a trip that needs a guide, not a person.
                        It used to show the name and photo of whoever had
                        asked to join — travellers who had never contacted
                        this guide. */}
                    <View style={[styles.avatarBorder, styles.leadAvatarPlaceholder]}>
                      <MapPin size={16} color={C.textSec} />
                    </View>
                    <View style={styles.leadInfo}>
                      <Text style={styles.leadName} numberOfLines={1}>
                        {lead.tripName}
                      </Text>
                      <View style={styles.leadDestinationRow}>
                        <MapPin size={11} color={C.green} />
                        <Text style={styles.leadDestination} numberOfLines={1}>
                          {lead.destination}
                        </Text>
                      </View>
                    </View>
                    <View style={styles.leadRight}>
                      <Text style={styles.leadDays}>
                        {t('travelGuide.leadDays', { count: lead.durationDays })}
                      </Text>
                    </View>
                  </View>

                  <View style={styles.leadMetaRow}>
                    <Text style={styles.leadMetaItem}>
                      {t('travelGuide.leadGroupSize', { count: lead.groupSize })}
                    </Text>
                    <Text style={styles.leadMetaItem}>
                      {t('travelGuide.leadInterested', { count: lead.interestedCount })}
                    </Text>
                    <Text style={styles.leadMetaItem}>{formatINR(lead.budget)}</Text>
                  </View>

                  {/* Toggle Detailed Lead quote input */}
                  {isSelected ? (
                    <View style={styles.quoteInputsBox}>
                      <View style={styles.quoteInputsHeader}>
                        <Text style={styles.quoteInputLabel}>{t('travelGuide.sendAQuote')}</Text>
                      </View>
                      <Text style={styles.quoteSchedulePreview}>
                        {t('travelGuide.proposePackagePrice', { tripName: lead.tripName })}
                      </Text>

                      <View style={styles.bidRow}>
                        <View style={styles.currencyPrefix}>
                          <Text style={styles.currencyPrefixText}>₹</Text>
                        </View>
                        <TextInput
                          style={styles.bidInput}
                          placeholder={t('travelGuide.quotePackageBudget')}
                          placeholderTextColor={C.textMuted}
                          keyboardType="numeric"
                          value={quoteInputs[lead.id] || ''}
                          onChangeText={(text) => setQuoteInputs({ ...quoteInputs, [lead.id]: text })}
                          editable={!isSending}
                        />
                        <TouchableOpacity
                          style={[styles.sendQuoteBtn, isSending && styles.sendQuoteBtnDisabled]}
                          onPress={() => void handleSendQuote(lead)}
                          disabled={isSending}
                          activeOpacity={0.8}
                          accessibilityRole="button"
                          accessibilityState={{ disabled: isSending }}
                          accessibilityLabel={t('travelGuide.submitQuote')}
                        >
                          {isSending ? (
                            <ActivityIndicator size="small" color={C.bg} />
                          ) : (
                            <Text style={styles.sendQuoteBtnText}>{t('travelGuide.submitQuote')}</Text>
                          )}
                        </TouchableOpacity>
                      </View>
                    </View>
                  ) : (
                    <View style={styles.leadActionRow}>
                      <Text style={styles.dateLabel}>
                        {t('travelGuide.leadDeparts', { date: formatDate(lead.startDate) })}
                      </Text>
                      {existingQuote ? (
                        <View style={styles.quoteSentTag}>
                          <CheckCircle size={11} color={QUOTE_STATUS_COLORS[existingQuote.status]} />
                          <Text style={styles.quoteSentTagText}>
                            {t(QUOTE_STATUS_LABEL_KEYS[existingQuote.status], {
                              amount: formatINR(existingQuote.amount),
                            })}
                          </Text>
                        </View>
                      ) : (
                        <TouchableOpacity
                          style={styles.applyLeadBtn}
                          onPress={() => setSelectedLeadId(lead.id)}
                          activeOpacity={0.7}
                          accessibilityRole="button"
                          accessibilityLabel={t('travelGuide.quoteTrip')}
                        >
                          <Text style={styles.applyLeadBtnText}>{t('travelGuide.quoteTrip')}</Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        )}

        {/* ========================================================
            TAB 2: REELS & STORIES UPLOAD
            ======================================================== */}
        {activeTab === 'upload' && (
          <View>
            <View style={styles.cardHeader}>
              <Text style={styles.subTitle}>{t('travelGuide.broadcasterPanel')}</Text>
              <Text style={styles.descSec}>{t('travelGuide.broadcasterPanelDesc')}</Text>
            </View>

            <View style={styles.uploadOptionsBox}>
              <Text style={styles.formInputLabel}>{t('travelGuide.contentFormat')}</Text>
              <View style={styles.selectorRow}>
                <TouchableOpacity
                  style={[styles.selectorBtn, uploadCategory === 'STORY' && styles.selectorBtnActive]}
                  onPress={() => setUploadCategory('STORY')}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel={t('travelGuide.quickStory')}
                  accessibilityState={{ selected: uploadCategory === 'STORY' }}
                >
                  <ImageIcon size={15} color={uploadCategory === 'STORY' ? C.white : C.textSec} />
                  <Text style={[styles.selectorLabelText, { color: uploadCategory === 'STORY' ? C.white : C.textSec }]}>
                    {t('travelGuide.quickStory')}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.selectorBtn, uploadCategory === 'REEL' && styles.selectorBtnActive]}
                  onPress={() => setUploadCategory('REEL')}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel={t('travelGuide.travelReel')}
                  accessibilityState={{ selected: uploadCategory === 'REEL' }}
                >
                  <Video size={15} color={uploadCategory === 'REEL' ? C.white : C.textSec} />
                  <Text style={[styles.selectorLabelText, { color: uploadCategory === 'REEL' ? C.white : C.textSec }]}>
                    {t('travelGuide.travelReel')}
                  </Text>
                </TouchableOpacity>
              </View>

              <Text style={styles.formInputLabel}>{t('travelGuide.categoryTheme')}</Text>
              <View style={styles.selectorRow}>
                <TouchableOpacity
                  style={[styles.selectorBtnAlt, uploadTheme === 'LOCATION' && styles.selectorBtnAltActive]}
                  onPress={() => setUploadTheme('LOCATION')}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel={t('travelGuide.touristSpot')}
                  accessibilityState={{ selected: uploadTheme === 'LOCATION' }}
                >
                  <Compass size={13} color={uploadTheme === 'LOCATION' ? C.white : C.textSec} />
                  <Text style={[styles.selectorLabelText, { color: uploadTheme === 'LOCATION' ? C.white : C.textSec }]}>
                    {t('travelGuide.touristSpot')}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.selectorBtnAlt, uploadTheme === 'PRICING' && styles.selectorBtnAltActive]}
                  onPress={() => setUploadTheme('PRICING')}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel={t('travelGuide.pricePackages')}
                  accessibilityState={{ selected: uploadTheme === 'PRICING' }}
                >
                  <FileText size={13} color={uploadTheme === 'PRICING' ? C.white : C.textSec} />
                  <Text style={[styles.selectorLabelText, { color: uploadTheme === 'PRICING' ? C.white : C.textSec }]}>
                    {t('travelGuide.pricePackages')}
                  </Text>
                </TouchableOpacity>
              </View>

              {/* Form inputs */}
              <Input
                label={t('travelGuide.captionDescription')}
                placeholder={t('travelGuide.captionPlaceholder')}
                value={mediaTitle}
                onChangeText={setMediaTitle}
                containerStyle={styles.formFieldGap}
              />

              <Input
                label={t('travelGuide.locationTag')}
                placeholder={t('travelGuide.locationTagPlaceholder')}
                value={mediaLocation}
                onChangeText={setMediaLocation}
                containerStyle={styles.formFieldGap}
              />

              {uploadTheme === 'PRICING' && (
                <Input
                  label={t('travelGuide.tripPackagePriceList')}
                  placeholder={t('travelGuide.tripPackagePricePlaceholder')}
                  keyboardType="numeric"
                  value={mediaPrice}
                  onChangeText={setMediaPrice}
                  containerStyle={styles.formFieldGap}
                />
              )}

              {/* docs/REMEDIATION.md §8.17: real pickers, uploaded to object
                  storage before selection can complete — no more stock-photo
                  "gallery". STORY needs a cover photo; REEL needs a video
                  and, optionally, a thumbnail. */}
              <Text style={styles.formInputLabel}>
                {uploadCategory === 'STORY' ? t('travelGuide.coverPhoto') : t('travelGuide.videoAndThumbnail')}
              </Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.galleryPreviewScroll}>
                {uploadCategory === 'REEL' && (
                  <TouchableOpacity
                    style={[
                      styles.galleryItemBtn,
                      { justifyContent: 'center', alignItems: 'center', backgroundColor: C.cardAlt },
                      !!selectedVideoUri && styles.galleryItemBtnSelected,
                    ]}
                    onPress={handlePickVideo}
                    activeOpacity={0.8}
                    disabled={mediaUploading}
                    accessibilityRole="button"
                    accessibilityLabel={selectedVideoUri ? t('travelGuide.videoSelected') : t('travelGuide.pickVideo')}
                  >
                    <Video size={24} color={selectedVideoUri ? C.green : C.blueGlow} style={{ alignSelf: 'center' }} />
                    <Text style={{ fontSize: 12, color: C.textSec, marginTop: 4, textAlign: 'center' }}>
                      {selectedVideoUri ? t('travelGuide.videoSelected') : t('travelGuide.pickVideo')}
                    </Text>
                  </TouchableOpacity>
                )}

                <TouchableOpacity
                  style={[
                    styles.galleryItemBtn,
                    { justifyContent: 'center', alignItems: 'center', backgroundColor: C.cardAlt },
                    !!(uploadCategory === 'STORY' ? selectedCoverImage : selectedThumbnailUri) &&
                      styles.galleryItemBtnSelected,
                  ]}
                  onPress={uploadCategory === 'STORY' ? pickCoverImage : pickThumbnail}
                  activeOpacity={0.8}
                  disabled={mediaUploading}
                  accessibilityRole="button"
                  accessibilityLabel={uploadCategory === 'STORY' ? t('travelGuide.pickCoverPhoto') : t('travelGuide.pickThumbnail')}
                >
                  {(uploadCategory === 'STORY' ? selectedCoverImage : selectedThumbnailUri) ? (
                    <Image
                      source={{ uri: (uploadCategory === 'STORY' ? selectedCoverImage : selectedThumbnailUri)! }}
                      style={styles.galleryItemImage}
                    />
                  ) : (
                    <>
                      <ImageIcon size={24} color={C.blueGlow} style={{ alignSelf: 'center' }} />
                      <Text style={{ fontSize: 12, color: C.textSec, marginTop: 4, textAlign: 'center' }}>
                        {uploadCategory === 'STORY' ? t('travelGuide.pickCoverPhoto') : t('travelGuide.pickThumbnail')}
                      </Text>
                    </>
                  )}
                  {!!(uploadCategory === 'STORY' ? selectedCoverImage : selectedThumbnailUri) && (
                    <View style={styles.gallerySelectedCheck}>
                      <Plus size={10} color={C.white} />
                    </View>
                  )}
                </TouchableOpacity>

                {mediaUploading && (
                  <View style={[styles.galleryItemBtn, { justifyContent: 'center', alignItems: 'center' }]}>
                    <ActivityIndicator color={C.blueGlow} />
                  </View>
                )}
              </ScrollView>

              <TouchableOpacity
                style={[styles.publishBtn, mediaUploading && { opacity: 0.6 }]}
                activeOpacity={0.8}
                onPress={handlePublishMedia}
                disabled={mediaUploading}
                accessibilityRole="button"
                accessibilityLabel={t('travelGuide.publishBroadcast')}
              >
                <Camera size={16} color={C.white} />
                <Text style={styles.publishBtnText}>{mediaUploading ? t('travelGuide.uploading') : t('travelGuide.publishBroadcast')}</Text>
              </TouchableOpacity>
            </View>

            {/* Active Feed Uploads */}
            <Text style={styles.subTitle}>{t('travelGuide.liveStoriesFeed')}</Text>
            <View style={styles.uploadsGrid}>
              {(reels.length > 0
                ? reels.map((r) => ({
                    id: r.id,
                    type: 'REEL' as const,
                    title: r.caption || t('travelGuide.travelReelVlogFallback'),
                    // A reel with no thumbnail has none; the tile renders a
                    // placeholder rather than a stock photo of somewhere else.
                    image: r.thumbnailUrl,
                    location: undefined,
                    likes: r.likesCount,
                    date: formatDateShort(r.createdAt),
                    price: undefined,
                  }))
                : activeMedia
              ).map((media) => (
                <View key={media.id} style={styles.uploadCardItem}>
                  <CoverImage uri={media.image} name={media.title} style={styles.uploadCardImg} />
                  <View style={styles.uploadCardOverlay}>
                    <View style={styles.badgeCategory}>
                      <Text style={styles.badgeCategoryText}>
                        {media.type === 'REEL' ? t('travelGuide.mediaTypeReel') : t('travelGuide.mediaTypeStory')}
                      </Text>
                    </View>
                    {media.price && (
                      <View style={[styles.badgeCategory, { backgroundColor: C.amber }]}>
                        <Text style={styles.badgeCategoryText}>{media.price}</Text>
                      </View>
                    )}
                  </View>
                  <View style={styles.uploadCardInfoBox}>
                    <Text style={styles.uploadCardTitle} numberOfLines={1}>
                      {media.title}
                    </Text>
                    {media.location && (
                      <View style={styles.uploadCardLocRow}>
                        <MapPin size={9} color={C.textSec} />
                        <Text style={styles.uploadCardLocText} numberOfLines={1}>
                          {media.location}
                        </Text>
                      </View>
                    )}
                    <View style={styles.uploadCardLikesRow}>
                      <TrendingUp size={9} color={C.green} />
                      <Text style={styles.uploadCardLikes}>
                        {t('travelGuide.viewsCount', { count: media.likes, date: media.date })}
                      </Text>
                    </View>
                  </View>
                </View>
              ))}
            </View>
          </View>
        )}

        {/* ========================================================
            TAB 3: PLANNING, ESTIMATION, BUDGET & ACCOMMODATION
            ======================================================== */}
        {activeTab === 'planning' && (
          <View>
            {guideProfile && !guideProfile.archivedAt ? <GuideCoverageSettings key={`${guideProfile.id}:${guideProfile.expertisePlaces.join('|')}`} places={guideProfile.expertisePlaces} saved={loadGuideProfile} /> : null}
            <View style={styles.plannerSubTabs}>
              {[
                { key: 'itinerary', labelKey: 'travelGuide.subtabItinerary', Icon: Calendar },
                { key: 'estimator', labelKey: 'travelGuide.subtabTimeEstimator', Icon: Clock },
                { key: 'budget', labelKey: 'travelGuide.subtabBudgetPlan', Icon: Calculator },
                { key: 'lodging', labelKey: 'travelGuide.subtabAccommodations', Icon: Hotel },
              ].map((sTab) => {
                const isSubActive = plannerTab === sTab.key;
                return (
                  <TouchableOpacity
                    key={sTab.key}
                    style={[styles.plannerSubTabItem, isSubActive && styles.plannerSubTabItemActive]}
                    onPress={() => setPlannerTab(sTab.key as typeof plannerTab)}
                    activeOpacity={0.8}
                    accessibilityRole="tab"
                    accessibilityLabel={t(sTab.labelKey)}
                    accessibilityState={{ selected: isSubActive }}
                  >
                    <Text style={[styles.plannerSubTabLabel, { color: isSubActive ? C.blueGlow : C.textSec }]}>
                      {t(sTab.labelKey)}
                    </Text>
                    {isSubActive && <View style={styles.plannerSubTabIndicator} />}
                  </TouchableOpacity>
                );
              })}
            </View>

            {/* 3A: Packages CRUD */}
            {plannerTab === 'itinerary' && (
              <View style={styles.innerPlannerSection}>
                <View
                  style={{
                    flexDirection: 'row',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 15,
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.subTitle}>{t('travelGuide.myGuidedTourPackages')}</Text>
                    <Text style={styles.descSec}>{t('travelGuide.managePackagesDesc')}</Text>
                  </View>
                  <TouchableOpacity
                    style={[styles.addDayBtn, { width: 120, height: MIN_TOUCH_TARGET, marginTop: 0 }]}
                    onPress={() => {
                      setEditingPackage(null);
                      setPkgTitle('');
                      setPkgDesc('');
                      setPkgPrice('');
                      setPkgDuration('');
                      setPkgCities('');
                      setPkgModalVisible(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={t('travelGuide.addPackage')}
                  >
                    <Plus size={12} color={C.white} />
                    <Text style={styles.addDayBtnText}>{t('travelGuide.addPackage')}</Text>
                  </TouchableOpacity>
                </View>

                {packages.length === 0 ? (
                  <ScreenEmpty
                    title={t('travelGuide.noPackagesListedTitle')}
                    message={t('travelGuide.noPackagesListedMessage')}
                  />
                ) : (
                  <View style={{ gap: 12 }}>
                    {packages.map((pkg) => (
                      <View
                        key={pkg.id}
                        style={[
                          styles.leadCard,
                          {
                            padding: 16,
                            backgroundColor: C.card,
                            borderColor: C.border,
                            borderWidth: 1,
                            borderRadius: 16,
                          },
                        ]}
                      >
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                          <Text style={[styles.leadName, { fontSize: 15, fontWeight: '800' }]}>{pkg.title}</Text>
                          <Text style={[styles.leadBudget, { color: C.greenGlow }]}>₹{pkg.price}</Text>
                        </View>
                        <Text style={[styles.descSec, { marginTop: 4, color: C.textSec }]}>
                          {t('travelGuide.packageDaysCities', {
                            days: pkg.durationDays,
                            cities: pkg.citiesIncluded?.join(', ') || t('travelGuide.variousLocations'),
                          })}
                        </Text>
                        <Text style={[styles.leadDesc, { marginTop: 8, color: C.textSec }]}>
                          {pkg.description}
                        </Text>
                        <View style={{ flexDirection: 'row', gap: 10, marginTop: 12, justifyContent: 'flex-end' }}>
                          <TouchableOpacity
                            style={[
                              styles.applyLeadBtn,
                              { backgroundColor: '#EFF6FF', borderColor: '#BFDBFE', borderWidth: 1, paddingHorizontal: 14, paddingVertical: 6, borderRadius: 8 },
                            ]}
                            onPress={() => {
                              setEditingPackage(pkg);
                              setPkgTitle(pkg.title);
                              setPkgDesc(pkg.description);
                              setPkgPrice(String(pkg.price));
                              setPkgDuration(String(pkg.durationDays));
                              setPkgCities(pkg.citiesIncluded?.join(', ') || '');
                              setPkgModalVisible(true);
                            }}
                            accessibilityRole="button"
                            accessibilityLabel={t('travelGuide.edit')}
                          >
                            <Text style={[styles.applyLeadBtnText, { color: C.blue }]}>{t('travelGuide.edit')}</Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={[
                              styles.applyLeadBtn,
                              {
                                backgroundColor: '#FEF2F2',
                                borderColor: '#FECACA',
                                borderWidth: 1,
                                paddingHorizontal: 14,
                                paddingVertical: 6,
                                borderRadius: 8,
                              },
                            ]}
                            onPress={() => handleDeletePackage(pkg.id)}
                            accessibilityRole="button"
                            accessibilityLabel={t('travelGuide.delete')}
                          >
                            <Text style={[styles.applyLeadBtnText, { color: C.rose }]}>{t('travelGuide.delete')}</Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                    ))}
                  </View>
                )}

                {/* Create/Edit Package Modal */}
                <Sheet
                  visible={pkgModalVisible}
                  onClose={() => setPkgModalVisible(false)}
                  title={editingPackage ? t('travelGuide.editPackage') : t('travelGuide.createPackage')}
                >
                  <Input
                    label={t('travelGuide.packageTitleLabel')}
                    placeholder={t('travelGuide.packageTitlePlaceholder')}
                    value={pkgTitle}
                    onChangeText={setPkgTitle}
                  />
                  <Input
                    label={t('travelGuide.packagePriceLabel')}
                    placeholder={t('travelGuide.packagePricePlaceholder')}
                    keyboardType="numeric"
                    value={pkgPrice}
                    onChangeText={setPkgPrice}
                    containerStyle={styles.formFieldGap}
                  />
                  <Input
                    label={t('travelGuide.packageDurationLabel')}
                    placeholder={t('travelGuide.packageDurationPlaceholder')}
                    keyboardType="numeric"
                    value={pkgDuration}
                    onChangeText={setPkgDuration}
                    containerStyle={styles.formFieldGap}
                  />
                  <Input
                    label={t('travelGuide.citiesIncludedLabel')}
                    placeholder={t('travelGuide.citiesIncludedPlaceholder')}
                    value={pkgCities}
                    onChangeText={setPkgCities}
                    containerStyle={styles.formFieldGap}
                  />
                  <Input
                    label={t('travelGuide.descriptionLabel')}
                    placeholder={t('travelGuide.descriptionPlaceholder')}
                    multiline
                    numberOfLines={3}
                    value={pkgDesc}
                    onChangeText={setPkgDesc}
                    containerStyle={styles.formFieldGap}
                  />

                  <View style={{ flexDirection: 'row', gap: 10, marginTop: 20 }}>
                    <Button label={t('travelGuide.save')} style={{ flex: 1 }} onPress={handleSavePackage} />
                    <Button
                      label={t('travelGuide.cancel')}
                      variant="secondary"
                      style={{ flex: 1 }}
                      onPress={() => setPkgModalVisible(false)}
                    />
                  </View>
                </Sheet>
              </View>
            )}

            {/* 3B: Travel Time Estimator */}
            {plannerTab === 'estimator' && (
              <View style={styles.innerPlannerSection}>
                <Text style={styles.subTitle}>{t('travelGuide.transitTimeEstimator')}</Text>
                <Text style={styles.descSec}>{t('travelGuide.transitTimeEstimatorDesc')}</Text>

                <View style={styles.estimatorForm}>
                  <View style={styles.formInputRow}>
                    <Input
                      label={t('travelGuide.originCity')}
                      placeholder={t('travelGuide.originCityPlaceholder')}
                      value={estFrom}
                      onChangeText={setEstFrom}
                      containerStyle={{ flex: 1, marginRight: 8 }}
                    />
                    <Input
                      label={t('travelGuide.destinationCity')}
                      placeholder={t('travelGuide.destinationCityPlaceholder')}
                      value={estTo}
                      onChangeText={setEstTo}
                      containerStyle={{ flex: 1 }}
                    />
                  </View>

                  <Input
                    label={t('travelGuide.roadDistance')}
                    placeholder={t('travelGuide.roadDistancePlaceholder')}
                    keyboardType="numeric"
                    value={estDist}
                    onChangeText={setEstDist}
                    containerStyle={styles.formFieldGap}
                  />

                  <Text style={styles.formInputLabel}>{t('travelGuide.travelModeSelection')}</Text>
                  <View style={styles.modesGrid}>
                    {(
                      [
                        { mode: 'BIKE', Icon: Car },
                        { mode: 'CAR', Icon: Car },
                        { mode: 'TRAIN', Icon: Train },
                        { mode: 'PLANE', Icon: Plane },
                      ] as const
                    ).map((item) => {
                      const isModeActive = estMode === item.mode;
                      return (
                        <TouchableOpacity
                          key={item.mode}
                          style={[styles.modeTile, isModeActive && styles.modeTileActive]}
                          onPress={() => setEstMode(item.mode as typeof estMode)}
                          activeOpacity={0.8}
                          accessibilityRole="button"
                          accessibilityLabel={t(TRANSIT_MODE_LABEL_KEYS[item.mode])}
                          accessibilityState={{ selected: isModeActive }}
                        >
                          <item.Icon size={14} color={isModeActive ? C.white : C.textSec} />
                          <Text style={[styles.modeTileLabel, { color: isModeActive ? C.white : C.textSec }]}>
                            {t(TRANSIT_MODE_LABEL_KEYS[item.mode])}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  <TouchableOpacity
                    style={styles.estimateBtn}
                    onPress={calculateEstimation}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={t('travelGuide.calculateTransitTime')}
                  >
                    <Clock size={15} color={C.white} />
                    <Text style={styles.estimateBtnText}>{t('travelGuide.calculateTransitTime')}</Text>
                  </TouchableOpacity>

                  {estimationResult && (
                    <View style={styles.estimationResultCard}>
                      <Clock size={16} color={C.blueGlow} />
                      <Text style={styles.estimationResultText}>{estimationResult}</Text>
                    </View>
                  )}
                </View>
              </View>
            )}

            {/* 3C: Budget Calculator */}
            {plannerTab === 'budget' && (
              <View style={styles.innerPlannerSection}>
                <Text style={styles.subTitle}>{t('travelGuide.travelCostBudgetCalculator')}</Text>
                <Text style={styles.descSec}>{t('travelGuide.travelCostBudgetDesc')}</Text>

                <View style={styles.budgetForm}>
                  <Input
                    label={t('travelGuide.transportExpenses')}
                    keyboardType="numeric"
                    placeholder="0"
                    value={costTransport}
                    onChangeText={setCostTransport}
                  />
                  <Input
                    label={t('travelGuide.foodMealsCost')}
                    keyboardType="numeric"
                    placeholder="0"
                    value={costFood}
                    onChangeText={setCostFood}
                    containerStyle={styles.formFieldGap}
                  />
                  <Input
                    label={t('travelGuide.accommodationStays')}
                    keyboardType="numeric"
                    placeholder="0"
                    value={costLodge}
                    onChangeText={setCostLodge}
                    containerStyle={styles.formFieldGap}
                  />
                  <Input
                    label={t('travelGuide.guideServiceCharge')}
                    keyboardType="numeric"
                    placeholder="0"
                    value={costGuide}
                    onChangeText={setCostGuide}
                    containerStyle={styles.formFieldGap}
                  />
                  <Input
                    label={t('travelGuide.miscellaneousBuffer')}
                    keyboardType="numeric"
                    placeholder="0"
                    value={costMisc}
                    onChangeText={setCostMisc}
                    containerStyle={styles.formFieldGap}
                  />

                  <TouchableOpacity
                    style={styles.calculateBudgetBtn}
                    onPress={calculateBudgetBreakdown}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={t('travelGuide.runCostAnalysis')}
                  >
                    <Calculator size={15} color={C.white} />
                    <Text style={styles.calculateBudgetBtnText}>{t('travelGuide.runCostAnalysis')}</Text>
                  </TouchableOpacity>

                  {budgetBreakdown && (
                    <View style={styles.budgetResultCard}>
                      <Text style={styles.budgetResultTitle}>{t('travelGuide.totalTripBudget')}</Text>
                      <Text style={styles.budgetResultAmount}>{formatINR(budgetBreakdown.total)}</Text>

                      <Text style={styles.budgetResultSubtitle}>{t('travelGuide.expenseBreakdown')}</Text>
                      {Object.entries(budgetBreakdown.percentages).map(([name, pct]) => (
                        <View key={name} style={styles.breakdownRow}>
                          <View style={styles.breakdownLabelRow}>
                            <Text style={styles.breakdownName}>{t(BUDGET_CATEGORY_LABEL_KEYS[name] ?? name)}</Text>
                            <Text style={styles.breakdownPct}>{pct.toFixed(1)}%</Text>
                          </View>
                          <View style={styles.breakdownTrack}>
                            <View
                              style={[
                                styles.breakdownFill,
                                {
                                  width: `${pct}%`,
                                  backgroundColor:
                                    name === 'Transport'
                                      ? C.blue
                                      : name === 'Food'
                                        ? C.amber
                                        : name === 'Lodging'
                                          ? C.purple
                                          : name === 'Guide Fee'
                                            ? C.green
                                            : C.cyan,
                                },
                              ]}
                            />
                          </View>
                        </View>
                      ))}
                    </View>
                  )}
                </View>
              </View>
            )}

            {/* 3D: Lodging / Accommodations — this used to list 8 fully
                invented hotels/hostels/homestays/campsites ("Raddison
                Palace", "Zostel Heritage", ...) with fake ratings and a
                "Reserve" button that only ever showed a toast, no real
                booking partner behind any of it. Removed rather than kept
                faked (no accommodation-booking model exists in the schema
                to build this for real yet). */}
            {plannerTab === 'lodging' && (
              <View style={styles.innerPlannerSection}>
                <Text style={styles.subTitle}>{t('travelGuide.lodgingAccommodations')}</Text>
                <ScreenEmpty
                  title={t('travelGuide.lodgingUnavailableTitle')}
                  message={t('travelGuide.lodgingUnavailableMessage')}
                />
              </View>
            )}
          </View>
        )}

        {/* ========================================================
            TAB 4: WEATHER
            ======================================================== */}
        {activeTab === 'weather' && (
          <View>
            <View style={[styles.innerPlannerSection, { marginBottom: 20 }]}>
              <Text style={[styles.subTitle, { fontSize: 16 }]}>{t('travelGuide.liveGuidingBroadcastPanel')}</Text>
              <Text style={styles.descSec}>{t('travelGuide.liveGuidingBroadcastDesc')}</Text>

              <View
                style={[
                  styles.leadCard,
                  {
                    padding: 18,
                    marginTop: 10,
                    borderWidth: 1.5,
                    borderColor: isBroadcasting ? C.green : C.border,
                    borderRadius: 18,
                    backgroundColor: isBroadcasting ? '#ECFDF5' : '#FFFFFF',
                  },
                ]}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.walletLabel, { fontSize: 11.5, color: C.textSec }]}>{t('travelGuide.broadcastStatus')}</Text>
                    <Text
                      style={[
                        styles.leadName,
                        {
                          color: isBroadcasting ? '#047857' : C.text,
                          fontSize: 15,
                          fontWeight: '800',
                          marginTop: 4,
                        },
                      ]}
                    >
                      {isBroadcasting ? t('travelGuide.broadcastActive') : t('travelGuide.broadcastInactive')}
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={[
                      styles.cashoutBtn,
                      {
                        height: MIN_TOUCH_TARGET,
                        paddingHorizontal: 16,
                        backgroundColor: isBroadcasting ? C.rose : C.blue,
                        borderRadius: 10,
                        justifyContent: 'center',
                      },
                    ]}
                    onPress={() => { void toggleGuideBroadcast(); }}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={isBroadcasting ? t('travelGuide.stopLive') : t('travelGuide.goLive')}
                  >
                    <Text style={[styles.cashoutBtnText, { fontSize: 12, lineHeight: 14 }]}>
                      {isBroadcasting ? t('travelGuide.stopLive') : t('travelGuide.goLive')}
                    </Text>
                  </TouchableOpacity>
                </View>

                {liveStatus?.location && (
                  <View
                    style={{
                      marginTop: 14,
                      borderTopWidth: 1,
                      borderColor: C.border,
                      paddingTop: 12,
                      gap: 4,
                    }}
                  >
                    <Text style={[styles.descSec, { fontSize: 12, marginBottom: 2 }]}>{t('travelGuide.currentGpsCoordinates')}</Text>
                    <Text style={{ color: C.text, fontSize: 13, fontWeight: '700' }}>
                      {t('travelGuide.latLon', {
                        lat: liveStatus.location.latitude.toFixed(6),
                        lon: liveStatus.location.longitude.toFixed(6),
                      })}
                    </Text>
                    <Text style={[styles.descSec, { fontSize: 11.5, marginBottom: 0 }]}>
                      {t('travelGuide.updatedAt', { time: new Date(liveStatus.location.updatedAt).toLocaleTimeString() })}
                    </Text>
                  </View>
                )}

                {liveStatus?.activeGuiding && (
                  <View
                    style={{
                      marginTop: 12,
                      backgroundColor: '#EFF6FF',
                      padding: 10,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: '#BFDBFE',
                    }}
                  >
                    <Text style={{ color: C.blue, fontSize: 12, fontWeight: '700' }}>{t('travelGuide.guidingBookingOngoing')}</Text>
                    <Text style={[styles.descSec, { fontSize: 12, marginTop: 2, marginBottom: 2 }]}>
                      {t('travelGuide.bookingId', { id: liveStatus.activeGuiding.bookingId })}
                    </Text>
                    <Text style={[styles.descSec, { fontSize: 12, marginBottom: 0 }]}>{t('travelGuide.revenue', { amount: liveStatus.activeGuiding.amount })}</Text>
                  </View>
                )}
              </View>
            </View>

            <View style={styles.cardHeader}>
              <Text style={styles.subTitle}>{t('travelGuide.liveLocalParameters')}</Text>
              <Text style={styles.descSec}>{t('travelGuide.liveLocalParametersDesc')}</Text>
            </View>

            {/* Forecast (5-day), AQI, crowd level, and sunrise/sunset all
                used to render here — entirely invented, with no field on
                LiveWeather or any other real source ever backing any of
                them (see the WeatherData interface's comment above).
                Removed rather than kept faked. What's left is exactly what
                LiveWeather actually has: current temp/condition/wind for
                the guide's one real location. */}
            {currentW ? (
              <LinearGradient colors={['#0e1227', '#080a15']} style={styles.weatherLiveCard}>
                <View style={styles.weatherLiveCardGlow} />
                <View style={styles.weatherMainRow}>
                  <View>
                    <Text style={styles.weatherMainCity}>{currentW.city}</Text>
                    <Text style={styles.weatherMainDesc}>{currentW.condition}</Text>
                  </View>
                  <View style={styles.weatherMainTempBox}>
                    <Sun size={28} color={C.amber} />
                    <Text style={styles.weatherMainTemp}>{currentW.temp}</Text>
                  </View>
                </View>

                <View style={styles.weatherDetailsGrid}>
                  <View style={styles.weatherDetailBox}>
                    <Wind size={15} color={C.blueGlow} />
                    <View style={{ marginLeft: 6 }}>
                      <Text style={styles.weatherDetailLabel}>{t('travelGuide.windSpeed')}</Text>
                      <Text style={styles.weatherDetailValue}>{currentW.wind}</Text>
                    </View>
                  </View>
                </View>
              </LinearGradient>
            ) : (
              <ScreenEmpty
                title={t('travelGuide.weatherUnavailableTitle')}
                message={
                  weatherLocationUnavailable
                    ? t('travelGuide.weatherLocationUnavailableMessage')
                    : t('travelGuide.fetchingWeatherData')
                }
              />
            )}
          </View>
        )}

        {/* ========================================================
            TAB 5: SAFETY
            ======================================================== */}
        {activeTab === 'safety' && (
          <View>
            <View style={styles.cardHeader}>
              <Text style={styles.subTitle}>{t('travelGuide.safetyEmergencyHelpdesk')}</Text>
              <Text style={styles.descSec}>{t('travelGuide.safetyEmergencyHelpdeskDesc')}</Text>
            </View>

            {/* Safety Warning Alerts List */}
            <Text style={styles.sectionLabelInline}>{t('travelGuide.realTimeSafetyAlerts')}</Text>
            {safetyAlerts.map((alert) => {
              const matched = sosAlerts.find((s) => s.id === alert.id);
              const isTappable = !!(matched && Number.isFinite(matched.latitude) && Number.isFinite(matched.longitude));

              const itemContent = (
                <View style={styles.safetyAlertItem}>
                  <View style={styles.safetyAlertHeader}>
                    <View
                      style={[
                        styles.safetyAlertBadge,
                        {
                          backgroundColor:
                            alert.type === 'DANGER'
                              ? 'rgba(239,68,68,0.2)'
                              : alert.type === 'WARNING'
                                ? 'rgba(245,158,11,0.2)'
                                : 'rgba(59,130,246,0.2)',
                        },
                      ]}
                    >
                      <AlertTriangle
                        size={11}
                        color={alert.type === 'DANGER' ? C.rose : alert.type === 'WARNING' ? C.amber : C.blue}
                      />
                      <Text
                        style={[
                          styles.safetyAlertBadgeText,
                          { color: alert.type === 'DANGER' ? C.rose : alert.type === 'WARNING' ? C.amber : C.blue },
                        ]}
                      >
                        {t(ALERT_TYPE_LABEL_KEYS[alert.type] ?? 'travelGuide.alertTypeInfo')}
                      </Text>
                    </View>
                    <Text style={styles.safetyAlertLocation}>{alert.location}</Text>
                  </View>
                  <Text style={styles.safetyAlertMessage}>{alert.message}</Text>
                </View>
              );

              if (isTappable && matched) {
                return (
                  <TouchableOpacity
                    key={alert.id}
                    activeOpacity={0.8}
                    onPress={() => {
                      router.push({
                        pathname: '/map',
                        params: {
                          focusLat: String(matched.latitude),
                          focusLng: String(matched.longitude),
                          focusLabel: `🚨 SOS • ${matched.userName || 'Victim'}: ${matched.message || 'Needs help'}`,
                          isSos: 'true',
                          sosId: matched.id,
                          t: String(Date.now()),
                        },
                      });
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={alert.message}
                  >
                    {itemContent}
                  </TouchableOpacity>
                );
              }

              return <View key={alert.id}>{itemContent}</View>;
            })}

            {/* Emergency Contacts Dial Desk */}
            <Text style={styles.sectionLabelInline}>{t('travelGuide.speedDialEmergencyDesk')}</Text>
            {emergencyContacts.map((contact, idx) => (
              <View key={idx} style={styles.contactItemCard}>
                <View style={styles.contactItemHeader}>
                  <View style={[styles.contactIconCircle, { backgroundColor: contact.color + '18' }]}>
                    <contact.Icon size={15} color={contact.color} />
                  </View>
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Text style={styles.contactTitle}>{t(contact.titleKey)}</Text>
                    <Text style={styles.contactDesc}>{t(contact.descKey)}</Text>
                  </View>
                </View>
                <TouchableOpacity
                  style={[styles.callActionBtn, { borderColor: contact.color }]}
                  onPress={() => handleEmergencyCall(t(contact.titleKey), contact.phone)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={t(contact.titleKey)}
                >
                  <Text style={[styles.callActionBtnText, { color: contact.color }]}>{contact.phone}</Text>
                  <PhoneCall size={11} color={contact.color} />
                </TouchableOpacity>
              </View>
            ))}

            {/* The "Nearby Emergency Facilities" block was removed, not
                rebuilt (docs/REMEDIATION.md §8.9 / §0.2 rule 4). It listed
                two hardcoded places — "Apex Trauma Care, 1.4 km, Sector 5
                Main Marg" and "District Police HQ, 2.8 km, Kutchery Circle
                Rd" — with invented distances, shown identically to every
                user no matter where they were, on a safety screen whose
                whole purpose is telling someone in trouble where to go.
                Their "Navigate" buttons launched nothing; they popped an
                Alert reading "Launching Google Maps route to...". Real
                nearby-facility search needs a places/routing provider this
                project has no credentials for (the same constraint recorded
                at §8.13 and §8.8). The real, dialable helplines above are
                what this screen can honestly offer. */}
          </View>
        )}

        {/* Bottom Spacer */}
        <View style={{ height: 100 }} />
      </ScrollView>
      )}
    </SafeAreaView>
  );
}

// ────────────────────────────────────────────────────────
// STYLES
// ────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: C.bg,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 60,
  },
  applyScrollContent: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 90,
  },

  // ── Apply-to-become-a-guide (no profile yet) ─────────
  applyCard: {
    backgroundColor: C.card,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.border,
    padding: 16,
    marginTop: 2,
    gap: 10,
  },
  applyIconWrap: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: C.blueGlow,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    marginBottom: 2,
  },
  applyTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: C.text,
    textAlign: 'center',
  },
  applyBody: {
    fontSize: 12.5,
    color: C.textSec,
    textAlign: 'center',
    marginBottom: 2,
    lineHeight: 17,
  },
  applyOptionalNote: {
    fontSize: 12,
    color: C.textMuted,
    marginTop: -5,
  },
  reviewGateBadge: {
    color: '#854d0e',
    backgroundColor: '#fef3c7',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.3,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    overflow: 'hidden',
  },
  reviewRejectedBadge: {
    color: '#991b1b',
    backgroundColor: '#fee2e2',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.3,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    overflow: 'hidden',
  },

  // ── Header Executive Box ─────────────────────────────
  headerGradient: {
    backgroundColor: '#FFFFFF',
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: C.border,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
  },
  backBtn: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    borderRadius: 12,
    backgroundColor: '#F8FAFC',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
    borderWidth: 1,
    borderColor: C.border,
  },
  headerTitleWrap: {
    flex: 1,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '900',
    color: C.text,
    letterSpacing: -0.3,
  },
  headerSub: {
    fontSize: 12,
    color: C.textSec,
    marginTop: 1,
  },
  badgeOfficialGradient: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
    gap: 4,
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  badgeOfficialText: {
    fontSize: 11.5,
    fontWeight: '800',
    color: '#047857',
    letterSpacing: 0.2,
  },
  badgePendingGradient: {
    backgroundColor: '#FEF3C7',
    borderColor: '#FDE68A',
  },
  badgePendingText: {
    color: '#B45309',
  },

  // ── Tab Bar ─────────────────────────────────────────
  tabBarContainer: {
    paddingHorizontal: 12,
    marginTop: 2,
  },
  tabBarScroll: {
    flexDirection: 'row',
    gap: 8,
  },
  tabItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 14,
    minHeight: MIN_TOUCH_TARGET,
    borderRadius: 20,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: C.border,
    gap: 6,
  },
  tabItemActive: {
    backgroundColor: C.blue,
    borderColor: '#1D4ED8',
    shadowColor: C.blue,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.25,
    shadowRadius: 6,
    elevation: 3,
  },
  tabLabel: {
    fontSize: 12,
    fontWeight: '700',
  },

  // ── Section Titles ──────────────────────────────────
  subTitle: {
    fontSize: 16,
    fontWeight: '900',
    color: C.text,
    marginTop: 20,
    marginBottom: 4,
    letterSpacing: -0.2,
  },
  descSec: {
    fontSize: 12,
    color: C.textSec,
    marginBottom: 14,
  },
  sectionLabelInline: {
    fontSize: 12,
    fontWeight: '800',
    color: C.text,
    marginTop: 18,
    marginBottom: 10,
    letterSpacing: 0.2,
  },

  // ── Premium Wallet Card (Executive Sapphire Card) ──
  walletCard: {
    borderRadius: 24,
    padding: 18,
    marginTop: 4,
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.12)',
    position: 'relative',
    overflow: 'hidden',
    shadowColor: '#0F2952',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 6,
  },
  walletCardAccent: {
    position: 'absolute',
    top: -40,
    right: -40,
    width: 140,
    height: 140,
    borderRadius: 70,
    backgroundColor: 'rgba(59,130,246,0.2)',
  },
  walletHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  walletLabel: {
    fontSize: 11.5,
    fontWeight: '800',
    color: '#93C5FD',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  amountRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    marginTop: 4,
  },
  rupeeSign: {
    fontSize: 20,
    fontWeight: '700',
    color: '#60A5FA',
    marginRight: 2,
  },
  walletBalance: {
    fontSize: 28,
    fontWeight: '900',
    color: '#FFFFFF',
    letterSpacing: -0.5,
  },
  cashoutBtn: {
    borderRadius: 12,
    overflow: 'hidden',
  },
  cashoutBtnGradient: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cashoutBtnText: {
    fontSize: 12.5,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  walletDivider: {
    height: 1,
    backgroundColor: 'rgba(255,255,255,0.12)',
    marginVertical: 16,
  },
  statsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  statBox: {
    flex: 1,
    alignItems: 'center',
  },
  statBoxVerticalDivider: {
    width: 1,
    height: 24,
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
  statLabel: {
    fontSize: 11.5,
    color: '#94A3B8',
    marginBottom: 4,
    fontWeight: '600',
  },
  statValue: {
    fontSize: 15,
    fontWeight: '900',
  },

  // ── Weekly Chart ────────────────────────────────────
  chartContainer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    height: 140,
    marginTop: 6,
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    paddingHorizontal: 12,
    paddingBottom: 10,
    paddingTop: 18,
    borderWidth: 1,
    borderColor: C.border,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 1,
  },
  chartCol: {
    flex: 1,
    alignItems: 'center',
  },
  chartBarValue: {
    fontSize: 11.5,
    color: C.textSec,
    fontWeight: '700',
    marginBottom: 4,
  },
  chartBar: {
    width: 11,
    borderRadius: 6,
  },
  chartDayText: {
    fontSize: 11.5,
    color: C.textMuted,
    marginTop: 6,
    fontWeight: '700',
  },

  // ── Lead Feed Header ────────────────────────────────
  leadHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 24,
    marginBottom: 2,
  },
  badgeLive: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#FECACA',
    gap: 4,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: C.rose,
  },
  liveLabel: {
    fontSize: 11.5,
    fontWeight: '900',
    color: C.rose,
  },

  // ── Glowing Leads Cards ──────────────────────────────
  leadCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: C.border,
    marginBottom: 14,
    position: 'relative',
    overflow: 'hidden',
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.04,
    shadowRadius: 8,
    elevation: 2,
  },
  leadCardSelected: {
    borderColor: '#3B82F6',
    backgroundColor: '#F8FAFC',
  },
  activeBorderGlow: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 3,
    backgroundColor: C.blue,
  },
  avatarBorder: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: 1.5,
    borderColor: '#BFDBFE',
    padding: 1.5,
    marginRight: 10,
  },
  leadAvatar: {
    width: '100%',
    height: '100%',
    borderRadius: 20,
  },
  bookingsBlock: { gap: 10, marginBottom: 18 },
  bookingCard: {
    backgroundColor: C.card,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: C.border,
    padding: 12,
    gap: 10,
  },
  bookingHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  bookingName: { fontSize: 13.5, fontWeight: '700', color: C.text },
  bookingMeta: { fontSize: 11.5, color: C.textMuted },
  bookingAmount: { fontSize: 14, fontWeight: '800', color: C.amberText },
  bookingActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  leadMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 8,
  },
  leadMetaItem: {
    fontSize: 11,
    color: C.textSec,
  },
  sendQuoteBtnDisabled: {
    opacity: 0.6,
  },
  leadAvatarPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#EFF6FF',
  },
  leadHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  leadInfo: {
    flex: 1,
  },
  leadName: {
    fontSize: 14,
    fontWeight: '800',
    color: C.text,
  },
  leadDestinationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
    gap: 3,
  },
  leadDestination: {
    fontSize: 12,
    color: C.textSec,
    fontWeight: '600',
    maxWidth: '92%',
  },
  leadRight: {
    alignItems: 'flex-end',
  },
  leadBudget: {
    fontSize: 15,
    fontWeight: '900',
    color: '#059669',
  },
  leadDays: {
    fontSize: 11.5,
    color: C.textMuted,
    marginTop: 2,
    fontWeight: '700',
  },
  leadDesc: {
    fontSize: 12.5,
    color: C.textSec,
    marginTop: 12,
    lineHeight: 18,
    fontWeight: '500',
  },
  leadActionRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 14,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
    paddingTop: 12,
  },
  dateLabel: {
    fontSize: 11.5,
    color: C.textMuted,
    fontWeight: '700',
  },
  applyLeadBtn: {
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    paddingHorizontal: 14,
    paddingVertical: 7,
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 10,
  },
  applyLeadBtnText: {
    fontSize: 12,
    fontWeight: '800',
    color: C.blue,
  },
  quoteSentTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#ECFDF5',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#A7F3D0',
  },
  quoteSentTagText: {
    fontSize: 12,
    fontWeight: '800',
    color: '#047857',
  },

  // ── Leads Bid Section ──
  quoteInputsBox: {
    marginTop: 14,
    borderTopWidth: 1,
    borderTopColor: C.border,
    paddingTop: 14,
  },
  quoteInputsHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  quoteInputLabel: {
    fontSize: 12,
    fontWeight: '800',
    color: C.text,
  },
  quoteDurationBadge: {
    fontSize: 11.5,
    fontWeight: '800',
    color: C.blue,
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  quoteSchedulePreview: {
    fontSize: 12,
    color: '#334155',
    backgroundColor: '#F8FAFC',
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: C.border,
    marginBottom: 12,
    lineHeight: 17,
  },
  bidRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  currencyPrefix: {
    width: 36,
    height: 40,
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },
  currencyPrefixText: {
    color: '#059669',
    fontWeight: '800',
    fontSize: 14,
  },
  bidInput: {
    flex: 1,
    height: 40,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    color: C.text,
    fontSize: 13,
    fontWeight: '600',
  },
  sendQuoteBtn: {
    backgroundColor: C.green,
    paddingHorizontal: 16,
    height: MIN_TOUCH_TARGET,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: C.green,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 5,
    elevation: 2,
  },
  sendQuoteBtnText: {
    fontSize: 12,
    fontWeight: '800',
    color: '#FFFFFF',
  },

  // ========================================================
  // TAB 2: REELS UPLOADER
  // ========================================================
  cardHeader: {
    marginTop: 4,
  },
  uploadOptionsBox: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: C.border,
    marginBottom: 24,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 1,
  },
  selectorRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 12,
  },
  selectorBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: MIN_TOUCH_TARGET,
    borderRadius: 12,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: C.border,
    gap: 6,
  },
  selectorBtnActive: {
    backgroundColor: C.blue,
    borderColor: '#1D4ED8',
    shadowColor: C.blue,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 5,
  },
  selectorBtnAlt: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: MIN_TOUCH_TARGET,
    borderRadius: 12,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: C.border,
    gap: 6,
  },
  selectorBtnAltActive: {
    backgroundColor: C.purple,
    borderColor: '#7E22CE',
    shadowColor: C.purple,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 5,
  },
  selectorLabelText: {
    fontSize: 12,
    fontWeight: '800',
  },
  formInputLabel: {
    fontSize: 12,
    fontWeight: '800',
    color: C.text,
    marginTop: 14,
    marginBottom: 6,
  },
  formFieldGap: {
    marginTop: 14,
  },
  formInput: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 12,
    height: 42,
    paddingHorizontal: 12,
    color: C.text,
    fontSize: 13,
    fontWeight: '500',
  },
  galleryPreviewScroll: {
    flexDirection: 'row',
    marginBottom: 16,
  },
  galleryItemBtn: {
    width: 58,
    height: 58,
    borderRadius: 12,
    marginRight: 8,
    position: 'relative',
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: 'transparent',
  },
  galleryItemBtnSelected: {
    borderColor: C.blue,
  },
  galleryItemImage: {
    width: '100%',
    height: '100%',
  },
  gallerySelectedCheck: {
    position: 'absolute',
    top: 3,
    right: 3,
    backgroundColor: C.blue,
    width: 16,
    height: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  publishBtn: {
    flexDirection: 'row',
    backgroundColor: C.blue,
    height: 44,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 14,
    shadowColor: C.blue,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.25,
    shadowRadius: 6,
    elevation: 3,
  },
  publishBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
  uploadsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 10,
  },
  uploadCardItem: {
    width: (SCREEN_WIDTH - 42) / 2,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: C.border,
    position: 'relative',
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 1,
  },
  uploadCardImg: {
    width: '100%',
    height: 115,
  },
  uploadCardOverlay: {
    position: 'absolute',
    top: 8,
    left: 8,
    flexDirection: 'row',
    gap: 4,
  },
  badgeCategory: {
    backgroundColor: 'rgba(15,23,42,0.75)',
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
  },
  badgeCategoryText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  uploadCardInfoBox: {
    padding: 10,
  },
  uploadCardTitle: {
    fontSize: 12.5,
    fontWeight: '800',
    color: C.text,
  },
  uploadCardLocRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginTop: 4,
  },
  uploadCardLocText: {
    fontSize: 11.5,
    color: C.textSec,
    fontWeight: '600',
  },
  uploadCardLikesRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 6,
  },
  uploadCardLikes: {
    fontSize: 12,
    color: '#059669',
    fontWeight: '700',
  },

  // ========================================================
  // TAB 3: PLANNER SUB NAV
  // ========================================================
  plannerSubTabs: {
    flexDirection: 'row',
    backgroundColor: '#F1F5F9',
    borderRadius: 14,
    padding: 4,
    marginTop: 8,
    borderWidth: 1,
    borderColor: C.border,
  },
  plannerSubTabItem: {
    flex: 1,
    paddingVertical: 9,
    minHeight: MIN_TOUCH_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
    position: 'relative',
  },
  plannerSubTabItemActive: {
    backgroundColor: '#FFFFFF',
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.06,
    shadowRadius: 3,
    elevation: 1,
  },
  plannerSubTabLabel: {
    fontSize: 12,
    fontWeight: '800',
  },
  plannerSubTabIndicator: {
    position: 'absolute',
    bottom: 0,
    width: 14,
    height: 2,
    backgroundColor: C.blue,
    borderRadius: 1,
  },
  innerPlannerSection: {
    marginTop: 8,
  },

  // Timeline UI Itinerary
  timelineContainer: {
    paddingLeft: 16,
    position: 'relative',
    marginTop: 10,
  },
  timelineItem: {
    flexDirection: 'row',
    marginBottom: 16,
    position: 'relative',
    paddingLeft: 22,
  },
  timelineLine: {
    position: 'absolute',
    left: -2,
    top: 24,
    bottom: -24,
    width: 2,
    backgroundColor: '#CBD5E1',
  },
  timelineNode: {
    position: 'absolute',
    left: -12,
    top: 4,
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: C.blue,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 3,
    elevation: 2,
  },
  timelineNodeText: {
    fontSize: 11,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  dayCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.border,
    padding: 14,
    flex: 1,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
    elevation: 1,
  },
  dayTitle: {
    fontSize: 13,
    fontWeight: '800',
    color: C.text,
    marginBottom: 4,
  },
  dayActivitiesText: {
    fontSize: 12,
    color: C.textSec,
    lineHeight: 18,
    fontWeight: '500',
  },
  addDayBox: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: C.border,
    marginTop: 14,
    marginBottom: 24,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
  },
  addDayBoxTitle: {
    fontSize: 13,
    fontWeight: '900',
    color: C.text,
    marginBottom: 4,
  },
  addDayBtn: {
    flexDirection: 'row',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    height: 38,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 14,
  },
  addDayBtnText: {
    color: C.blue,
    fontSize: 12,
    fontWeight: '800',
  },

  // Time Estimator
  estimatorForm: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: C.border,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
  },
  formInputRow: {
    flexDirection: 'row',
    marginBottom: 6,
  },
  modesGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 16,
  },
  modeTile: {
    flex: 1,
    minWidth: 80,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: MIN_TOUCH_TARGET,
    borderRadius: 10,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: C.border,
    gap: 4,
  },
  modeTileActive: {
    backgroundColor: C.blue,
    borderColor: '#1D4ED8',
    shadowColor: C.blue,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
  },
  modeTileLabel: {
    fontSize: 12,
    fontWeight: '800',
  },
  estimateBtn: {
    flexDirection: 'row',
    backgroundColor: C.blue,
    height: MIN_TOUCH_TARGET,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    shadowColor: C.blue,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 5,
  },
  estimateBtnText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '800',
  },
  estimationResultCard: {
    flexDirection: 'row',
    backgroundColor: '#EFF6FF',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    marginTop: 14,
    gap: 8,
  },
  estimationResultText: {
    flex: 1,
    color: '#1E40AF',
    fontSize: 12,
    lineHeight: 18,
    fontWeight: '500',
  },

  // Budget Calculator
  budgetForm: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: C.border,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
  },
  calculateBudgetBtn: {
    flexDirection: 'row',
    backgroundColor: C.blue,
    height: MIN_TOUCH_TARGET,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 10,
  },
  calculateBudgetBtnText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '800',
  },
  budgetResultCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: C.border,
    marginTop: 14,
  },
  budgetResultTitle: {
    fontSize: 11.5,
    fontWeight: '800',
    color: C.textMuted,
    letterSpacing: 0.6,
  },
  budgetResultAmount: {
    fontSize: 22,
    fontWeight: '900',
    color: '#059669',
    marginTop: 2,
  },
  budgetResultSubtitle: {
    fontSize: 12,
    fontWeight: '800',
    color: C.text,
    marginTop: 14,
    marginBottom: 8,
  },
  breakdownRow: {
    marginBottom: 8,
  },
  breakdownLabelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  breakdownName: {
    fontSize: 12,
    color: C.textSec,
    fontWeight: '600',
  },
  breakdownPct: {
    fontSize: 12,
    color: C.text,
    fontWeight: '800',
  },
  breakdownTrack: {
    height: 4,
    backgroundColor: '#E2E8F0',
    borderRadius: 2,
    overflow: 'hidden',
  },
  breakdownFill: {
    height: '100%',
    borderRadius: 2,
  },

  // Stays & Accommodations
  accomSelectorRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 14,
  },
  accomSelectBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    height: MIN_TOUCH_TARGET,
    borderRadius: 8,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: C.border,
  },
  accomSelectBtnActive: {
    backgroundColor: '#EFF6FF',
    borderColor: C.blue,
  },
  accomSelectLabel: {
    fontSize: 12,
    fontWeight: '800',
  },
  stayCard: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.border,
    padding: 12,
    marginBottom: 10,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
    elevation: 1,
  },
  stayImage: {
    width: 68,
    height: 68,
    borderRadius: 12,
    marginRight: 12,
  },
  stayInfo: {
    flex: 1,
    justifyContent: 'space-between',
  },
  stayHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  stayName: {
    fontSize: 13,
    fontWeight: '800',
    color: C.text,
  },
  stayRating: {
    fontSize: 12,
    color: '#D97706',
    fontWeight: '800',
  },
  stayLocRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginTop: 2,
  },
  stayLocText: {
    fontSize: 11.5,
    color: C.textSec,
    fontWeight: '500',
  },
  stayPriceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 6,
  },
  stayPrice: {
    fontSize: 13,
    fontWeight: '900',
    color: '#059669',
  },
  bookingLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 10,
    paddingVertical: 5,
    minHeight: MIN_TOUCH_TARGET,
    borderRadius: 8,
  },
  bookingLinkText: {
    fontSize: 12,
    fontWeight: '800',
    color: C.blue,
  },

  // ========================================================
  // TAB 4: WEATHER
  // ========================================================
  weatherCitiesScroll: {
    flexDirection: 'row',
    marginBottom: 14,
  },
  weatherCityBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: C.border,
    marginRight: 8,
  },
  weatherCityBtnActive: {
    backgroundColor: C.blue,
    borderColor: C.blue,
  },
  weatherCityText: {
    fontSize: 12,
    fontWeight: '800',
  },
  weatherLiveCard: {
    borderRadius: 22,
    padding: 18,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
    marginBottom: 20,
    position: 'relative',
    overflow: 'hidden',
    shadowColor: '#0F2952',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 5,
  },
  weatherLiveCardGlow: {
    position: 'absolute',
    top: -30,
    left: -30,
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: 'rgba(59,130,246,0.2)',
  },
  weatherMainRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  weatherMainCity: {
    fontSize: 22,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  weatherMainDesc: {
    fontSize: 12.5,
    color: '#93C5FD',
    marginTop: 2,
    fontWeight: '600',
  },
  weatherMainTempBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  weatherMainTemp: {
    fontSize: 32,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  weatherDetailsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginBottom: 16,
  },
  weatherDetailBox: {
    width: (SCREEN_WIDTH - 68) / 2,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
    borderRadius: 12,
    padding: 10,
  },
  weatherDetailLabel: {
    fontSize: 11,
    color: '#93C5FD',
    fontWeight: '700',
  },
  weatherDetailValue: {
    fontSize: 12,
    fontWeight: '800',
    color: '#FFFFFF',
    marginTop: 1,
  },
  aqiCard: {
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
  },
  aqiHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  aqiTitle: {
    fontSize: 11.5,
    fontWeight: '800',
    color: '#93C5FD',
    letterSpacing: 0.5,
  },
  aqiBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: 6,
  },
  aqiBadgeText: {
    fontSize: 11,
    fontWeight: '900',
    color: '#04060f',
  },
  aqiMeterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  aqiValue: {
    fontSize: 26,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  aqiDescText: {
    flex: 1,
    fontSize: 12,
    color: '#E2E8F0',
    lineHeight: 16,
    fontWeight: '500',
  },
  forecastGrid: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1,
    borderColor: C.border,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 1,
  },
  forecastRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  forecastDay: {
    width: 80,
    fontSize: 12.5,
    fontWeight: '700',
    color: C.text,
  },
  forecastMid: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    justifyContent: 'center',
  },
  forecastCondText: {
    fontSize: 12,
    color: C.textSec,
    fontWeight: '600',
  },
  forecastTemp: {
    fontSize: 12.5,
    fontWeight: '800',
    color: C.text,
    width: 45,
    textAlign: 'right',
  },

  // ========================================================
  // TAB 5: SAFETY
  // ========================================================
  safetyAlertItem: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: C.border,
    marginBottom: 10,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
  },
  safetyAlertHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 6,
  },
  safetyAlertBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
  },
  safetyAlertBadgeText: {
    fontSize: 11.5,
    fontWeight: '900',
  },
  safetyAlertLocation: {
    fontSize: 12.5,
    fontWeight: '800',
    color: C.text,
  },
  safetyAlertMessage: {
    fontSize: 12,
    color: C.textSec,
    lineHeight: 17,
    fontWeight: '500',
  },
  contactItemCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1,
    borderColor: C.border,
    marginBottom: 10,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
  },
  contactItemHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  contactIconCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  contactTitle: {
    fontSize: 13,
    fontWeight: '800',
    color: C.text,
  },
  contactDesc: {
    fontSize: 11.5,
    color: C.textSec,
    marginTop: 1,
    fontWeight: '500',
  },
  callActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 10,
    height: MIN_TOUCH_TARGET,
    marginTop: 12,
  },
  callActionBtnText: {
    fontSize: 12,
    fontWeight: '800',
  },
  facilitiesRow: {
    flexDirection: 'row',
    gap: 10,
  },
  facilityBox: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 12,
    borderWidth: 1,
    borderColor: C.border,
    justifyContent: 'space-between',
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
  },
  facilityHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 8,
  },
  facilityTitle: {
    fontSize: 11.5,
    fontWeight: '800',
    color: C.textSec,
  },
  facilityName: {
    fontSize: 13,
    fontWeight: '800',
    color: C.text,
  },
  facilityDist: {
    fontSize: 12,
    color: '#059669',
    fontWeight: '700',
    marginTop: 2,
  },
  facilityLoc: {
    fontSize: 11.5,
    color: C.textMuted,
    marginTop: 2,
    fontWeight: '600',
  },
  facilityNavBtn: {
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 10,
  },
  facilityNavBtnText: {
    color: C.blue,
    fontSize: 11.5,
    fontWeight: '800',
  },

  // Cashout Modal Styles
  modalBg: {
    flex: 1,
    backgroundColor: 'rgba(15,23,42,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalContent: {
    width: SCREEN_WIDTH - 40,
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    padding: 20,
    borderWidth: 1,
    borderColor: C.border,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.15,
    shadowRadius: 20,
    elevation: 8,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '900',
    color: C.text,
  },
  modalDesc: {
    fontSize: 12,
    color: C.textSec,
    marginTop: 6,
    lineHeight: 18,
    fontWeight: '500',
  },
  modalBalanceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFC',
    padding: 12,
    borderRadius: 12,
    marginTop: 14,
    borderWidth: 1,
    borderColor: C.border,
  },
  modalBalanceLabel: {
    fontSize: 12,
    color: C.textSec,
    fontWeight: '700',
  },
  modalBalanceVal: {
    fontSize: 13,
    fontWeight: '900',
    color: '#059669',
  },
  modalInputLabel: {
    fontSize: 12,
    fontWeight: '800',
    color: C.text,
    marginTop: 14,
    marginBottom: 6,
  },
  modalInput: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    height: 42,
    paddingHorizontal: 12,
    color: C.text,
    fontSize: 14,
    fontWeight: '600',
  },
  modalActionRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 22,
  },
  modalBtn: {
    flex: 1,
    height: 40,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalBtnCancel: {
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: C.border,
  },
  modalBtnCancelText: {
    color: C.textSec,
    fontSize: 13,
    fontWeight: '800',
  },
  modalBtnConfirm: {
    backgroundColor: C.green,
  },
  modalBtnConfirmText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
});
