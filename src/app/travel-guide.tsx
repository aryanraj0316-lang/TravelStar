import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { eventBus } from '@/services/event-bus';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Button, Input, ScreenEmpty, ScreenError, ScreenLoading } from '@/components/ui';
import { useApp } from '@/store/AppContext';
import { apiService, ApiError } from '@/services/api';
import type { GuideProfile } from '@/types/api';
import { GuideAssignments } from '@/components/guide/GuideAssignments';
import { PreviousGuideBookings } from '@/components/guide/PreviousGuideBookings';
import { GuidePlacesPicker } from '@/components/guide/GuidePlacesPicker';
import { GuideIdentityForm, emptyGuideIdentity, identitySubmission } from '@/components/guide/GuideIdentityForm';
import { useIdentityRevision } from '@/hooks/useIdentityRevision';
import { errorToastMessage, toast } from '@/lib/feedback';
import { GuideFormValidationError, guideIdentityIssues, guideProfileIssues } from '@/lib/guide-form-validation';

export default function TravelGuideScreen() {
  const { isLoggedIn, profile } = useApp();
  return <GuideWorkspace key={isLoggedIn ? profile.id : 'guest'} />;
}
function GuideWorkspace() {
  const { isLoggedIn } = useApp();
  const router = useRouter(),
    insets = useSafeAreaInsets(),
    { t } = useTranslation();
  const revision = useIdentityRevision();
  const [guide, setGuide] = useState<GuideProfile | null>(null);
  const [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const [tab, setTab] = useState<'proposals' | 'profile'>('proposals');
  const [replacing, setReplacing] = useState(false),
    [saving, setSaving] = useState(false);
  const [identity, setIdentity] = useState(emptyGuideIdentity);
  const [validationIssues, setValidationIssues] = useState<string[]>([]);
  const [fields, setFields] = useState({
    license: '',
    experience: '',
    places: '',
    languages: '',
    hourly: '',
    daily: '',
  });
  const loaded = useRef(false),
    currentGuideId = useRef<string | null>(null);
  const putGuide = useCallback((value: GuideProfile | null) => {
    loaded.current = true;
    currentGuideId.current = value?.id ?? null;
    setGuide(value);
    if (value)
      setFields({
        license: value.licenseNumber ?? '',
        experience: String(value.experienceYears),
        places: value.expertisePlaces.join(', '),
        languages: value.languagesSpoken.join(', '),
        hourly: String(value.hourlyRate),
        daily: String(value.dailyRate),
      });
  }, []);
  const load = useCallback(async () => {
    if (!isLoggedIn) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      putGuide(await apiService.getMyGuideProfile());
      setError('');
    } catch (e) {
      if (e instanceof ApiError && e.statusCode === 404) {
        putGuide(null);
        setError('');
      } else setError(errorToastMessage(e, 'Could not load your guide profile.'));
    } finally {
      setLoading(false);
    }
  }, [isLoggedIn, putGuide]);
  const refreshStatus = useCallback(async () => {
    if (!isLoggedIn || !loaded.current) return;
    try {
      const saved = await apiService.getMyGuideProfile();
      if ((saved?.id ?? null) !== currentGuideId.current) putGuide(saved);
      else setGuide(saved);
    } catch (e) {
      if (e instanceof ApiError && e.statusCode === 404) putGuide(null);
    }
  }, [isLoggedIn, putGuide]);
  useFocusEffect(
    useCallback(() => {
      let active = true;
      void Promise.resolve().then(() => {
        if (active) return loaded.current ? refreshStatus() : load();
      });
      const subscription = AppState.addEventListener('change', (state) => {
        if (state === 'active') void refreshStatus();
      });
      const timer = setInterval(() => {
        if (AppState.currentState === 'active') void refreshStatus();
      }, 15_000);
      return () => {
        active = false;
        clearInterval(timer);
        subscription.remove();
      };
    }, [load, refreshStatus]),
  );
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) return refreshStatus();
    });
    return () => {
      active = false;
    };
  }, [revision, refreshStatus]);
  useEffect(
    () =>
      eventBus.on('demoVisibilityChanged', () => {
        void refreshStatus();
      }),
    [refreshStatus],
  );
  const ready =
    guide?.verifiedStatus === 'VERIFIED' &&
    !!guide.identitySubmittedAt &&
    (!guide.licenseNumber || guide.licenseReviewStatus === 'APPROVED');
  const identityRequired = !!guide && !guide.identitySubmittedAt;
  const submit = async () => {
    const issues = [...guideProfileIssues(fields, !guide), ...(!guide ? guideIdentityIssues(identity) : [])];
    setValidationIssues(issues);
    if (issues.length) {
      toast(issues[0], 'error');
      return;
    }
    const details = {
      experienceYears: Number(fields.experience),
      expertisePlaces: fields.places
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
      languagesSpoken: fields.languages
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
      hourlyRate: Number(fields.hourly),
      dailyRate: Number(fields.daily),
    };
    setSaving(true);
    try {
      const value = guide
        ? await apiService.updateMyGuideProfile(details)
        : await apiService.applyGuideProfile({
            ...details,
            ...(fields.license.trim() ? { licenseNumber: fields.license.trim() } : {}),
            identity: identitySubmission(identity),
          });
      if (!value) throw new Error('No profile returned.');
      putGuide(value);
      setIdentity(emptyGuideIdentity());
      toast(guide ? 'Guide profile saved.' : 'Application submitted for admin verification.', 'success');
    } catch (e) {
      const issues =
        e instanceof GuideFormValidationError
          ? e.issues
          : [errorToastMessage(e, 'The server could not save your guide profile. Please try again.')];
      setValidationIssues(issues);
      toast(issues[0], 'error');
    } finally {
      setSaving(false);
    }
  };
  const replaceIdentity = async () => {
    const issues = guideIdentityIssues(identity);
    setValidationIssues(issues);
    if (issues.length) {
      toast(issues[0], 'error');
      return;
    }
    setSaving(true);
    try {
      await apiService.submitGuideIdentity(identitySubmission(identity));
      setIdentity(emptyGuideIdentity());
      setReplacing(false);
      await load();
      toast('Documents submitted. Admin verification is required again.', 'success');
    } catch (e) {
      const issues =
        e instanceof GuideFormValidationError
          ? e.issues
          : [errorToastMessage(e, 'Your documents could not be submitted. Please try again.')];
      setValidationIssues(issues);
      toast(issues[0], 'error');
    } finally {
      setSaving(false);
    }
  };
  const field = (key: keyof typeof fields, label: string, numeric = false) => (
    <Input
      label={label}
      value={fields[key]}
      onChangeText={(value) => setFields((old) => ({ ...old, [key]: value }))}
      editable={!saving}
      keyboardType={numeric ? 'numeric' : 'default'}
    />
  );
  return (
    <View style={s.page}>
      <ScrollView
        contentContainerStyle={[s.content, { paddingTop: Math.max(insets.top, 20), paddingBottom: insets.bottom + 40 }]}
      >
        <View style={s.row}>
          <Pressable
            accessibilityRole="button"
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          >
            <Text style={s.link}>Back</Text>
          </Pressable>
          <Button label="Refresh" onPress={() => void load()} disabled={loading || saving} />
        </View>
        <Text style={s.title}>My guide profile</Text>
        <Text style={s.subtitle}>
          Manage your profile and respond to organizer proposals. You can still book and create trips using this same
          account.
        </Text>
        <View style={s.row}>
          <Button label="Explore trips" onPress={() => router.push('/')} />
          <Button label="Create a trip" onPress={() => router.push('/(tabs)/create')} />
        </View>
        {!isLoggedIn ? (
          <ScreenEmpty
            title="Sign in to create a guide profile"
            actionLabel="Sign in"
            onAction={() => router.push('/auth')}
          />
        ) : loading ? (
          <ScreenLoading />
        ) : error ? (
          <ScreenError title="Guide profile unavailable" message={error} onRetry={() => void load()} />
        ) : (
          <>
            {guide ? (
              <View style={s.status}>
                <Text style={s.heading}>
                  {guide.archivedAt
                    ? 'Guide listing archived'
                    : ready
                      ? 'Verified guide'
                      : guide.verifiedStatus === 'REJECTED'
                        ? 'Application needs changes'
                        : 'Awaiting admin verification'}
                </Text>
                <Text style={s.body}>
                  {guide.archivedAt
                    ? 'Contact the admin to restore new guide proposals. Your history is retained.'
                    : ready
                      ? 'Organizers can send you trip proposals. Accept, reject, chat, or propose your own rate.'
                      : guide.licenseNumber && guide.licenseReviewStatus === 'APPROVED'
                        ? 'Your professional licence is approved. Your guide application still needs separate identity and guide approval.'
                        : 'Guide proposals unlock after admin approval. Your normal traveller and organizer options remain available.'}
                </Text>
                {guide.demoVisibility?.demoMode ? (
                  <Text style={s.body}>
                    Demo visibility: only the admin and selected users can discover this guide listing. Approval does
                    not make it public. Your own guide profile remains accessible here.
                  </Text>
                ) : ready ? (
                  <Text style={s.body}>Public listing: approved guides can be discovered by eligible organizers.</Text>
                ) : null}
              </View>
            ) : null}
            {guide ? (
              <View style={s.tabs}>
                {(['proposals', 'profile'] as const).map((value) => (
                  <Pressable
                    key={value}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: tab === value }}
                    onPress={() => setTab(value)}
                    style={[s.tab, tab === value && s.selected]}
                  >
                    <Text style={[s.heading, { textAlign: 'center', fontSize: 14 }]}>
                      {value === 'proposals' ? 'Organizer proposals' : 'Profile and verification'}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            {guide && tab === 'proposals' ? (
              ready && !guide.archivedAt ? (
                <View style={{ gap: 16 }}>
                  <GuideAssignments />
                  <PreviousGuideBookings />
                </View>
              ) : (
                <Text style={s.body}>Complete your profile verification to receive organizer proposals.</Text>
              )
            ) : (
              <View style={s.card}>
                <Text style={s.heading}>{guide ? 'Your guide details' : 'Create your guide profile'}</Text>
                <Text style={s.body}>Your public name and profile photo come from your normal user profile.</Text>
                {!guide ? (
                  <>
                    {field('license', t('travelGuide.applyLicenseNumber'))}
                    <Text style={s.body}>
                      Professional guide licence is optional. If supplied, it needs admin review.
                    </Text>
                  </>
                ) : (
                  <Text style={s.body}>Licence: {guide.licenseNumber ?? 'Not provided (optional)'}</Text>
                )}
                {field('experience', t('travelGuide.applyExperienceYears'), true)}
                <GuidePlacesPicker
                  value={fields.places}
                  onChange={(places) => setFields((old) => ({ ...old, places }))}
                />
                {field('languages', t('travelGuide.applyLanguagesSpoken'))}
                {field('hourly', t('travelGuide.applyHourlyRate'), true)}
                {field('daily', t('travelGuide.applyDailyRate'), true)}
                <Text style={s.body}>
                  Profile rates are your default rates. A custom proposal rate applies only to that trip.
                </Text>
                {!guide ? <GuideIdentityForm value={identity} onChange={setIdentity} disabled={saving} /> : null}
                {validationIssues.length ? (
                  <View accessibilityRole="alert" style={s.validation}>
                    <Text style={s.heading}>Please complete the following</Text>
                    {validationIssues.map((issue) => (
                      <Text key={issue} style={s.validationText}>
                        {issue}
                      </Text>
                    ))}
                  </View>
                ) : null}
                <Button
                  label={guide ? 'Save guide profile' : 'Submit for admin verification'}
                  loading={saving}
                  onPress={() => void submit()}
                />
                {guide ? (
                  <>
                    <Text style={s.heading}>Identity verification</Text>
                    <Text style={s.body}>
                      Replacing identity documents starts a new admin review and pauses new guide work.
                    </Text>
                    {identityRequired || replacing ? (
                      <>
                        <GuideIdentityForm value={identity} onChange={setIdentity} disabled={saving} />
                        <Button
                          label="Submit identity documents"
                          loading={saving}
                          onPress={() => void replaceIdentity()}
                        />
                        {replacing ? (
                          <Button
                            label="Cancel replacement"
                            onPress={() => {
                              setReplacing(false);
                              setIdentity(emptyGuideIdentity());
                            }}
                            disabled={saving}
                          />
                        ) : null}
                      </>
                    ) : (
                      <Button
                        label={
                          guide.verifiedStatus === 'REJECTED'
                            ? 'Submit replacement documents'
                            : 'Replace identity documents'
                        }
                        onPress={() => setReplacing(true)}
                      />
                    )}
                  </>
                ) : null}
              </View>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}
const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#f4f6fa' },
  content: { padding: 24, gap: 20, width: '100%', maxWidth: 1040, alignSelf: 'center' },
  title: { fontSize: 30, fontWeight: '800', color: '#0f172a' },
  subtitle: { fontSize: 15, color: '#64748b', lineHeight: 23 },
  row: { flexDirection: 'row', gap: 12, alignItems: 'center', flexWrap: 'wrap' },
  tabs: { flexDirection: 'row', gap: 8, alignItems: 'stretch' },
  validation: { padding: 14, gap: 8, borderRadius: 10, backgroundColor: '#fff1f2' },
  validationText: { color: '#9f1239', lineHeight: 21 },
  link: { fontSize: 15, color: '#2563eb', padding: 10 },
  status: { padding: 20, gap: 8, backgroundColor: '#eaf0f8', borderRadius: 14 },
  heading: { fontSize: 16, fontWeight: '700', color: '#172554' },
  body: { color: '#475569', lineHeight: 22 },
  card: { backgroundColor: '#fff', padding: 22, gap: 16, borderRadius: 16, borderWidth: 1, borderColor: '#e2e8f0' },
  tab: {
    flex: 1,
    minWidth: 0,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#dbe2ec',
    backgroundColor: '#fff',
  },
  selected: { backgroundColor: '#dbeafe', borderColor: '#93b4eb' },
});
