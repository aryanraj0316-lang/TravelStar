import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { eventBus } from '@/services/event-bus';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import CircleCheck from 'lucide-react-native/icons/circle-check';
import ArrowLeft from 'lucide-react-native/icons/arrow-left';
import { useKeyboardLift, useScrollToFocused } from '@/lib/useKeyboardAwareSheet';
import Clock from 'lucide-react-native/icons/clock';
import ShieldAlert from 'lucide-react-native/icons/shield-alert';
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
import { formatINR } from '@/lib/money';

export default function TravelGuideScreen() {
  const { isLoggedIn, profile } = useApp();
  return <GuideWorkspace key={isLoggedIn ? profile.id : 'guest'} />;
}
function GuideWorkspace() {
  const { isLoggedIn, profile } = useApp();
  const router = useRouter(),
    insets = useSafeAreaInsets(),
    { t } = useTranslation();
  const revision = useIdentityRevision();
  const { keyboardHeight, lift, onBackdropLayout } = useKeyboardLift();
  const { scrollRef, contentRef, field: keyboardField } = useScrollToFocused(keyboardHeight);
  const [guide, setGuide] = useState<GuideProfile | null>(null);
  const [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const [tab, setTab] = useState<'proposals' | 'profile'>('profile');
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
  const status = guide?.archivedAt
    ? { label: 'Archived', color: '#475569', background: '#f1f5f9', border: '#cbd5e1', Icon: ShieldAlert }
    : ready
      ? { label: 'Verified', color: '#166534', background: '#f0fdf4', border: '#86efac', Icon: CircleCheck }
      : guide?.verifiedStatus === 'REJECTED'
        ? { label: 'Changes required', color: '#9f1239', background: '#fff1f2', border: '#fda4af', Icon: ShieldAlert }
        : guide?.identitySubmittedAt
          ? { label: 'Pending review', color: '#92400e', background: '#fffbeb', border: '#fcd34d', Icon: Clock }
          : { label: 'Unverified', color: '#475569', background: '#f1f5f9', border: '#cbd5e1', Icon: ShieldAlert };
  const StatusIcon = status.Icon;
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
      {...keyboardField(key)}
      label={label}
      value={fields[key]}
      onChangeText={(value) => setFields((old) => ({ ...old, [key]: value }))}
      editable={!saving}
      keyboardType={numeric ? 'numeric' : 'default'}
      labelStyle={s.fieldLabel}
      containerStyle={s.field}
    />
  );
  return (
    <View style={[s.page, { paddingBottom: lift }]} onLayout={onBackdropLayout}>
      <ScrollView ref={scrollRef} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
        <View
          ref={contentRef}
          collapsable={false}
          style={[s.content, { paddingTop: Math.max(insets.top, 20), paddingBottom: insets.bottom + 40 }]}
        >
          <View style={s.toolbar}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Go back"
              onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
              style={s.back}
            >
              <ArrowLeft size={20} color="#334155" />
            </Pressable>
            <Button
              size="sm"
              variant="ghost"
              label="Refresh"
              onPress={() => void load()}
              disabled={loading || saving}
            />
          </View>
          <View style={s.header}>
            <View style={s.titleRow}>
              <Text style={s.title}>My guide profile</Text>
              {isLoggedIn && !loading && !error ? (
                <View
                  accessibilityLabel={`Guide verification status: ${status.label}`}
                  accessibilityLiveRegion="polite"
                  style={[s.badge, !ready && { backgroundColor: status.background, borderColor: status.border }]}
                >
                  <StatusIcon size={ready ? 20 : 15} color={status.color} />
                  <Text style={[s.badgeText, { color: status.color }]}>{status.label}</Text>
                </View>
              ) : null}
            </View>
            <Text style={s.subtitle}>Your guide record, verification and organizer proposals.</Text>
            <View style={s.toolbar}>
              <Text style={s.accountName}>{isLoggedIn ? profile.name : 'Guide registration'}</Text>
              <View style={s.row}>
                <Button size="sm" variant="ghost" label="Explore trips" onPress={() => router.push('/')} />
                <Button size="sm" variant="ghost" label="Create a trip" onPress={() => router.push('/(tabs)/create')} />
              </View>
            </View>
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
                <View style={[s.status, { backgroundColor: status.background, borderLeftColor: status.color }]}>
                  <View style={s.statusTitle}>
                    <StatusIcon size={17} color={status.color} />
                    <Text style={[s.heading, { color: status.color }]}>
                      {guide.archivedAt
                        ? 'Guide listing archived'
                        : ready
                          ? 'Admin verification complete'
                          : guide.verifiedStatus === 'REJECTED'
                            ? 'Application needs changes'
                            : identityRequired
                              ? 'Identity verification required'
                              : 'Awaiting admin verification'}
                    </Text>
                  </View>
                  <Text style={s.body}>
                    {guide.archivedAt
                      ? 'New guide proposals are paused. Contact the admin to restore your listing.'
                      : ready
                        ? 'Guide access is active. Review organizer proposals or update your profile and rates below.'
                        : guide.licenseNumber && guide.licenseReviewStatus === 'APPROVED'
                          ? 'Licence approved. Identity and guide approval are still pending.'
                          : 'Organizer proposals unlock after admin approval. You can still book and create trips.'}
                  </Text>
                  {guide.demoVisibility?.demoMode ? (
                    <Text style={s.note}>
                      Demo listing: visible only to the admin and selected users. Approval keeps this restriction.
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {guide && ready ? (
                <View style={s.rateSummary}>
                  <View style={s.rateCell}>
                    <Text style={s.fieldLabel}>Hourly rate</Text>
                    <Text style={s.rateValue}>
                      {formatINR(guide.hourlyRate)}
                      <Text style={s.rateUnit}> / hour</Text>
                    </Text>
                  </View>
                  <View style={[s.rateCell, s.rateDivider]}>
                    <Text style={s.fieldLabel}>Daily rate</Text>
                    <Text style={s.rateValue}>
                      {formatINR(guide.dailyRate)}
                      <Text style={s.rateUnit}> / day</Text>
                    </Text>
                  </View>
                  <Button size="sm" variant="ghost" label="Edit rates" onPress={() => setTab('profile')} />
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
                    <GuideAssignments inputProps={keyboardField('proposal-rate')} />
                    <PreviousGuideBookings />
                  </View>
                ) : (
                  <Text style={s.body}>Complete your profile verification to receive organizer proposals.</Text>
                )
              ) : (
                <View style={s.card}>
                  <View style={s.documentHeader}>
                    <Text style={s.eyebrow}>GUIDE PROFILE RECORD</Text>
                    <Text style={s.heading}>{guide ? 'Profile and verification' : 'Create your guide profile'}</Text>
                    <Text style={s.note}>
                      Edit the fields below. Your name and public photo come from your account profile.
                    </Text>
                  </View>
                  <View style={s.section}>
                    <View style={s.sectionTitle}>
                      <Text style={s.sectionNumber}>01</Text>
                      <Text style={s.heading}>Professional details</Text>
                    </View>
                    <View style={s.fieldGrid}>
                      {field('experience', t('travelGuide.profileExperienceLabel', 'Experience (years)'), true)}
                      {field('languages', t('travelGuide.profileLanguagesLabel', 'Languages spoken'))}
                    </View>
                    <Text style={s.note}>Separate multiple languages with commas.</Text>
                    <GuidePlacesPicker
                      inputProps={keyboardField('places')}
                      compact
                      value={fields.places}
                      onChange={(places) => setFields((old) => ({ ...old, places }))}
                    />
                    {!guide ? (
                      <>
                        {field('license', t('travelGuide.applyLicenseNumber'))}
                        <Text style={s.note}>
                          Optional. Any supplied professional licence needs a separate admin review.
                        </Text>
                      </>
                    ) : (
                      <View style={s.recordRow}>
                        <Text style={s.fieldLabel}>Professional licence</Text>
                        <Text style={s.recordValue}>{guide.licenseNumber ?? 'Not provided (optional)'}</Text>
                      </View>
                    )}
                  </View>
                  <View style={s.section}>
                    <View style={s.sectionTitle}>
                      <Text style={s.sectionNumber}>02</Text>
                      <Text style={s.heading}>Service rates</Text>
                    </View>
                    <Text style={s.note}>
                      {ready
                        ? 'Your active default rates. Edit and save below.'
                        : 'Proposed default rates. Guide work becomes available after admin verification.'}
                    </Text>
                    <View style={s.fieldGrid}>
                      {field('hourly', t('travelGuide.applyHourlyRate'), true)}
                      {field('daily', t('travelGuide.applyDailyRate'), true)}
                    </View>
                    <Text style={s.note}>INR. A custom proposal rate applies only to that trip.</Text>
                  </View>
                  {!guide ? (
                    <GuideIdentityForm
                      inputProps={keyboardField('identity')}
                      compact
                      value={identity}
                      onChange={setIdentity}
                      disabled={saving}
                    />
                  ) : null}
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
                    size="sm"
                    style={s.saveButton}
                    label={guide ? 'Save guide profile' : 'Submit for admin verification'}
                    loading={saving}
                    onPress={() => void submit()}
                  />
                  {guide ? (
                    <>
                      <View style={s.section}>
                        <View style={s.sectionTitle}>
                          <Text style={s.sectionNumber}>03</Text>
                          <Text style={s.heading}>Identity verification</Text>
                        </View>
                        <View style={s.recordRow}>
                          <Text style={s.fieldLabel}>Review status</Text>
                          <Text style={[s.recordValue, { color: status.color }]}>{status.label}</Text>
                        </View>
                        <Text style={s.body}>
                          Replacing identity documents starts a new admin review and pauses new guide work.
                        </Text>
                        {identityRequired || replacing ? (
                          <>
                            <GuideIdentityForm
                              inputProps={keyboardField('identity')}
                              compact
                              value={identity}
                              onChange={setIdentity}
                              disabled={saving}
                            />
                            <Button
                              size="sm"
                              label="Submit identity documents"
                              loading={saving}
                              onPress={() => void replaceIdentity()}
                            />
                            {replacing ? (
                              <Button
                                size="sm"
                                variant="ghost"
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
                            size="sm"
                            variant="secondary"
                            style={s.saveButton}
                            label={
                              guide.verifiedStatus === 'REJECTED'
                                ? 'Submit replacement documents'
                                : 'Replace identity documents'
                            }
                            onPress={() => setReplacing(true)}
                          />
                        )}
                      </View>
                    </>
                  ) : null}
                </View>
              )}
            </>
          )}
        </View>
      </ScrollView>
    </View>
  );
}
const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#f4f6fa' },
  content: { padding: 16, gap: 12, width: '100%', maxWidth: 920, alignSelf: 'center' },
  toolbar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 4 },
  back: {
    height: 44,
    width: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  header: { gap: 6 },
  titleRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  title: { fontSize: 22, fontWeight: '800', color: '#0f172a' },
  subtitle: { fontSize: 13, color: '#64748b', lineHeight: 19 },
  accountName: { fontSize: 14, fontWeight: '600', color: '#334155', flexShrink: 1 },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 0,
  },
  badgeText: { fontSize: 12, fontWeight: '700' },
  row: { flexDirection: 'row', gap: 4, alignItems: 'center', flexWrap: 'wrap' },
  tabs: { flexDirection: 'row', gap: 6, alignItems: 'stretch' },
  validation: { padding: 12, gap: 6, borderRadius: 8, backgroundColor: '#fff1f2' },
  validationText: { color: '#9f1239', fontSize: 13, lineHeight: 19 },
  link: { fontSize: 13, color: '#2563eb' },
  status: { padding: 12, gap: 5, borderLeftWidth: 3, borderRadius: 8 },
  statusTitle: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  heading: { fontSize: 14, fontWeight: '700', color: '#172554', flexShrink: 1 },
  body: { fontSize: 13, color: '#475569', lineHeight: 19 },
  note: { fontSize: 12, color: '#64748b', lineHeight: 18 },
  card: {
    backgroundColor: '#fff',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#dbe2ec',
    overflow: 'hidden',
    gap: 12,
    paddingBottom: 16,
  },
  documentHeader: {
    padding: 16,
    gap: 5,
    backgroundColor: '#f8fafc',
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
  },
  eyebrow: { fontSize: 12, letterSpacing: 1, fontWeight: '600', color: '#64748b' },
  section: { paddingHorizontal: 16, paddingVertical: 10, gap: 10, borderBottomWidth: 1, borderBottomColor: '#eef2f6' },
  sectionTitle: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sectionNumber: { fontSize: 12, fontWeight: '700', color: '#64748b', minWidth: 22 },
  fieldGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  field: { flexGrow: 1, flexBasis: 140, minWidth: 0 },
  fieldLabel: { fontSize: 12, color: '#64748b', fontWeight: '600' },
  recordRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, paddingVertical: 5 },
  recordValue: { fontSize: 13, color: '#334155', fontWeight: '600', flexShrink: 1 },
  saveButton: { alignSelf: 'flex-start', marginHorizontal: 16 },
  rateSummary: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#dbe2ec',
    borderRadius: 8,
    padding: 12,
    gap: 10,
  },
  rateCell: { flex: 1, minWidth: 100, gap: 4 },
  rateDivider: { borderLeftWidth: 1, borderLeftColor: '#e2e8f0', paddingLeft: 12 },
  rateValue: { fontSize: 17, fontWeight: '700', color: '#172554' },
  rateUnit: { fontSize: 12, fontWeight: '400', color: '#64748b' },
  tab: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    justifyContent: 'center',
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#dbe2ec',
    backgroundColor: '#fff',
  },
  selected: { backgroundColor: '#dbeafe', borderColor: '#93b4eb' },
});
