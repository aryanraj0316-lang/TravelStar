// WEBSITE COPY of src/app/(tabs)/profile.tsx. Expo Router uses this file for
// the web build; Android keeps using profile.tsx (this one is bundled there as
// an unused route file). Below 768px it renders exactly what profile.tsx
// renders. From 768px up a few header styles are overridden (see `ws` and
// webProfile) so the header reads left-to-right, like a desktop profile page.
// Same state, same handlers. Any feature change made to profile.tsx must be
// copied here too.
import { FloatingStarField } from '@/components/FloatingStarField';
import { RouteErrorFallback } from '@/components/route-error-fallback';
import { Button, Input, ScreenEmpty, ScreenError, ScreenLoading, Sheet } from '@/components/ui';
import { recordConsent } from '@/lib/consent';
import { errorToastMessage, showAlert, toast, useConfirm } from '@/lib/feedback';
import { LANGUAGES, setAppLanguage } from '@/lib/i18n';
import { logger } from '@/lib/logger';
import { formatINR } from '@/lib/money';
import { registerForPushNotifications, unregisterPushNotifications } from '@/lib/push';
import { queryKeys } from '@/lib/query-keys';
import { uploadFileToUrl } from '@/lib/upload';
import { apiService, type NotificationPreferences, type SavedDestination } from '@/services/api';
import { eventBus } from '@/services/event-bus';
import { useApp } from '@/store/AppContext';
import { C, MIN_TOUCH_TARGET } from '@/theme/tokens';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LinearGradient } from 'expo-linear-gradient';
import { useLocalSearchParams, useNavigation, useRouter, type ErrorBoundaryProps } from 'expo-router';
import Bell from 'lucide-react-native/icons/bell';
import Bookmark from 'lucide-react-native/icons/bookmark';
import Briefcase from 'lucide-react-native/icons/briefcase';
import Camera from 'lucide-react-native/icons/camera';
import Check from 'lucide-react-native/icons/check';
import ChevronRight from 'lucide-react-native/icons/chevron-right';
import CheckCircle from 'lucide-react-native/icons/circle-check-big';
import HelpCircle from 'lucide-react-native/icons/circle-question-mark';
import Compass from 'lucide-react-native/icons/compass';
import CreditCard from 'lucide-react-native/icons/credit-card';
import ReceiptIcon from 'lucide-react-native/icons/receipt';
import Landmark from 'lucide-react-native/icons/landmark';
import Download from 'lucide-react-native/icons/download';
import Globe from 'lucide-react-native/icons/globe';
import ImageIcon from 'lucide-react-native/icons/image';
import LifeBuoy from 'lucide-react-native/icons/life-buoy';
import LogOut from 'lucide-react-native/icons/log-out';
import Mail from 'lucide-react-native/icons/mail';
import MapPin from 'lucide-react-native/icons/map-pin';
import Pencil from 'lucide-react-native/icons/pencil';
import ShieldAlert from 'lucide-react-native/icons/shield-alert';
import Sparkles from 'lucide-react-native/icons/sparkles';
import Trash2 from 'lucide-react-native/icons/trash-2';
import User from 'lucide-react-native/icons/user';
import X from 'lucide-react-native/icons/x';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle } from 'react-native-svg';
import { useWebLayout, webDisplayFont } from '@/web/layout';

// Safe dynamic import to prevent native app crash if module is unlinked in old
// APK. Deliberately require(), not import(): this needs to synchronously
// catch a missing/unlinked native module at load time, which an async
// dynamic import() can't replicate without restructuring this whole screen
// around a promise.
let ImagePicker: typeof import('expo-image-picker') | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ImagePicker = require('expo-image-picker');
} catch {
  ImagePicker = null;
}

// Helper to enforce exactly 10 digits for mobile and emergency numbers
const sanitizePhone10 = (val: string | null | undefined): string => {
  if (!val) return '';
  let digits = val.replace(/\D/g, '');
  if (digits.startsWith('91') && digits.length > 10) {
    digits = digits.slice(2);
  }
  if (digits.startsWith('0') && digits.length > 10) {
    digits = digits.slice(1);
  }
  return digits.slice(0, 10);
};

// Instagram-style "story ring" progress indicator, reused around the hero
// avatar to show real profile-completion progress instead of a generic
// notice. Undrawn (0-length) below 1% so a totally-empty profile shows the
// track only, not a stray dot.
function ProfileCompletionRing({
  size,
  strokeWidth,
  progress,
  children,
}: {
  size: number;
  strokeWidth: number;
  progress: number;
  children: React.ReactNode;
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - Math.max(0, Math.min(100, progress)) / 100);
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} style={StyleSheet.absoluteFill}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke="rgba(255,255,255,0.22)"
          strokeWidth={strokeWidth}
          fill="none"
        />
        {progress > 0 && (
          <Circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            stroke="#38BDF8"
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            fill="none"
            rotation={-90}
            origin={`${size / 2}, ${size / 2}`}
          />
        )}
      </Svg>
      {children}
    </View>
  );
}

function ProfileScreen() {
  const web = useWebLayout();
  const ws: Partial<typeof webProfile> = web.isDesktop ? webProfile : {};
  useEffect(() => {
    logger.log('Screen mounted: ProfileScreen');
  }, []);
  const insets = useSafeAreaInsets();
  const { t, i18n } = useTranslation();
  // Derived from the live i18next language (useTranslation re-renders on
  // change), so the picker and menu row always reflect what's on screen.
  const currentLanguage =
    LANGUAGES.find((l) => l.code === i18n.language) ?? LANGUAGES[0];
  const router = useRouter();
  const navigation = useNavigation();
  const params = useLocalSearchParams<{ setup?: string }>();
  const {
    profile,
    updateProfile,
    isLoggedIn,
    logout,
    setNavbarHidden,
    hasUnreadNotification,
    checkUnreadNotifications,
  } = useApp();

  const lastScrollYRef = useRef(0);
  const navbarHiddenRef = useRef(false);

  // Input states
  const [showSavedPlacesModal, setShowSavedPlacesModal] = useState(false);

  // Language settings state
  const [showLanguageModal, setShowLanguageModal] = useState(false);
  const [pushNotifications, setPushNotifications] = useState(true);
  const [locationSharing, setLocationSharing] = useState(true);

  // How far this user's own SOS reaches. Mirrors Profile.sosAudienceMode /
  // sosRadiusKm on the server; the trip group is always alerted either way,
  // so the choice here is only about whether strangers nearby are too.
  const [showSosReachModal, setShowSosReachModal] = useState(false);
  const [sosAudienceMode, setSosAudienceMode] = useState<'TRIP_GROUP' | 'NEARBY'>('TRIP_GROUP');
  const [sosRadiusKm, setSosRadiusKm] = useState(5);
  // Per-category push opt-outs (docs/REMEDIATION.md §8.18). The master
  // switch above used to be the whole story, and it did nothing: no
  // device token was ever registered, so it gated a delivery that could
  // never happen.
  const [pushPrefs, setPushPrefs] = useState<NotificationPreferences>({
    pushNotifications: true,
    pushTripUpdates: true,
    pushHazardAlerts: true,
    pushSeasonal: true,
  });
  const [pushBusy, setPushBusy] = useState(false);

  // Edit Profile Modal states
  const confirm = useConfirm();
  const [showEditModal, setShowEditModal] = useState(false);
  const [editAvatar, setEditAvatar] = useState(profile.avatar || '');
  // docs/REMEDIATION.md §8.2 — true while a picked photo is being uploaded
  // to object storage; the avatar picker UI disables itself and shows a
  // spinner during this window (see pickImageFromDevice/takePhotoWithCamera).
  const [avatarUploading, setAvatarUploading] = useState(false);
  // These all used to seed from a fake fixture ('Aarav Sharma', a hardcoded
  // '+91' phone/emergency pair, 'Hindi, English, Punjabi', a canned bio and
  // travel-style string) instead of the real profile or a genuine blank —
  // the "hydrate on modal open" block below immediately overwrites these
  // with the real values anyway, so an empty string here is never user
  // visible, just no longer a lie if it ever were.
  const [editName, setEditName] = useState(profile.name || '');
  const [editGender, setEditGender] = useState(profile.gender || 'Private');
  const [editBio, setEditBio] = useState(profile.bio || '');
  const [editEmergencyPhone, setEditEmergencyPhone] = useState(sanitizePhone10(profile.emergencyContact));
  const [editLanguages, setEditLanguages] = useState(profile.languages || '');
  const [editStyles, setEditStyles] = useState(profile.travelStyles || '');
  const [emergencyPhoneError, setEmergencyPhoneError] = useState('');

  const handleEmergencyPhoneChange = (text: string) => {
    const clean = sanitizePhone10(text);
    setEditEmergencyPhone(clean);
    if (clean.length === 10 || clean.length === 0) {
      setEmergencyPhoneError('');
    }
  };

  // ── Guided profile completion (Instagram-style) ─────────────────────
  // Real fields only — no invented "profiles like yours get more views"
  // stat, since there is no data behind a claim like that yet.
  type CompletionKey = 'avatar' | 'bio' | 'emergency' | 'languages' | 'styles';
  const completionItems: { key: CompletionKey; done: boolean; label: string; hint: string; Icon: typeof Camera }[] = [
    { key: 'avatar', done: !!profile.avatar, label: t('profile.completeAvatarLabel'), hint: t('profile.completeAvatarHint'), Icon: Camera },
    { key: 'bio', done: !!profile.bio, label: t('profile.completeBioLabel'), hint: t('profile.completeBioHint'), Icon: Pencil },
    { key: 'emergency', done: !!profile.emergencyContact, label: t('profile.completeEmergencyLabel'), hint: t('profile.completeEmergencyHint'), Icon: ShieldAlert },
    { key: 'languages', done: !!profile.languages, label: t('profile.completeLanguagesLabel'), hint: t('profile.completeLanguagesHint'), Icon: Globe },
    { key: 'styles', done: !!profile.travelStyles, label: t('profile.completeStylesLabel'), hint: t('profile.completeStylesHint'), Icon: Compass },
  ];
  const completedCount = completionItems.filter((i) => i.done).length;
  const completionTotal = completionItems.length;
  const completionPct = Math.round((completedCount / completionTotal) * 100);
  const incompleteItems = completionItems.filter((i) => !i.done);

  // Scrolls the edit sheet to, and focuses, one specific field — set by
  // tapping a checklist row below rather than just opening the sheet on
  // whatever it last scrolled to.
  const editScrollRef = useRef<ScrollView>(null);
  const bioInputRef = useRef<TextInput>(null);
  const emergencyInputRef = useRef<TextInput>(null);
  const languagesInputRef = useRef<TextInput>(null);
  const stylesInputRef = useRef<TextInput>(null);
  const fieldOffsetsRef = useRef<Partial<Record<CompletionKey, number>>>({});
  const [focusFieldTarget, setFocusFieldTarget] = useState<CompletionKey | null>(null);

  const openEditModalFocused = (target: CompletionKey) => {
    setFocusFieldTarget(target);
    setShowEditModal(true);
  };

  useEffect(() => {
    if (!showEditModal || !focusFieldTarget) return;
    const inputRefByKey: Partial<Record<CompletionKey, React.RefObject<TextInput | null>>> = {
      bio: bioInputRef,
      emergency: emergencyInputRef,
      languages: languagesInputRef,
      styles: stylesInputRef,
    };
    // Long enough for the sheet's own slide-in animation and the field
    // hydration above to have already run, short enough to still read as
    // one guided motion rather than a delayed jump.
    const timer = setTimeout(() => {
      const y = fieldOffsetsRef.current[focusFieldTarget] ?? 0;
      editScrollRef.current?.scrollTo({ y: Math.max(0, y - 20), animated: true });
      inputRefByKey[focusFieldTarget]?.current?.focus();
      setFocusFieldTarget(null);
    }, 380);
    return () => clearTimeout(timer);
  }, [showEditModal, focusFieldTarget]);

  useEffect(() => {
    const unsubscribe = navigation.addListener('focus', () => {
      checkUnreadNotifications();
    });
    return unsubscribe;
  }, [navigation, checkUnreadNotifications]);

  useEffect(() => {
    return () => {
      setNavbarHidden(false);
    };
  }, [setNavbarHidden]);

  // Same adjust-during-render pattern: populate the edit fields the instant
  // the modal transitions to open, without a setState-in-effect violation.
  const [prevShowEditModal, setPrevShowEditModal] = useState(showEditModal);
  if (showEditModal !== prevShowEditModal) {
    setPrevShowEditModal(showEditModal);
    if (showEditModal) {
      setEditAvatar(profile.avatar || '');
      setEditName(profile.name || '');
      setEditGender(profile.gender || 'Private');
      setEditBio(profile.bio || '');
      setEditEmergencyPhone(sanitizePhone10(profile.emergencyContact));
      setEmergencyPhoneError('');
      setEditLanguages(profile.languages || '');
      setEditStyles(profile.travelStyles || '');
    }
  }

  // Open the setup modal when arriving with ?setup=true. Adjusted during
  // render rather than from an effect (react-hooks/set-state-in-effect), and
  // keyed so it fires once per arrival instead of re-opening the modal every
  // time the user closes it while the param is still on the URL.
  const [prevSetupKey, setPrevSetupKey] = useState<string | null>(null);
  const setupKey = params.setup === 'true' && isLoggedIn ? 'open' : null;
  if (setupKey !== prevSetupKey) {
    setPrevSetupKey(setupKey);
    if (setupKey === 'open') setShowEditModal(true);
  }

  const queryClient = useQueryClient();

  // The user's real bookmarks, from GET /destinations/saved.
  //
  // This used to read `profile.savedPlaces`, a key that only ever existed in
  // this client's UserProfile type: the server's updateProfile schema has no
  // such field, so Zod stripped it and answered `ok: true` while storing
  // nothing. Nothing in the app could add to the list either, so it was
  // permanently empty and the delete button below wrote to a value the
  // server discarded. Both ends are real now.
  const {
    data: savedPlaces,
    isPending: savedPending,
    isError: savedErrored,
    refetch: refetchSaved,
  } = useQuery({
    queryKey: queryKeys.savedDestinations(),
    queryFn: async () => (await apiService.getSavedDestinations()) ?? [],
    enabled: isLoggedIn,
  });
  const savedCount = savedPlaces?.length ?? 0;

  const unsaveDestination = useMutation({
    mutationFn: (destinationId: string) => apiService.unsaveDestination(destinationId),
    onMutate: async (destinationId: string) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.savedDestinations() });
      const previous = queryClient.getQueryData<SavedDestination[]>(queryKeys.savedDestinations());
      queryClient.setQueryData<SavedDestination[]>(queryKeys.savedDestinations(), (current = []) =>
        current.filter((d) => d.id !== destinationId),
      );
      return { previous };
    },
    onError: (err, _id, context) => {
      if (context?.previous) queryClient.setQueryData(queryKeys.savedDestinations(), context.previous);
      toast(errorToastMessage(err, t('profile.couldNotRemoveSaved')), 'error');
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.savedDestinations() });
    },
  });

  // Same adjust-during-render pattern as above: hydrate these local editable
  // copies whenever the profile object itself changes (mirrors the original
  // effect's `[profile]` dependency exactly).
  const [prevProfileForSettings, setPrevProfileForSettings] = useState(profile);
  if (profile !== prevProfileForSettings) {
    setPrevProfileForSettings(profile);
    if (profile.pushNotifications !== undefined) {
      setPushNotifications(profile.pushNotifications);
    }
    if (profile.locationSharing !== undefined) {
      setLocationSharing(profile.locationSharing);
    }
    if (profile.sosAudienceMode !== undefined) {
      setSosAudienceMode(profile.sosAudienceMode);
    }
    if (profile.sosRadiusKm !== undefined) {
      setSosRadiusKm(profile.sosRadiusKm);
    }
  }

  useEffect(() => {
    let cancelled = false;
    apiService
      .getNotificationPreferences()
      .then((prefs) => {
        if (cancelled || !prefs) return;
        setPushPrefs(prefs);
        setPushNotifications(prefs.pushNotifications);
      })
      .catch((e) => logger.warn('[Profile] Failed to load notification settings:', e));
    return () => {
      cancelled = true;
    };
  }, []);

  // The master switch now does the real thing: turning it on asks for OS
  // permission and registers this device's push token, turning it off
  // drops the token so the server stops trying. Rolls back on failure
  // rather than leaving the UI claiming a state the server rejected.
  const handleTogglePush = async () => {
    const next = !pushNotifications;
    setPushBusy(true);
    setPushNotifications(next);
    try {
      if (next) {
        const result = await registerForPushNotifications();
        if (result.status === 'denied') {
          setPushNotifications(false);
          toast(t('profile.pushBlockedMessage'), 'info');
          // A real OS-level denial — the user was actually asked. The
          // 'not-configured'/'unsupported' branch below is not: the OS
          // never prompted, so there is no decision to record.
          recordConsent('NOTIFICATIONS', false);
          return;
        }
        if (result.status === 'not-configured' || result.status === 'unsupported') {
          setPushNotifications(false);
          await showAlert(
            t('profile.pushNotAvailableTitle'),
            result.status === 'unsupported'
              ? t('profile.pushUnsupportedMessage')
              : t('profile.pushNotConfiguredMessage'),
          );
          return;
        }
        recordConsent('NOTIFICATIONS', true);
      } else {
        await unregisterPushNotifications();
        recordConsent('NOTIFICATIONS', false);
      }
      const saved = await apiService.updateNotificationPreferences({ pushNotifications: next });
      setPushPrefs(saved);
    } catch (e) {
      logger.warn('[Profile] Failed to update push setting:', e);
      setPushNotifications(!next);
      toast(t('profile.couldNotSaveSetting'), 'error');
    } finally {
      setPushBusy(false);
    }
  };

  const handleToggleCategory = async (key: keyof NotificationPreferences) => {
    const next = !pushPrefs[key];
    const previous = pushPrefs;
    setPushPrefs({ ...pushPrefs, [key]: next });
    try {
      const saved = await apiService.updateNotificationPreferences({ [key]: next });
      setPushPrefs(saved);
    } catch (e) {
      logger.warn('[Profile] Failed to update notification category:', e);
      setPushPrefs(previous);
      toast(t('profile.couldNotSaveSetting'), 'error');
    }
  };

  // Device image pickers
  // docs/REMEDIATION.md §8.2: the picker result's `uri` is a local
  // file://(/blob:/data: on web) path — it never leaves the device that
  // took it, isn't reachable by anyone else (or this same user on another
  // device), and doesn't survive a cache clear. Setting it straight as the
  // avatar (the old behaviour) silently produced an avatar that only ever
  // rendered locally. This uploads the bytes to object storage first and
  // only ever sets a real, publicly-readable URL as the avatar.
  //
  // Per the 2026-08-27 decision on credential-dependent features: no fake
  // fallback. If the backend has no bucket configured
  // (ApiError code STORAGE_UNAVAILABLE), that's reported honestly — the
  // picked photo is discarded, not silently kept as a local-only URI.
  const uploadPickedAvatar = async (asset: { uri: string; mimeType?: string }) => {
    const contentType =
      asset.mimeType === 'image/png' || asset.mimeType === 'image/webp' ? asset.mimeType : 'image/jpeg';
    setAvatarUploading(true);
    try {
      const { uploadUrl, publicUrl } = await apiService.getAvatarUploadUrl(contentType);
      await uploadFileToUrl(asset.uri, uploadUrl, contentType);
      setEditAvatar(publicUrl);
    } catch (err) {
      // No local-URI fallback. `asset.uri` is a file://(blob:/data: on web)
      // path that exists only on this device: it is not reachable by anyone
      // else, not by this same user on another device, and does not survive
      // a cache clear. Worse, it passes the server's `z.string().url()`
      // check, so setting it here and saving persisted a permanently broken
      // avatar for every other viewer while telling this user "Photo
      // selected from device" as though it had worked.
      //
      // When storage is unconfigured (STORAGE_UNAVAILABLE) the honest
      // outcome is that the photo could not be uploaded, which is what the
      // comment above this function always said should happen.
      logger.warn('[Profile] Avatar upload failed; discarding the picked photo:', err);
      toast(errorToastMessage(err, t('profile.couldNotUploadPhoto')), 'error');
    } finally {
      setAvatarUploading(false);
    }
  };

  const pickImageFromDevice = async () => {
    try {
      if (!ImagePicker || typeof ImagePicker.requestMediaLibraryPermissionsAsync !== 'function') {
        toast(t('profile.galleryModuleInitializing'), 'info');
        return;
      }
      const permissionResult = await ImagePicker.requestMediaLibraryPermissionsAsync();
      recordConsent('PHOTOS', !!permissionResult?.granted);
      if (!permissionResult?.granted) {
        toast(t('profile.galleryPermissionRequired'), 'error');
        return;
      }

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.8,
      });

      if (!result.canceled && result.assets && result.assets.length > 0) {
        await uploadPickedAvatar(result.assets[0]);
      }
    } catch (err: unknown) {
      toast(errorToastMessage(err, t('profile.couldNotOpenGallery')), 'error');
    }
  };

  const takePhotoWithCamera = async () => {
    try {
      if (!ImagePicker || typeof ImagePicker.requestCameraPermissionsAsync !== 'function') {
        toast(t('profile.cameraModuleInitializing'), 'info');
        return;
      }
      const permissionResult = await ImagePicker.requestCameraPermissionsAsync();
      recordConsent('CAMERA', !!permissionResult?.granted);
      if (!permissionResult?.granted) {
        toast(t('profile.cameraPermissionRequired'), 'error');
        return;
      }

      const result = await ImagePicker.launchCameraAsync({
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.8,
      });

      if (!result.canceled && result.assets && result.assets.length > 0) {
        await uploadPickedAvatar(result.assets[0]);
      }
    } catch (err: unknown) {
      toast(errorToastMessage(err, t('profile.couldNotOpenCamera')), 'error');
    }
  };

  // "Digital Ticket & QR Code" modal removed rather than kept (same
  // convention as the "Share Profile" removal below): `selectedTicket`
  // only ever destructured its getter, never a setter, so it was
  // permanently null, and nothing in this file ever called
  // `setShowTicketModal(true)` — the modal's `{selectedTicket && (...)}`
  // guard could never render. It was unreachable dead code presenting a
  // fake "BOARDING PASS" with a "Download Pass (PDF)" button that only
  // ever showed a success toast and saved nothing.

  // Handlers
  const handleSaveProfile = () => {
    if (!editName.trim()) {
      toast(t('profile.nameCannotBeEmpty', 'Name cannot be empty'), 'error');
      return;
    }

    const cleanEmergency = sanitizePhone10(editEmergencyPhone);
    if (cleanEmergency.length > 0 && cleanEmergency.length !== 10) {
      setEmergencyPhoneError(t('profile.emergencyMustBe10Digits', 'Emergency SOS contact number must be exactly 10 digits'));
      toast(t('profile.emergencyMustBe10Digits', 'Emergency SOS contact number must be exactly 10 digits'), 'error');
      return;
    }

    updateProfile({
      name: editName,
      avatar: editAvatar,
      gender: editGender,
      bio: editBio,
      // phoneNumber is deliberately not sent: it is the sign-in number and
      // isn't edited here, and echoing back an empty one would be rejected.
      emergencyContact: cleanEmergency,
      languages: editLanguages,
      travelStyles: editStyles,
    });
    setShowEditModal(false);
    toast(t('profile.profileSaved', 'Profile saved successfully'), 'success');
  };

  // "Share Profile" was removed rather than kept (docs/REMEDIATION.md §0.2
  // rule 4). It copied nothing to any clipboard, and the link it claimed to
  // have copied was a hardcoded https://travelstar.app/u/aarav_sharma — a
  // fixed username belonging to nobody, shown to every user. This product
  // has no public profile URLs, so there is nothing truthful for the button
  // to do yet.

  const handleLogout = () => {
    void (async () => {
      const ok = await confirm({
        title: t('profile.signOutTitle'),
        message: t('profile.signOutMessage'),
        confirmLabel: t('profile.signOutConfirmLabel'),
        destructive: true,
      });
      if (!ok) return;
      logout();
      router.replace('/auth?mode=LOGIN');
    })();
  };

  // ── Privacy & data (docs/REMEDIATION.md §12.4) ────────────────────
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const deletePasswordInputRef = useRef<TextInput>(null);
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (showDeleteModal) {
      const timer = setTimeout(() => {
        deletePasswordInputRef.current?.focus();
      }, 120);
      return () => clearTimeout(timer);
    }
  }, [showDeleteModal]);

  const handleExportData = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const data = await apiService.exportMyData();
      const json = JSON.stringify(data, null, 2);
      const fileName = `travelstar-data-export-${new Date().toISOString().slice(0, 10)}.json`;

      // This used to only logger.log() the export and claim success — the
      // user never actually received anything. Native uses the OS share
      // sheet (save to Files, AirDrop, email, …); web triggers a real
      // browser download, since RN's Share module has no web implementation.
      if (Platform.OS === 'web') {
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
      } else {
        await Share.share(
          Platform.OS === 'ios' ? { message: json, url: `data:application/json;base64,${btoa(unescape(encodeURIComponent(json)))}` } : { message: json },
          { subject: fileName },
        );
      }
      toast(t('profile.exportReady'), 'success');
    } catch (e) {
      toast(errorToastMessage(e, t('profile.couldNotBuildExport')), 'error');
    } finally {
      setExporting(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (deleting || deletePassword.length === 0) return;
    setDeleting(true);
    try {
      await apiService.deleteAccount(deletePassword);
      setShowDeleteModal(false);
      setDeletePassword('');
      toast(t('profile.accountDeleted'), 'success');
      logout();
      router.replace('/auth?mode=LOGIN');
    } catch (e) {
      toast(errorToastMessage(e, t('profile.couldNotDeleteAccount')), 'error');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <View style={styles.screenContainer}>
      <StatusBar barStyle="light-content" backgroundColor="#06152D" translucent />
      {/* Top background block so any overscroll at top is navy */}
      <View style={[styles.topBackdrop, { height: insets.top + 160 }]} />

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
        scrollEventThrottle={16}
        onScroll={(e) => {
          const y = e.nativeEvent.contentOffset.y;
          const diff = y - lastScrollYRef.current;

          if (y <= 15) {
            if (navbarHiddenRef.current) {
              navbarHiddenRef.current = false;
              eventBus.emit('toggleNavbar', false);
            }
            lastScrollYRef.current = y;
            return;
          }

          if (diff > 0.01 && !navbarHiddenRef.current) {
            navbarHiddenRef.current = true;
            eventBus.emit('toggleNavbar', true);
          } else if (diff < -0.01 && navbarHiddenRef.current) {
            navbarHiddenRef.current = false;
            eventBus.emit('toggleNavbar', false);
          }

          lastScrollYRef.current = y;
        }}
      >
        {/* ════════════════════════════════════════════════
            HERO EXECUTIVE BANNER & PROFILE HEADER
            ════════════════════════════════════════════════ */}
        <View style={[styles.heroWrap, ws.heroWrap, { paddingTop: Math.max(insets.top, 24) + 12 }]}>
          {/* Deep pitch-black cosmic abyss gradient */}
          <LinearGradient
            colors={['#010307', '#020610', '#040B1A', '#07152E']}
            locations={[0, 0.35, 0.72, 1]}
            start={{ x: 0.1, y: 0 }}
            end={{ x: 0.9, y: 1 }}
            style={StyleSheet.absoluteFill}
          />

          {/* Floating animated white star dots (crowded, multi-sized, organic drifting) */}
          <FloatingStarField />

          {/* Gentle soft bottom fade into profile sheet */}
          <LinearGradient
            colors={['transparent', 'rgba(3, 7, 18, 0.45)']}
            locations={[0.7, 1]}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />

          {/* Top-Right Action Column: Edit (Pencil), Notifications (Bell) */}
          <View style={[styles.topRightActionCol, { top: Math.max(insets.top, 16) + 4 }]}>
            <TouchableOpacity
              style={styles.topActionBtn}
              activeOpacity={0.7}
              onPress={() => {
                if (!isLoggedIn) {
                  router.push('/auth?mode=SIGNUP');
                  return;
                }
                setShowEditModal(true);
              }}
              accessibilityRole="button"
              accessibilityLabel={isLoggedIn ? t('profile.editProfile') : (t('common.login') || 'Sign In')}
            >
              <Pencil size={16} color="#FFF" />
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.topActionBtn}
              activeOpacity={0.7}
              onPress={() => router.push('/notifications')}
              accessibilityRole="button"
              accessibilityLabel={t('notifications.title')}
            >
              <Bell size={16} color="#FFF" />
              {hasUnreadNotification && <View style={styles.topNotifDot} />}
            </TouchableOpacity>
          </View>

          <View style={[styles.profileHeaderContent, ws.profileHeaderContent]}>
            {/* Elevated Professional Avatar */}
            <TouchableOpacity
              activeOpacity={0.85}
              onPress={() => {
                if (!isLoggedIn) {
                  router.push('/auth?mode=SIGNUP');
                } else {
                  setShowEditModal(true);
                }
              }}
              style={[styles.avatarHaloContainer, ws.avatarHaloContainer]}
              accessibilityRole="button"
              accessibilityLabel={
                isLoggedIn
                  ? completionPct < 100
                    ? t('profile.profilePhotoWithProgress', { percent: completionPct })
                    : t('profile.profilePhoto')
                  : (t('common.login') || 'Sign In')
              }
            >
              {isLoggedIn && completionPct < 100 ? (
                <ProfileCompletionRing size={104} strokeWidth={3} progress={completionPct}>
                  <View style={styles.avatarInnerWrap}>
                    <View style={styles.avatarBorder}>
                      {profile.avatar ? (
                        <Image source={{ uri: profile.avatar }} style={styles.avatar} />
                      ) : (
                        <View style={styles.anonymousAvatar}>
                          <User size={38} color="#94A3B8" strokeWidth={1.8} />
                        </View>
                      )}
                    </View>
                    <View style={styles.avatarCameraBadge}>
                      <Camera size={12} color="#FFFFFF" strokeWidth={2.4} />
                    </View>
                  </View>
                </ProfileCompletionRing>
              ) : (
                <>
                  <View style={styles.avatarBorder}>
                    {isLoggedIn && profile.avatar ? (
                      <Image source={{ uri: profile.avatar }} style={styles.avatar} />
                    ) : (
                      <View style={styles.anonymousAvatar}>
                        <User size={38} color="#94A3B8" strokeWidth={1.8} />
                      </View>
                    )}
                  </View>
                  {isLoggedIn && (
                    <View style={styles.avatarCameraBadge}>
                      <Camera size={12} color="#FFFFFF" strokeWidth={2.4} />
                    </View>
                  )}
                </>
              )}
            </TouchableOpacity>

            <View style={[styles.nameSection, ws.nameSection]}>
              <View style={[styles.nameRow, ws.nameRow]}>
                <Text {...(web.isDesktop ? webDisplayFont : {})} style={[styles.userName, ws.userName]}>{profile.name || (isLoggedIn ? 'Traveler' : 'Guest Traveler')}</Text>
                {profile.isVerified && (
                  <CheckCircle size={17} color="#38BDF8" fill="#38BDF8" style={{ marginLeft: 6 }} />
                )}
              </View>

              {Boolean(profile.email) && (
                <View style={[styles.userEmailRow, ws.userEmailRow]}>
                  <Mail size={13} color="#93C5FD" strokeWidth={2} />
                  <Text style={styles.userEmailText} numberOfLines={1} ellipsizeMode="middle">
                    {profile.email}
                  </Text>
                </View>
              )}



              <TouchableOpacity
                activeOpacity={0.7}
                onPress={() => {
                  if (isLoggedIn) {
                    setShowEditModal(true);
                  } else {
                    router.push('/auth?mode=SIGNUP');
                  }
                }}
                style={[styles.userBioTouchable, ws.userBioTouchable]}
                accessibilityRole="button"
                accessibilityLabel={isLoggedIn ? (profile.bio ? "Edit your bio" : "Add a short bio") : "Sign in to add a bio"}
              >
                <Text
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.8}
                  style={[styles.userBio, !profile.bio && styles.userBioEmpty, ws.userBio]}
                >
                  {profile.bio || (isLoggedIn ? t('profile.bioEmpty') : 'Sign in to access your saved trips, bookings, and rewards.')}
                </Text>
              </TouchableOpacity>

              {!isLoggedIn && (
                <TouchableOpacity
                  activeOpacity={0.85}
                  style={[styles.guestLoginPromptBtn, ws.guestLoginPromptBtn]}
                  onPress={() => router.push('/auth?mode=SIGNUP')}
                  accessibilityRole="button"
                  accessibilityLabel="Sign In or Create Account"
                >
                  <Text style={styles.guestLoginPromptText}>Sign In / Create Account →</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        </View>

        {/* ════════════════════════════════════════════════
            BODY CONTAINER (FLOATING OVER HERO)
            ════════════════════════════════════════════════ */}
        <View style={[styles.bodyContainer, ws.bodyContainer]}>


          {/* ════════════════════════════════════════════════
              GUIDED PROFILE COMPLETION (IF INCOMPLETE)
              ════════════════════════════════════════════════ */}
          {isLoggedIn && completionPct < 100 && (
            <View style={styles.profileSetupBannerWrap}>
              <View style={styles.setupCard}>
                <View style={styles.setupCardHeader}>
                  <View style={styles.setupBannerIconBadge}>
                    <Sparkles size={18} color="#0B63E5" />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.setupBannerTitle}>{t('profile.setupCardTitle')}</Text>
                    <Text style={styles.setupBannerSubtitle}>{t('profile.setupCardSubtitle')}</Text>
                  </View>
                  <Text style={styles.setupCardPercent}>{completionPct}%</Text>
                </View>

                <View style={styles.setupProgressTrack}>
                  <View style={[styles.setupProgressFill, { width: `${completionPct}%` }]} />
                </View>

                <View style={styles.setupChecklist}>
                  {incompleteItems.map((item) => (
                    <TouchableOpacity
                      key={item.key}
                      style={styles.setupChecklistRow}
                      activeOpacity={0.7}
                      onPress={() => openEditModalFocused(item.key)}
                      accessibilityRole="button"
                      accessibilityLabel={item.label}
                      accessibilityHint={item.hint}
                    >
                      <View style={styles.setupChecklistIconWrap}>
                        <item.Icon size={15} color="#0B63E5" strokeWidth={2} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.setupChecklistLabel}>{item.label}</Text>
                        <Text style={styles.setupChecklistHint} numberOfLines={1}>
                          {item.hint}
                        </Text>
                      </View>
                      <ChevronRight size={16} color="#94A3B8" />
                    </TouchableOpacity>
                  ))}
                </View>
              </View>
            </View>
          )}

          {/* ════════════════════════════════════════════════
              MENU SECTIONS & CARDS
              ════════════════════════════════════════════════ */}
          <View style={[styles.menuContainer, ws.menuContainer]}>
            {/* Section: PERSONAL DETAILS — only the details the user has
                actually filled in; the whole section is hidden when none are.
                They can still add them from Edit Profile. */}
            {(() => {
              const details = [
                {
                  key: 'travellerBooking',
                  value: profile.travellerDetails?.fullName
                    ? 'Saved for quicker bookings'
                    : 'Set up once for future bookings',
                  label: 'Traveller booking details',
                  icon: <Briefcase size={16} color="#0B63E5" />,
                  tint: '#EFF6FF',
                },
                {
                  key: 'emergency',
                  value: profile.emergencyContact ? sanitizePhone10(profile.emergencyContact) : '',
                  label: t('profile.emergencySosContact'),
                  icon: <ShieldAlert size={16} color="#DC2626" />,
                  tint: '#FEF2F2',
                },
                {
                  key: 'languages',
                  value: profile.languages || '',
                  label: t('profile.languagesSpoken'),
                  icon: <Globe size={16} color="#16A34A" />,
                  tint: '#F0FDF4',
                },
                {
                  key: 'styles',
                  value: profile.travelStyles || '',
                  label: t('profile.adventureStyles'),
                  icon: <Compass size={16} color="#9333EA" />,
                  tint: '#FAF5FF',
                },
              ].filter((d) => d.value.trim().length > 0);
              if (details.length === 0) return null;
              return (
                <>
                  <Text style={styles.sectionHeader}>{t('profile.personalDetails')}</Text>
                  <View style={styles.menuCard}>
                    {details.map((d, i) => (
                      <React.Fragment key={d.key}>
                        {i > 0 && <View style={styles.menuDivider} />}
                        <TouchableOpacity
                          style={styles.detailItem}
                          activeOpacity={0.7}
                          onPress={() => {
                            if (!isLoggedIn) router.push('/auth?mode=SIGNUP');
                            else if (d.key === 'travellerBooking') router.push('/traveller-profile' as import('expo-router').Href);
                            else setShowEditModal(true);
                          }}
                          accessibilityRole="button"
                        >
                          <View style={styles.menuItemLeft}>
                            <View style={[styles.menuIconBadge, { backgroundColor: d.tint }]}>{d.icon}</View>
                            <View style={styles.menuItemTextCol}>
                              <Text style={styles.detailLabel}>{d.label}</Text>
                              <Text style={styles.detailValue}>{d.value}</Text>
                            </View>
                          </View>
                          <ChevronRight size={15} color="#94A3B8" />
                        </TouchableOpacity>
                      </React.Fragment>
                    ))}
                  </View>
                </>
              );
            })()}

            {/* Section 1: TRAVEL HUB */}
            <Text style={styles.sectionHeader}>{t('profile.travelHub')}</Text>
            <View style={styles.menuCard}>
              {/* Bookings & Trips */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => router.push('/bookings')}
                accessibilityRole="button"
                accessibilityLabel={t('profile.bookingsTrips')}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#EFF6FF' }]}>
                    <Briefcase size={16} color="#0B63E5" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.bookingsTrips')}</Text>
                    <Text style={styles.menuItemSub}>{t('profile.bookingsTripsSub')}</Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>

              <View style={styles.menuDivider} />

              {/* Saved Destinations */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => {
                  setShowSavedPlacesModal(true);
                  setNavbarHidden(true);
                }}
                accessibilityRole="button"
                accessibilityLabel={t('profile.savedDestinations')}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#FEF2F2' }]}>
                    <Bookmark size={16} color="#EF4444" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.savedDestinations')}</Text>
                    <Text style={styles.menuItemSub}>{t('profile.savedDestinationsCount', { count: savedCount })}</Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>

              <View style={styles.menuDivider} />

              {/* Payment Receipts — every trip payment made or received,
                  kept permanently for both travellers and organizers. */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => router.push('/receipts')}
                accessibilityRole="button"
                accessibilityLabel={t('profile.paymentReceipts', 'Payment Receipts')}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#FFF7ED' }]}>
                    <ReceiptIcon size={16} color="#D97706" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.paymentReceipts', 'Payment Receipts')}</Text>
                    <Text style={styles.menuItemSub}>
                      {t('profile.paymentReceiptsSub', 'Trip payments you made and received')}
                    </Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>

              <View style={styles.menuDivider} />

              {isLoggedIn ? (
                <>
                  <TouchableOpacity
                    style={styles.menuItem}
                    activeOpacity={0.7}
                    onPress={() => router.push('/payouts')}
                    accessibilityRole="button"
                    accessibilityLabel={t('profile.payouts', 'Organizer UPI & payouts')}
                  >
                    <View style={styles.menuItemLeft}>
                      <View style={[styles.menuIconBadge, { backgroundColor: '#EFF6FF' }]}>
                        <Landmark size={16} color="#1D4ED8" />
                      </View>
                      <View style={styles.menuItemTextCol}>
                        <Text style={styles.menuItemTitle}>{t('profile.payouts', 'Organizer UPI & payouts')}</Text>
                        <Text style={styles.menuItemSub}>
                          {t('profile.payoutsSub', 'Set your UPI ID before creating trips; view payout status here.')}
                        </Text>
                      </View>
                    </View>
                    <ChevronRight size={16} color="#94A3B8" />
                  </TouchableOpacity>
                  <View style={styles.menuDivider} />
                </>
              ) : null}

              {/* Expense Tracker */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => router.push('/budget-tracker')}
                accessibilityRole="button"
                accessibilityLabel={t('profile.expenseTracker')}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#F0FDF4' }]}>
                    <CreditCard size={16} color="#16A34A" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.expenseTracker')}</Text>
                    <Text style={styles.menuItemSub}>{t('profile.expenseTrackerSub')}</Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>
            </View>

            {/* Section 2: PREFERENCES & SUPPORT */}
            <Text style={styles.sectionHeader}>{t('profile.preferencesSupport')}</Text>
            <View style={styles.menuCard}>
              {/* Language & Region */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => {
                  setShowLanguageModal(true);
                  setNavbarHidden(true);
                }}
                accessibilityRole="button"
                accessibilityLabel={t('profile.languageRegion', { language: currentLanguage.native })}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#EFF6FF' }]}>
                    <Globe size={16} color="#2563EB" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.languageRegion', { language: currentLanguage.native })}</Text>
                    <Text style={styles.menuItemSub}>{currentLanguage.label}</Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>

              <View style={styles.menuDivider} />

              {/* Push Notifications Toggle */}
              <View style={styles.menuItem}>
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#FAF5FF' }]}>
                    <Bell size={16} color="#7C3AED" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.pushNotifications')}</Text>
                    <Text style={styles.menuItemSub}>Trip alerts and safety warnings</Text>
                  </View>
                </View>
                <TouchableOpacity
                  activeOpacity={0.8}
                  disabled={pushBusy}
                  onPress={handleTogglePush}
                  style={[
                    styles.switchTrack,
                    { backgroundColor: pushNotifications ? '#0B63E5' : '#E2E8F0', opacity: pushBusy ? 0.6 : 1 },
                  ]}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="switch"
                  accessibilityLabel={t('profile.pushNotifications')}
                  accessibilityState={{ checked: pushNotifications, disabled: pushBusy }}
                >
                  <View style={[styles.switchThumb, pushNotifications ? styles.switchThumbOn : styles.switchThumbOff]} />
                </TouchableOpacity>
              </View>

              {/* Per-category opt-outs */}
              {pushNotifications && (
                <View style={styles.pushCategoryGroup}>
                  {(
                    [
                      { key: 'pushTripUpdates' as const, labelKey: 'profile.tripUpdates' },
                      { key: 'pushHazardAlerts' as const, labelKey: 'profile.hazardSafetyAlerts' },
                      { key: 'pushSeasonal' as const, labelKey: 'profile.seasonalSuggestions' },
                    ]
                  ).map((row) => (
                    <View key={row.key} style={styles.pushCategoryRow}>
                      <Text style={styles.pushCategoryLabel}>{t(row.labelKey)}</Text>
                      <TouchableOpacity
                        activeOpacity={0.8}
                        onPress={() => handleToggleCategory(row.key)}
                        style={[
                          styles.switchTrack,
                          { backgroundColor: pushPrefs[row.key] ? '#0B63E5' : '#E2E8F0', transform: [{ scale: 0.85 }] },
                        ]}
                        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                        accessibilityRole="switch"
                        accessibilityLabel={t(row.labelKey)}
                        accessibilityState={{ checked: pushPrefs[row.key] }}
                      >
                        <View
                          style={[styles.switchThumb, pushPrefs[row.key] ? styles.switchThumbOn : styles.switchThumbOff]}
                        />
                      </TouchableOpacity>
                    </View>
                  ))}
                </View>
              )}

              <View style={styles.menuDivider} />

              {/* Location Sharing Toggle */}
              <View style={styles.menuItem}>
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#FEF3C7' }]}>
                    <MapPin size={16} color="#D97706" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.locationSharing')}</Text>
                    <Text style={styles.menuItemSub}>Real-time location with co-travelers</Text>
                  </View>
                </View>
                <TouchableOpacity
                  activeOpacity={0.8}
                  onPress={() => {
                    const newValue = !locationSharing;
                    setLocationSharing(newValue);
                    updateProfile({ locationSharing: newValue });
                    recordConsent('LOCATION', newValue);
                  }}
                  style={[styles.switchTrack, { backgroundColor: locationSharing ? '#0B63E5' : '#E2E8F0' }]}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="switch"
                  accessibilityLabel={t('profile.locationSharing')}
                  accessibilityState={{ checked: locationSharing }}
                >
                  <View style={[styles.switchThumb, locationSharing ? styles.switchThumbOn : styles.switchThumbOff]} />
                </TouchableOpacity>
              </View>

              <View style={styles.menuDivider} />

              {/* SOS alert reach */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => {
                  if (!isLoggedIn) {
                    router.push('/auth?mode=SIGNUP');
                    return;
                  }
                  setShowSosReachModal(true);
                  setNavbarHidden(true);
                }}
                accessibilityRole="button"
                accessibilityLabel={t('profile.sosReach')}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#FEF2F2' }]}>
                    <ShieldAlert size={16} color="#DC2626" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.sosReach')}</Text>
                    <Text style={styles.menuItemSub}>
                      {sosAudienceMode === 'NEARBY'
                        ? t('profile.sosReachNearbyValue', { km: sosRadiusKm })
                        : t('profile.sosReachTripGroupValue')}
                    </Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>

              <View style={styles.menuDivider} />

              {isLoggedIn && (
                <>
                  <TouchableOpacity
                    style={styles.menuItem}
                    activeOpacity={0.7}
                    onPress={() => router.push('/safety-center')}
                    accessibilityRole="button"
                    accessibilityLabel="Safety Center"
                  >
                    <View style={styles.menuItemLeft}>
                      <View style={[styles.menuIconBadge, { backgroundColor: '#ECFDF5' }]}>
                        <ShieldAlert size={16} color="#059669" />
                      </View>
                      <View style={styles.menuItemTextCol}>
                        <Text style={styles.menuItemTitle}>Safety Center</Text>
                        <Text style={styles.menuItemSub}>Report content, block users, and manage safety</Text>
                      </View>
                    </View>
                    <ChevronRight size={16} color="#94A3B8" />
                  </TouchableOpacity>
                  <View style={styles.menuDivider} />
                </>
              )}

              {/* Customer Support */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => router.push('/support')}
                accessibilityRole="button"
                accessibilityLabel={t('profile.customerSupport')}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#ECFDF5' }]}>
                    <LifeBuoy size={16} color="#059669" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{t('profile.customerSupport')}</Text>
                    <Text style={styles.menuItemSub}>24/7 travel concierge & assistance</Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>

              <View style={styles.menuDivider} />

              {/* About TravelStar */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={() => router.push('/about')}
                accessibilityRole="button"
                accessibilityLabel={"About Yatrenzo"}
              >
                <View style={styles.menuItemLeft}>
                  <View style={[styles.menuIconBadge, { backgroundColor: '#F1F5F9' }]}>
                    <HelpCircle size={16} color="#475569" />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text style={styles.menuItemTitle}>{"About Yatrenzo"}</Text>
                    <Text style={styles.menuItemSub}>Version 1.0.0 • Terms & Privacy</Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>
            </View>

            {/* Section 3: ACCOUNT & SECURITY */}
            <Text style={styles.sectionHeader}>{t('profile.accountSettings') || 'Account & Security'}</Text>
            <View style={styles.menuCard}>
              {/* Download my data */}
              {isLoggedIn && (
                <>
                  <TouchableOpacity
                    style={styles.menuItem}
                    activeOpacity={0.7}
                    onPress={handleExportData}
                    disabled={exporting}
                    accessibilityRole="button"
                    accessibilityLabel={t('profile.downloadMyData')}
                  >
                    <View style={styles.menuItemLeft}>
                      <View style={[styles.menuIconBadge, { backgroundColor: '#F1F5F9' }]}>
                        <Download size={16} color="#475569" />
                      </View>
                      <View style={styles.menuItemTextCol}>
                        <Text style={styles.menuItemTitle}>
                          {exporting ? t('profile.preparingExport') : t('profile.downloadMyData')}
                        </Text>
                        <Text style={styles.menuItemSub}>Export personal data & trip history</Text>
                      </View>
                    </View>
                    <ChevronRight size={16} color="#94A3B8" />
                  </TouchableOpacity>
                  <View style={styles.menuDivider} />
                </>
              )}

              {/* Delete account */}
              {isLoggedIn && (
                <>
                  <TouchableOpacity
                    style={styles.menuItem}
                    activeOpacity={0.7}
                    onPress={() => setShowDeleteModal(true)}
                    accessibilityRole="button"
                    accessibilityLabel={t('profile.deleteMyAccount')}
                  >
                    <View style={styles.menuItemLeft}>
                      <View style={[styles.menuIconBadge, { backgroundColor: '#FEF2F2' }]}>
                        <Trash2 size={16} color="#DC2626" />
                      </View>
                      <View style={styles.menuItemTextCol}>
                        <Text style={[styles.menuItemTitle, { color: '#DC2626' }]}>{t('profile.deleteMyAccount')}</Text>
                        <Text style={styles.menuItemSub}>Permanently erase account & all data</Text>
                      </View>
                    </View>
                    <ChevronRight size={16} color="#94A3B8" />
                  </TouchableOpacity>
                  <View style={styles.menuDivider} />
                </>
              )}

              {/* Sign Out or Sign In */}
              <TouchableOpacity
                style={styles.menuItem}
                activeOpacity={0.7}
                onPress={isLoggedIn ? handleLogout : () => router.push('/auth?mode=SIGNUP')}
                accessibilityRole="button"
                accessibilityLabel={isLoggedIn ? t('profile.signOutOfAccount') : 'Log In / Sign Up'}
              >
                <View style={styles.menuItemLeft}>
                  <View
                    style={[
                      styles.menuIconBadge,
                      { backgroundColor: isLoggedIn ? '#FEF2F2' : '#EFF6FF' },
                    ]}
                  >
                    <LogOut size={16} color={isLoggedIn ? '#DC2626' : '#0B63E5'} />
                  </View>
                  <View style={styles.menuItemTextCol}>
                    <Text
                      style={[
                        styles.menuItemTitle,
                        { color: isLoggedIn ? '#DC2626' : '#0B63E5' },
                      ]}
                    >
                      {isLoggedIn ? t('profile.signOutOfAccount') : 'Log In / Sign Up'}
                    </Text>
                    <Text style={styles.menuItemSub}>
                      {isLoggedIn ? 'Sign out of current device' : 'Access your trips & benefits'}
                    </Text>
                  </View>
                </View>
                <ChevronRight size={16} color="#94A3B8" />
              </TouchableOpacity>
            </View>
          </View>

          {/* Bottom spacing so bottom navigation bar doesn't obscure Sign Out button */}
          <View style={{ height: 120 }} />
        </View>
      </ScrollView>

      {/* Delete account confirmation modal (placed outside ScrollView for flawless keyboard & focus interaction) */}
      <Modal
        visible={showDeleteModal}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setShowDeleteModal(false);
          setDeletePassword('');
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.deleteOverlay}
        >
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              setShowDeleteModal(false);
              setDeletePassword('');
            }}
          />
          <View style={styles.deleteCard}>
            <Text style={styles.deleteTitle}>{t('profile.deleteAccountTitle')}</Text>
            <Text style={styles.deleteBodyText}>{t('profile.deleteAccountBody')}</Text>
            <Input
              ref={deletePasswordInputRef}
              placeholder={t('profile.currentPassword')}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              value={deletePassword}
              onChangeText={setDeletePassword}
              accessibilityLabel={t('profile.currentPassword')}
              autoFocus
            />
            <View style={styles.deleteBtnRow}>
              <Button
                label={t('common.cancel')}
                variant="secondary"
                style={{ flex: 1 }}
                onPress={() => {
                  setShowDeleteModal(false);
                  setDeletePassword('');
                }}
              />
              <Button
                label={deleting ? t('profile.deletingAccount') : t('profile.deleteForever')}
                variant="destructive"
                style={{ flex: 1 }}
                disabled={deleting || deletePassword.length === 0}
                onPress={handleDeleteAccount}
              />
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* ════════════════════════════════════════════════
          EDIT PROFILE MODAL
          ════════════════════════════════════════════════ */}
      <Sheet
        visible={showEditModal}
        onClose={() => setShowEditModal(false)}
        title={completionPct < 100 ? 'Set Up Your Profile' : t('profile.editProfileTitle')}
        scrollRef={editScrollRef}
        footer={<Button label={t('profile.saveProfileChanges')} onPress={handleSaveProfile} fullWidth />}
      >
        {/* Friendly setup guide notice if profile is not fully set up */}
        {completionPct < 100 && (
          <View style={styles.modalSetupTip}>
            <Sparkles size={18} color="#0B63E5" />
            <Text style={styles.modalSetupTipText}>
              {t('profile.setupCardSubtitle')} ({completedCount}/{completionTotal})
            </Text>
          </View>
        )}

        {/* Profile Photo Selector Section */}
        <View
          style={styles.photoPickerSection}
          onLayout={(e) => {
            fieldOffsetsRef.current.avatar = e.nativeEvent.layout.y;
          }}
        >
          <Text style={styles.inputLabel}>{t('profile.profilePhoto')}</Text>

          {/* Large Preview with Interactive Tap */}
          <TouchableOpacity
            activeOpacity={0.8}
            style={styles.avatarPreviewWrap}
            onPress={pickImageFromDevice}
            disabled={avatarUploading}
            accessibilityRole="button"
            accessibilityLabel={t('profile.avatarPhoto')}
          >
            {editAvatar ? (
              <Image source={{ uri: editAvatar }} style={styles.avatarPreviewImage} />
            ) : (
              <View style={styles.avatarPreviewPlaceholder}>
                <User size={38} color="#94A3B8" strokeWidth={1.8} />
              </View>
            )}
            {avatarUploading ? (
              <View style={styles.avatarUploadingOverlay}>
                <ActivityIndicator color="#FFF" />
              </View>
            ) : (
              <View style={styles.cameraIconBadge}>
                <Camera size={12} color="#FFF" />
              </View>
            )}
          </TouchableOpacity>

          {/* Device Pick & Camera Buttons */}
          <View style={styles.devicePickRow}>
            <TouchableOpacity
              style={styles.devicePickBtn}
              activeOpacity={0.8}
              onPress={pickImageFromDevice}
              disabled={avatarUploading}
              accessibilityRole="button"
              accessibilityLabel={t('profile.fromGallery')}
            >
              <ImageIcon size={15} color="#0066FF" />
              <Text style={styles.devicePickBtnText}>{t('profile.fromGallery')}</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.devicePickBtn}
              activeOpacity={0.8}
              onPress={takePhotoWithCamera}
              disabled={avatarUploading}
              accessibilityRole="button"
              accessibilityLabel={t('profile.takePhoto')}
            >
              <Camera size={15} color="#0066FF" />
              <Text style={styles.devicePickBtnText}>{t('profile.takePhoto')}</Text>
            </TouchableOpacity>

            {!!editAvatar && (
              <TouchableOpacity
                style={[styles.devicePickBtn, { borderColor: '#FECACA' }]}
                activeOpacity={0.8}
                onPress={() => setEditAvatar('')}
                disabled={avatarUploading}
                accessibilityRole="button"
                accessibilityLabel="Remove photo"
              >
                <Trash2 size={15} color="#EF4444" />
                <Text style={[styles.devicePickBtnText, { color: '#EF4444' }]}>Remove</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        <Input label={t('profile.fullName')} value={editName} onChangeText={setEditName} placeholder={t('profile.enterFullName')} />

        {/* Gender Selection Section */}
        <Text style={styles.inputLabel}>{t('profile.gender', 'Gender')}</Text>
        <View style={styles.genderRow}>
          {[
            { label: 'Male', labelKey: 'profile.genderMale' },
            { label: 'Female', labelKey: 'profile.genderFemale' },
            { label: 'Non-Binary', labelKey: 'profile.genderNonBinary' },
            { label: 'Private', labelKey: 'profile.genderPrivate' },
          ].map((g) => {
            const isSelected = editGender === g.label;
            const displayLabel = t(g.labelKey, g.label);
            return (
              <TouchableOpacity
                key={g.label}
                activeOpacity={0.75}
                onPress={() => setEditGender(g.label)}
                style={[
                  styles.genderOptionBtn,
                  isSelected && styles.genderOptionBtnSelected,
                ]}
                accessibilityRole="button"
                accessibilityLabel={displayLabel}
                accessibilityState={{ selected: isSelected }}
              >
                <Text
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.75}
                  style={[
                    styles.genderOptionText,
                    isSelected && styles.genderOptionTextSelected,
                  ]}
                >
                  {displayLabel}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <View onLayout={(e) => { fieldOffsetsRef.current.bio = e.nativeEvent.layout.y; }}>
          <Input
            ref={bioInputRef}
            label={t('profile.bioTagline')}
            value={editBio}
            onChangeText={setEditBio}
            multiline
            placeholder={t('profile.shareTravelMotto')}
            containerStyle={styles.editFieldGap}
          />
        </View>
        <View onLayout={(e) => { fieldOffsetsRef.current.emergency = e.nativeEvent.layout.y; }}>
          <Input
            ref={emergencyInputRef}
            label={t('profile.emergencySosContact')}
            value={editEmergencyPhone}
            onChangeText={handleEmergencyPhoneChange}
            keyboardType="numeric"
            maxLength={10}
            placeholder="10-digit emergency SOS contact"
            hint={editEmergencyPhone.length > 0 && editEmergencyPhone.length < 10 ? `${editEmergencyPhone.length}/10 digits (${10 - editEmergencyPhone.length} more needed)` : undefined}
            error={emergencyPhoneError}
            containerStyle={styles.editFieldGap}
          />
        </View>
        <View onLayout={(e) => { fieldOffsetsRef.current.languages = e.nativeEvent.layout.y; }}>
          <Input
            ref={languagesInputRef}
            label={t('profile.languagesSpoken')}
            value={editLanguages}
            onChangeText={setEditLanguages}
            containerStyle={styles.editFieldGap}
          />
        </View>
        <View onLayout={(e) => { fieldOffsetsRef.current.styles = e.nativeEvent.layout.y; }}>
          <Input
            ref={stylesInputRef}
            label={t('profile.travelAdventureStyles')}
            value={editStyles}
            onChangeText={setEditStyles}
            containerStyle={styles.editFieldGap}
          />
        </View>
      </Sheet>

      {/* ════════════════════════════════════════════════
          SAVED DESTINATIONS BOTTOM SHEET OVERLAY
          ════════════════════════════════════════════════ */}
      {showSavedPlacesModal && (
        <View style={styles.bottomSheetOverlay}>
          <TouchableOpacity
            style={StyleSheet.absoluteFill}
            activeOpacity={1}
            onPress={() => {
              setShowSavedPlacesModal(false);
              setNavbarHidden(false);
            }}
          >
            <View style={{ flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.5)' }} />
          </TouchableOpacity>
          <View style={styles.bottomSheetContent}>
            {/* Header */}
            <View style={styles.bottomSheetHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={{ fontSize: 16 }}>❤️</Text>
                <Text style={styles.bottomSheetTitle}>{t('profile.savedPlacesTitle')}</Text>
              </View>
              <TouchableOpacity
                onPress={() => {
                  setShowSavedPlacesModal(false);
                  setNavbarHidden(false);
                }}
                style={styles.bottomSheetCloseBtn}
                accessibilityRole="button"
                accessibilityLabel={t('common.close')}
              >
                <X size={20} color="#0F172A" />
              </TouchableOpacity>
            </View>

            {/* List */}
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 12, paddingBottom: 32 }}>
              {savedPending ? (
                <ScreenLoading label={t('profile.loadingSavedPlaces')} />
              ) : savedErrored ? (
                <ScreenError
                  title={t('profile.couldNotLoadSaved')}
                  message={t('profile.couldNotLoadSavedMessage')}
                  onRetry={() => void refetchSaved()}
                />
              ) : savedCount === 0 ? (
                <ScreenEmpty title={t('profile.savedPlacesEmptyTitle')} message={t('profile.savedPlacesEmpty')} />
              ) : (
                (savedPlaces ?? []).map((place) => (
                  <View key={place.id} style={styles.savedPlaceCard}>
                    <Image source={{ uri: place.image }} style={styles.savedPlaceImage} />
                    <View style={{ flex: 1, marginLeft: 12 }}>
                      <Text style={styles.savedPlaceName}>{place.name}</Text>
                      <Text style={styles.savedPlaceLocation}>{place.tags}</Text>
                    </View>
                    <TouchableOpacity
                      onPress={() => unsaveDestination.mutate(place.id)}
                      disabled={unsaveDestination.isPending}
                      style={styles.deletePlaceBtn}
                      accessibilityRole="button"
                      accessibilityLabel={t('profile.removeSavedPlace', { name: place.name })}
                    >
                      <Trash2 size={16} color="#DC2626" />
                    </TouchableOpacity>
                  </View>
                ))
              )}
            </ScrollView>
          </View>
        </View>
      )}

      {/* ════════════════════════════════════════════════
          SOS ALERT REACH BOTTOM SHEET OVERLAY
          ════════════════════════════════════════════════ */}
      {showSosReachModal && (
        <View style={styles.bottomSheetOverlay}>
          <TouchableOpacity
            style={StyleSheet.absoluteFill}
            activeOpacity={1}
            onPress={() => {
              setShowSosReachModal(false);
              setNavbarHidden(false);
            }}
          >
            <View style={{ flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.5)' }} />
          </TouchableOpacity>
          <View style={styles.bottomSheetContent}>
            <View style={styles.bottomSheetHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <ShieldAlert size={16} color="#DC2626" />
                <Text style={styles.bottomSheetTitle}>{t('profile.sosReach')}</Text>
              </View>
              <TouchableOpacity
                onPress={() => {
                  setShowSosReachModal(false);
                  setNavbarHidden(false);
                }}
                style={styles.bottomSheetCloseBtn}
                accessibilityRole="button"
                accessibilityLabel={t('common.close')}
              >
                <X size={20} color="#0F172A" />
              </TouchableOpacity>
            </View>

            {/* Said plainly, because the alternative is someone believing
                their trip group was swapped out for strangers. */}
            <Text style={styles.sosReachExplainer}>{t('profile.sosReachExplainer')}</Text>

            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 32 }}>
              {([
                { mode: 'TRIP_GROUP' as const, km: 0 },
                { mode: 'NEARBY' as const, km: 1 },
                { mode: 'NEARBY' as const, km: 2 },
                { mode: 'NEARBY' as const, km: 5 },
                { mode: 'NEARBY' as const, km: 10 },
                { mode: 'NEARBY' as const, km: 25 },
              ]).map((option, idx, arr) => {
                const isSelected =
                  option.mode === 'TRIP_GROUP'
                    ? sosAudienceMode === 'TRIP_GROUP'
                    : sosAudienceMode === 'NEARBY' && sosRadiusKm === option.km;
                const label =
                  option.mode === 'TRIP_GROUP'
                    ? t('profile.sosReachTripGroupValue')
                    : t('profile.sosReachNearbyValue', { km: option.km });
                const sub =
                  option.mode === 'TRIP_GROUP'
                    ? t('profile.sosReachTripGroupSub')
                    : t('profile.sosReachNearbySub');
                return (
                  <View key={`${option.mode}-${option.km}`}>
                    <TouchableOpacity
                      activeOpacity={0.7}
                      style={[styles.langRow, isSelected && { backgroundColor: '#FEF2F2' }]}
                      onPress={() => {
                        setSosAudienceMode(option.mode);
                        if (option.mode === 'NEARBY') setSosRadiusKm(option.km);
                        updateProfile(
                          option.mode === 'NEARBY'
                            ? { sosAudienceMode: 'NEARBY', sosRadiusKm: option.km }
                            : { sosAudienceMode: 'TRIP_GROUP' },
                        );
                        setShowSosReachModal(false);
                        setNavbarHidden(false);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`${label}. ${sub}`}
                      accessibilityState={{ selected: isSelected }}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.langText, isSelected && { color: '#DC2626', fontWeight: '700' }]}>
                          {label}
                        </Text>
                        <Text style={styles.sosReachOptionSub}>{sub}</Text>
                      </View>
                      {isSelected && <Check size={16} color="#DC2626" />}
                    </TouchableOpacity>
                    {idx < arr.length - 1 && <View style={styles.langDivider} />}
                  </View>
                );
              })}
            </ScrollView>
          </View>
        </View>
      )}

      {/* ════════════════════════════════════════════════
          SELECT LANGUAGE BOTTOM SHEET OVERLAY
          ════════════════════════════════════════════════ */}
      {showLanguageModal && (
        <View style={styles.bottomSheetOverlay}>
          <TouchableOpacity
            style={StyleSheet.absoluteFill}
            activeOpacity={1}
            onPress={() => {
              setShowLanguageModal(false);
              setNavbarHidden(false);
            }}
          >
            <View style={{ flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.5)' }} />
          </TouchableOpacity>
          <View style={styles.bottomSheetContent}>
            {/* Header */}
            <View style={styles.bottomSheetHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={{ fontSize: 16 }}>🌐</Text>
                <Text style={styles.bottomSheetTitle}>{t('profile.selectLanguageTitle')}</Text>
              </View>
              <TouchableOpacity
                onPress={() => {
                  setShowLanguageModal(false);
                  setNavbarHidden(false);
                }}
                style={styles.bottomSheetCloseBtn}
                accessibilityRole="button"
                accessibilityLabel={t('common.close')}
              >
                <X size={20} color="#0F172A" />
              </TouchableOpacity>
            </View>

            {/* List */}
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 32 }}>
              {LANGUAGES.map((lang, idx, arr) => {
                const isSelected = currentLanguage.code === lang.code;
                const sub = lang.native !== lang.label ? `(${lang.native})` : '';
                return (
                  <View key={lang.code}>
                    <TouchableOpacity
                      activeOpacity={0.7}
                      style={[styles.langRow, isSelected && { backgroundColor: '#EFF6FF' }]}
                      onPress={() => {
                        updateProfile({ selectedLanguage: lang.label });
                        setShowLanguageModal(false);
                        setNavbarHidden(false);
                        void setAppLanguage(lang.code);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`${lang.label} ${sub}`.trim()}
                      accessibilityState={{ selected: isSelected }}
                    >
                      <Text style={[styles.langText, isSelected && { color: '#0B63E5', fontWeight: '700' }]}>
                        {lang.label} {sub !== '' && <Text style={styles.langSubText}>{sub}</Text>}
                      </Text>
                      {isSelected && <Check size={16} color="#0B63E5" />}
                    </TouchableOpacity>
                    {idx < arr.length - 1 && <View style={styles.langDivider} />}
                  </View>
                );
              })}
            </ScrollView>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screenContainer: {
    flex: 1,
    backgroundColor: '#F8FAFC',
  },
  topBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: '#06152D',
  },
  scrollContent: {
    flexGrow: 1,
    backgroundColor: '#F8FAFC',
  },

  // Hero & Header
  heroWrap: {
    minHeight: 275,
    width: '100%',
    position: 'relative',
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
    paddingBottom: 42,
    overflow: 'hidden',
    backgroundColor: '#010307',
  },
  topRightActionCol: {
    position: 'absolute',
    top: 16,
    right: 16,
    flexDirection: 'column',
    gap: 10,
    zIndex: 10,
    alignItems: 'center',
  },
  topActionBtn: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    borderRadius: MIN_TOUCH_TARGET / 2,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 4,
    elevation: 4,
  },
  topNotifDot: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#FF3B30',
  },
  profileHeaderContent: {
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    paddingTop: 10,
  },
  avatarHaloContainer: {
    position: 'relative',
    marginBottom: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 6,
  },
  // Sized to exactly the avatar circle, nested inside the wider completion
  // ring — the camera badge anchors to this (not the ring's own bounds), so
  // it always sits on the avatar's own edge regardless of ring size.
  avatarInnerWrap: {
    width: 90,
    height: 90,
  },
  avatarBorder: {
    width: 90,
    height: 90,
    borderRadius: 45,
    borderWidth: 3.5,
    borderColor: '#FFFFFF',
    backgroundColor: '#0F2C63',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  avatar: {
    width: 83,
    height: 83,
    borderRadius: 41.5,
  },
  anonymousAvatar: {
    width: 83,
    height: 83,
    borderRadius: 41.5,
    backgroundColor: '#1E3A6E',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarCameraBadge: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#0B63E5',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#FFFFFF',
    elevation: 3,
  },
  nameSection: {
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  userName: {
    fontSize: 22,
    fontWeight: '800',
    color: '#FFFFFF',
    letterSpacing: -0.3,
    textShadowColor: 'rgba(0, 0, 0, 0.85)',
    textShadowOffset: { width: 0, height: 1.5 },
    textShadowRadius: 6,
  },
  userEmailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    marginTop: 4,
    paddingHorizontal: 16,
    maxWidth: 280,
  },
  userEmailText: {
    fontSize: 13,
    fontWeight: '500',
    color: 'rgba(255, 255, 255, 0.85)',
    letterSpacing: -0.1,
  },
  badgeRow: {
    marginTop: 6,
    alignItems: 'center',
  },
  memberBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
    paddingHorizontal: 10,
    paddingVertical: 3.5,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
  },
  memberBadgeText: {
    fontSize: 10.5,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: 0.8,
  },
  userBioTouchable: {
    marginTop: 8,
    maxWidth: '94%',
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  userBio: {
    fontSize: 12,
    color: 'rgba(255, 255, 255, 0.92)',
    textAlign: 'center',
    lineHeight: 16,
    textShadowColor: 'rgba(0, 0, 0, 0.85)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 5,
  },
  userBioEmpty: {
    fontStyle: 'italic',
    color: 'rgba(255, 255, 255, 0.65)',
  },
  guestLoginPromptBtn: {
    marginTop: 14,
    paddingVertical: 8,
    paddingHorizontal: 18,
    borderRadius: 20,
    backgroundColor: '#FFFFFF',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 3,
  },
  guestLoginPromptText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: '#0B63E5',
    letterSpacing: 0.2,
  },

  // Body container (Light Slate)
  bodyContainer: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    marginTop: -22,
    paddingTop: 16,
    paddingBottom: 24,
  },



  // Setup banner
  profileSetupBannerWrap: {
    marginHorizontal: 16,
    marginBottom: 16,
  },
  setupCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    shadowColor: '#0B63E5',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
    gap: 14,
  },
  setupCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  setupCardPercent: {
    fontSize: 16,
    fontWeight: '800',
    color: '#0B63E5',
  },
  setupBannerIconBadge: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#EFF6FF',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  setupBannerTitle: {
    fontSize: 13.5,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 2,
  },
  setupBannerSubtitle: {
    fontSize: 11.5,
    color: '#64748B',
    lineHeight: 15,
  },
  setupProgressTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: '#E2E8F0',
    overflow: 'hidden',
  },
  setupProgressFill: {
    height: '100%',
    borderRadius: 3,
    backgroundColor: '#0B63E5',
  },
  setupChecklist: {
    gap: 2,
  },
  setupChecklistRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 9,
  },
  setupChecklistIconWrap: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#EFF6FF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  setupChecklistLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0F172A',
  },
  setupChecklistHint: {
    fontSize: 11.5,
    color: '#64748B',
    marginTop: 1,
  },

  // Menu Sections
  menuContainer: {
    paddingHorizontal: 16,
  },
  sectionHeader: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#64748B',
    marginTop: 20,
    marginBottom: 8,
    marginLeft: 4,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  menuCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 8,
    elevation: 2,
    overflow: 'hidden',
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 13,
    paddingHorizontal: 16,
  },
  detailItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  menuItemLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 12,
    marginRight: 10,
  },
  menuIconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuItemTextCol: {
    flex: 1,
  },
  menuItemTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#0F172A',
    letterSpacing: -0.1,
  },
  menuItemSub: {
    fontSize: 11.5,
    color: '#64748B',
    marginTop: 2,
  },
  detailLabel: {
    fontSize: 11,
    fontWeight: '700',
    color: '#64748B',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  detailValue: {
    fontSize: 13.5,
    fontWeight: '600',
    color: '#0F172A',
    marginTop: 2,
  },
  menuDivider: {
    height: 1,
    backgroundColor: '#F1F5F9',
    marginLeft: 64,
  },

  // Switches
  switchTrack: {
    width: 44,
    height: 24,
    borderRadius: 12,
    padding: 2,
    justifyContent: 'center',
  },
  switchThumb: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#FFF',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.15,
    shadowRadius: 2,
    elevation: 1,
  },
  switchThumbOn: {
    alignSelf: 'flex-end',
  },
  switchThumbOff: {
    alignSelf: 'flex-start',
  },
  pushCategoryGroup: {
    paddingLeft: 64,
    paddingRight: 16,
    paddingBottom: 8,
    gap: 2,
    backgroundColor: '#F8FAFC',
  },
  pushCategoryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 7,
  },
  pushCategoryLabel: {
    color: '#475569',
    fontSize: 12.5,
    fontWeight: '500',
  },

  // Edit Modal form styles
  inputLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: C.textMuted,
    marginTop: 10,
    marginBottom: 4,
  },
  editFieldGap: {
    marginTop: 10,
  },
  saveModalBtnSpacing: {
    marginTop: 20,
  },
  photoPickerSection: {
    marginBottom: 16,
    alignItems: 'center',
    width: '100%',
  },
  genderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginVertical: 8,
    width: '100%',
  },
  genderOptionBtn: {
    flex: 1,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F8FAFC',
    borderWidth: 1.2,
    borderColor: '#E2E8F0',
    paddingHorizontal: 2,
  },
  genderOptionBtnSelected: {
    backgroundColor: '#0B63E5',
    borderColor: '#0B63E5',
    shadowColor: '#0B63E5',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
    elevation: 2,
  },
  genderOptionText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
    textAlign: 'center',
  },
  genderOptionTextSelected: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
  avatarPreviewWrap: {
    position: 'relative',
    marginVertical: 8,
  },
  avatarPreviewImage: {
    width: 80,
    height: 80,
    borderRadius: 40,
    borderWidth: 2.5,
    borderColor: '#0B63E5',
  },
  cameraIconBadge: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: '#0B63E5',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: '#FFF',
  },
  avatarUploadingOverlay: {
    ...StyleSheet.absoluteFill,
    borderRadius: 40,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  devicePickRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 6,
    width: '100%',
  },
  devicePickBtn: {
    flex: 1,
    height: MIN_TOUCH_TARGET,
    borderRadius: 12,
    backgroundColor: 'rgba(11, 99, 229, 0.08)',
    borderWidth: 1,
    borderColor: 'rgba(11, 99, 229, 0.25)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  devicePickBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#0B63E5',
  },
  avatarPreviewPlaceholder: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#F1F5F9',
    borderWidth: 2,
    borderColor: '#CBD5E1',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalSetupTip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 14,
    paddingVertical: 10,
    paddingHorizontal: 14,
    gap: 10,
    marginBottom: 16,
  },
  modalSetupTipText: {
    flex: 1,
    fontSize: 12.5,
    color: '#1E40AF',
    fontWeight: '500',
    lineHeight: 18,
  },

  // Bottom Sheets
  bottomSheetOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'flex-end',
    zIndex: 99999,
  },
  bottomSheetContent: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 40,
    maxHeight: '75%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.1,
    shadowRadius: 16,
    elevation: 12,
  },
  bottomSheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 20,
  },
  bottomSheetTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#0F172A',
  },
  bottomSheetCloseBtn: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    borderRadius: MIN_TOUCH_TARGET / 2,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  savedPlaceCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
  },
  savedPlaceImage: {
    width: 56,
    height: 56,
    borderRadius: 10,
  },
  savedPlaceName: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
  },
  savedPlaceLocation: {
    fontSize: 12,
    color: '#64748B',
    marginTop: 4,
  },
  deletePlaceBtn: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    borderRadius: MIN_TOUCH_TARGET / 2,
    backgroundColor: '#FEE2E2',
    alignItems: 'center',
    justifyContent: 'center',
  },
  langRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 12,
  },
  langText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#0F172A',
  },
  sosReachExplainer: {
    fontSize: 12.5,
    color: '#64748B',
    lineHeight: 18,
    paddingHorizontal: 4,
    paddingBottom: 10,
  },
  sosReachOptionSub: {
    fontSize: 12,
    color: '#64748B',
    marginTop: 2,
  },
  langSubText: {
    fontSize: 13,
    color: '#64748B',
    fontWeight: 'normal',
  },
  langDivider: {
    height: 1,
    backgroundColor: '#F1F5F9',
    marginHorizontal: 16,
  },

  // Delete modal
  deleteOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.65)',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  deleteCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 22,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.15,
    shadowRadius: 20,
    elevation: 8,
  },
  deleteTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#0F172A',
  },
  deleteBodyText: {
    fontSize: 13,
    color: '#64748B',
    lineHeight: 19,
  },
  deleteBtnRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 6,
  },
});

// ─── Website header (≥768px) ────────────────────────────────────────
const webProfile = StyleSheet.create({
  heroWrap: {
    minHeight: 300,
    paddingHorizontal: 56,
    paddingBottom: 64,
    alignItems: 'stretch',
  },
  profileHeaderContent: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: 40,
    maxWidth: 860,
    alignSelf: 'center',
  },
  avatarHaloContainer: {
    marginBottom: 0,
    marginHorizontal: 18,
    transform: [{ scale: 1.35 }],
  },
  nameSection: {
    flex: 1,
    width: 'auto',
    alignItems: 'flex-start',
  },
  nameRow: {
    justifyContent: 'flex-start',
  },
  userName: {
    fontSize: 40,
    lineHeight: 46,
    fontWeight: '600',
    letterSpacing: -0.8,
  },
  userEmailRow: {
    justifyContent: 'flex-start',
    paddingHorizontal: 0,
    maxWidth: 560,
    marginTop: 8,
  },
  userBioTouchable: {
    alignItems: 'flex-start',
    paddingHorizontal: 0,
    maxWidth: '100%',
    marginTop: 12,
  },
  userBio: {
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'left',
  },
  guestLoginPromptBtn: {
    alignSelf: 'flex-start',
    marginTop: 18,
    paddingVertical: 10,
    paddingHorizontal: 22,
  },
  bodyContainer: {
    paddingTop: 28,
  },
  menuContainer: {
    paddingHorizontal: 40,
  },
});

export default React.memo(ProfileScreen);

export function ErrorBoundary(props: ErrorBoundaryProps) {
  return <RouteErrorFallback {...props} label="Profile" />;
}
