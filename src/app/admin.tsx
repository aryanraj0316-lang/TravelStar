import { QueryClient, QueryClientProvider, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import React, { useEffect, useState } from 'react';
import { Button, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { Briefcase, ChevronRight, Compass, LayoutDashboard, Map, Users, Wallet } from 'lucide-react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ScreenEmpty, ScreenError, ScreenLoading } from '@/components/ui/ScreenState';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';
import { TrendingDestinationsEditor } from '@/components/admin/TrendingDestinationsEditor';
import { formatINR } from '@/lib/money';
import { ApiError, apiService, type PaymentAdminFilter, type PaymentAdminRow } from '@/services/api';

const sections = { management: 'Management', users: 'Users', organizers: 'Organizers', trips: 'Trips', guides: 'Guide listings', destinations: 'Trending destinations', payments: 'Payments' } as const;
type Section = keyof typeof sections;
const filters: Record<PaymentAdminFilter, string> = {
  ALL: 'All', NEW: 'New payments', OPEN_PAYOUTS: 'Payout due', SENT: 'Sent', RECEIVED: 'Receipt confirmed', REFUNDED: 'Refunds', UNCAPTURED: 'Uncaptured',
};
const money = (amount: string | null) => formatINR(amount, { showPaise: true });
const display = (code: string) => code.toLowerCase().replaceAll('_', ' ');
const date = (value: string | null) => value ? new Date(value).toLocaleString('en-IN') : '—';

const payoutColors = {
  due: { ink: '#854d0e', fill: '#fef3c7', accent: '#d97706' },
  claimed: { ink: '#4338a0', fill: '#eeebff', accent: '#7863cd' },
  sent: { ink: '#1e40af', fill: '#dbeafe', accent: '#3b82f6' },
  received: { ink: '#166534', fill: '#dcfce7', accent: '#16a34a' },
  inactive: { ink: '#475569', fill: '#f1f5f9', accent: '#94a3b8' },
};

function payoutIsDue(row: PaymentAdminRow) {
  return Boolean(row.payout.upiId && !row.payout.sentAt && Number(row.payout.due) > 0 &&
    (row.paymentStatus === 'CAPTURED' || (row.paymentStatus === 'PARTIALLY_REFUNDED' &&
      (row.refund.status === 'PROCESSED' || row.gateway === 'WALLET'))));
}

function payoutStatus(row: PaymentAdminRow): { label: string; tone: keyof typeof payoutColors } {
  if (row.payout.receivedAt) return { label: 'Receipt confirmed', tone: 'received' };
  if (row.payout.sentAt) return { label: 'Sent · awaiting receipt', tone: 'sent' };
  if (row.payout.routeStatus || row.payout.routeTransfer) return { label: 'Legacy transfer · review', tone: 'inactive' };
  if (payoutIsDue(row)) return row.payout.claimedBy
    ? { label: 'Claimed · awaiting transfer', tone: 'claimed' }
    : { label: 'Payout due', tone: 'due' };
  if (row.paymentStatus === 'REFUNDED') return { label: 'Refunded', tone: 'inactive' };
  if (row.paymentStatus === 'PARTIALLY_REFUNDED' && row.refund.status !== 'PROCESSED' && row.gateway !== 'WALLET') {
    return { label: 'Refund pending · review', tone: 'inactive' };
  }
  return { label: 'No payout due', tone: 'inactive' };
}

function canPreparePhonePe(row: PaymentAdminRow) {
  return payoutIsDue(row) && row.gateway === 'RAZORPAY' && row.paymentMode === 'LIVE' &&
    Boolean(row.paymentId) && !row.payout.routeStatus && !row.payout.routeTransfer;
}

function PaymentCard({ token, row, expanded, toggle, openOrganizer, refresh, children }: {
  token: string; row: PaymentAdminRow; expanded: boolean; toggle: () => void; openOrganizer: () => void;
  refresh: () => Promise<unknown>; children: React.ReactNode;
}) {
  const status = payoutStatus(row);
  const colors = payoutColors[status.tone];
  const captured = ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(row.paymentStatus);
  const simulated = row.paymentMode === 'TEST' || row.gateway === 'DIRECT';
  const hasTransfer = Boolean(row.payout.sentAt);
  const figures = [
    { label: captured ? 'Traveller paid' : 'Checkout amount', value: row.amount },
    { label: 'Yatrenzo fee', value: row.platformFee },
    ...(Number(row.refund.amount) > 0 ? [{ label: 'Refund amount', value: row.refund.amount }] : []),
    { label: hasTransfer ? 'Organizer paid' : payoutIsDue(row) && status.tone !== 'inactive' ? 'Organizer due' : 'Organizer share',
      value: hasTransfer ? row.payout.amount : payoutIsDue(row) && status.tone !== 'inactive' ? row.payout.due : row.organizerShare, highlight: true },
  ];
  return (
    <View style={[styles.card, styles.paymentCard, { borderLeftColor: colors.accent }]}>
      <View style={styles.paymentSummary}>
        <View style={styles.listHeading}>
          <View style={styles.summary}>
            <Text style={styles.heading}>{row.tripName}</Text>
            <Text style={styles.body}>{row.traveller.name} <Text style={styles.label}>· Traveller</Text></Text>
            <Text style={styles.body}>{row.organizer.name} <Text style={styles.label}>· Organizer</Text></Text>
          </View>
          <View style={styles.paymentBadges}>
            {row.unread ? <Text style={styles.newPaymentBadge}>New payment</Text> : null}
            <Text style={[styles.statusPill, { color: colors.ink, backgroundColor: colors.fill }]}>{status.label}</Text>
            <Text style={[styles.statusPill, simulated && styles.testBadge]}>
              {simulated ? 'Test payment' : row.paymentMode === 'LIVE' ? 'Live' : row.gateway === 'WALLET' ? 'Wallet' : 'Mode unknown'}
            </Text>
          </View>
        </View>
        <View style={styles.paymentFigures}>
          {figures.map(({ label, value, highlight }) => (
            <View key={label} style={[styles.paymentFigure, highlight && { backgroundColor: colors.fill }]}>
              <Text style={[styles.label, highlight && { color: colors.ink }]}>{label}</Text>
              <Text style={[styles.metricValue, highlight && { color: colors.ink }]}>{money(value)}</Text>
            </View>
          ))}
        </View>
        <Text style={styles.label}>
          {simulated ? 'Simulated checkout · no bank credit' : row.settlement.recordedAt
            ? `Bank credit recorded · ${money(row.settlement.amount)}`
            : row.gateway === 'RAZORPAY' && captured ? 'Bank credit unverified' : display(row.paymentStatus)}
          {row.payout.reference ? ` · UPI reference ${row.payout.reference}` : ''}
        </Text>
        <View style={styles.chips}>
          <Pressable accessibilityRole="button" style={styles.chip} onPress={openOrganizer}><Text style={styles.chipText}>Open organizer account</Text></Pressable>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={styles.chip} onPress={toggle}>
            <Text style={styles.chipText}>{expanded ? 'Hide payment details' : canPreparePhonePe(row) ? 'Open payout details' : 'View payment details'}</Text>
          </Pressable>
        </View>
        {canPreparePhonePe(row) ? <PhonePePayout token={token} row={row} refresh={refresh}
          showDetails={() => { if (!expanded) toggle(); }} /> : null}
      </View>
      {expanded ? children : null}
    </View>
  );
}

function PhonePePayout({ token, row, refresh, showDetails }: {
  token: string; row: PaymentAdminRow; refresh: () => Promise<unknown>; showDetails: () => void;
}) {
  const preparation = useMutation({
    mutationFn: () => apiService.preparePayoutHandoff(token, row.id),
    onSettled: () => refresh(),
    onError: (error) => toast(errorToastMessage(error, 'Could not prepare this transfer.'), 'error'),
  });
  const androidBrowser = typeof window !== 'undefined' && /Android/i.test(window.navigator.userAgent);
  const handoff = preparation.data;
  const prepared = row.payout.claimedBy && handoff?.upiId === row.payout.upiId && handoff?.amount === row.payout.due
    ? handoff : null;
  return (
    <View style={styles.handoff}>
      <Text style={styles.rowTitle}>Organizer transfer · {money(row.payout.due)}</Text>
      <Text selectable style={styles.body}>{row.payout.upiId}</Text>
      {prepared && androidBrowser ? (
        <Pressable accessibilityRole="button" style={styles.phonePeButton} onPress={() => {
          const params = new URLSearchParams({ pa: prepared.upiId, pn: prepared.organizer, am: prepared.amount, cu: 'INR' });
          preparation.reset();
          showDetails();
          window.location.href = `intent://pay?${params.toString()}#Intent;scheme=upi;package=com.phonepe.app;end`;
        }}>
          <Text style={styles.phonePeLabel}>Open PhonePe · {money(prepared.amount)}</Text>
        </Pressable>
      ) : androidBrowser ? (
        <Pressable accessibilityRole="button" disabled={preparation.isPending} style={styles.phonePeButton} onPress={() => preparation.mutate()}>
          <Text style={styles.phonePeLabel}>{preparation.isPending ? 'Checking payout…' : 'Prepare PhonePe payment'}</Text>
        </Pressable>
      ) : <Text style={styles.label}>Open the admin portal in Chrome on Android to pay with PhonePe.</Text>}
      <Text style={styles.label}>Verify the recipient in PhonePe and record the UPI reference here after payment succeeds.</Text>
    </View>
  );
}

function GuideReviewActions({ token, row, refresh }: {
  token: string;
  row: { id: string; fields: Record<string, unknown> };
  refresh: () => Promise<unknown>;
}) {
  const confirm = useConfirm();
  const hasLicense = typeof row.fields.licenseNumber === 'string' && row.fields.licenseNumber.length > 0;
  const licenseStatus = String(row.fields.licenseReviewStatus ?? (hasLicense ? 'PENDING' : 'NOT_PROVIDED'));
  const guideStatus = String(row.fields.verifiedStatus ?? 'PENDING');
  const approveLicense = useMutation({
    mutationFn: () => apiService.approveAdminGuideLicense(token, row.id),
    onSuccess: async () => { toast('Licence approved.', 'success'); await refresh(); },
    onError: (error) => toast(errorToastMessage(error, 'Could not approve this licence.'), 'error'),
  });
  const approveGuide = useMutation({
    mutationFn: () => apiService.approveAdminGuide(token, row.id),
    onSuccess: async () => { toast('Guide approved. Guide portal access and bookings are enabled.', 'success'); await refresh(); },
    onError: (error) => toast(errorToastMessage(error, 'Could not approve this guide.'), 'error'),
  });
  const canApproveGuide = guideStatus === 'PENDING' && (!hasLicense || licenseStatus === 'APPROVED');

  return (
    <View style={styles.guideReview}>
      <Text style={styles.heading}>Verification and access</Text>
      {hasLicense ? (
        <View style={styles.guideReviewFact}>
          <Text style={styles.label}>Licence number · verify with the issuing authority</Text>
          <Text selectable style={styles.body}>{String(row.fields.licenseNumber)}</Text>
          <Text style={[styles.statusPill, licenseStatus === 'APPROVED' ? styles.guideApproved : styles.guidePending]}>
            Licence {display(licenseStatus)}
          </Text>
        </View>
      ) : (
        <View style={styles.guideReviewFact}>
          <Text style={styles.body}>No licence provided · optional</Text>
          <Text style={[styles.statusPill, styles.guideNeutral]}>Licence review not required</Text>
        </View>
      )}
      <View style={styles.guideReviewFact}>
        <Text style={styles.label}>Guide access status</Text>
        <Text style={[styles.statusPill, guideStatus === 'VERIFIED' ? styles.guideApproved : guideStatus === 'REJECTED' ? styles.guideRejected : styles.guidePending]}>
          {guideStatus === 'VERIFIED' ? 'Approved · access enabled' : guideStatus === 'REJECTED' ? 'Rejected · access blocked' : 'Pending · access blocked'}
        </Text>
      </View>
      <Text style={styles.label}>
        Licence verification and guide approval are separate decisions. Every guide applicant needs guide approval before accessing guide tools or receiving bookings.
      </Text>
      <View style={styles.chips}>
        {hasLicense && licenseStatus === 'PENDING' ? (
          <Pressable accessibilityRole="button" disabled={approveLicense.isPending} style={[styles.guideAction, approveLicense.isPending && styles.guideActionDisabled]} onPress={() => void (async () => {
            if (await confirm({ title: 'Approve this licence?', message: 'Confirm that you checked the submitted licence number with the issuing authority.', confirmLabel: 'Approve licence' })) approveLicense.mutate();
          })()}>
            <Text style={styles.guideActionText}>{approveLicense.isPending ? 'Saving…' : 'Approve licence'}</Text>
          </Pressable>
        ) : null}
        {canApproveGuide ? (
          <Pressable accessibilityRole="button" disabled={approveGuide.isPending} style={[styles.guideAction, styles.guideActionPrimary, approveGuide.isPending && styles.guideActionDisabled]} onPress={() => void (async () => {
            if (await confirm({ title: 'Approve this guide?', message: 'This enables guide portal access and allows travellers to book this guide.', confirmLabel: 'Approve guide' })) approveGuide.mutate();
          })()}>
            <Text style={[styles.guideActionText, styles.guideActionPrimaryText]}>{approveGuide.isPending ? 'Saving…' : 'Approve guide'}</Text>
          </Pressable>
        ) : null}
      </View>
      {hasLicense && licenseStatus === 'PENDING' && guideStatus === 'PENDING' ? (
        <Text style={styles.label}>Approve the licence first; then approve the guide as a separate step.</Text>
      ) : null}
    </View>
  );
}

const objectFields = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const labelFor = (key: string) => key.replace(/^_/, '').replace(/([a-z])([A-Z])/g, '$1 $2')
  .replace(/\b(upi|id|url|sos)\b/gi, (word) => word.toUpperCase()).replace(/^./, (first) => first.toUpperCase());
const valueFor = (value: unknown): string => {
  if (value == null || value === '') return '—';
  if (Array.isArray(value)) return value.map(valueFor).join(', ') || '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return date(value);
  if (typeof value === 'string' && /^[A-Z]+(?:_[A-Z]+)+$/.test(value)) return labelFor(display(value));
  return String(value);
};
const populated = (value: unknown) => value != null && value !== '' && (!Array.isArray(value) || value.length > 0);

function Fields({ fields, hideEmpty = false }: { fields: Record<string, unknown>; hideEmpty?: boolean }) {
  const entries = Object.entries(fields).filter(([, value]) => !hideEmpty || populated(value));
  if (!entries.length) return <Text style={styles.label}>No details recorded</Text>;
  return <View style={styles.fields}>{entries.map(([key, value]) => {
    const nested = value !== null && typeof value === 'object' && (!Array.isArray(value) || value.some((part) => typeof part === 'object'));
    return (
      <View key={key} style={nested ? styles.nestedField : styles.field}>
        <Text style={nested ? styles.heading : styles.label}>{labelFor(key)}</Text>
        {nested ? <Fields fields={value as Record<string, unknown>} hideEmpty={hideEmpty} /> : (
          <Text selectable style={styles.body}>{valueFor(value)}</Text>
        )}
      </View>
    );
  })}</View>;
}

function RecordCard({ title, children }: { title: string; children: React.ReactNode }) {
  return <View style={styles.recordCard}><Text style={styles.heading}>{title}</Text>{children}</View>;
}

function UserOverview({ fields }: { fields: Record<string, unknown> }) {
  const [expanded, setExpanded] = useState(false);
  const profile = objectFields(fields.profile);
  const counts = objectFields(fields._count);
  const organizer = Boolean(fields.organizerUpiId) || Number(counts.createdTrips) > 0;
  return (
    <>
      <View style={styles.managementGrid}>
        <RecordCard title="Account and contact">
          <Fields hideEmpty fields={{
            email: fields.email, phoneNumber: fields.phoneNumber,
            'Account role': labelFor(display(String(fields.role ?? ''))),
            ...(organizer ? { 'Organizer activity': 'Organizer' } : {}),
            verification: labelFor(display(String(fields.verificationStatus ?? ''))),
            'Joined on': fields.createdAt, 'Organizer payout UPI ID': fields.organizerUpiId,
          }} />
        </RecordCard>
        <RecordCard title="Profile">
          <Fields hideEmpty fields={{
            name: [profile.firstName, profile.lastName].filter(Boolean).join(' '), bio: profile.bio,
            location: [profile.city, profile.state, profile.country].filter(Boolean).join(', '),
            age: profile.age, gender: profile.gender, languages: profile.languages,
            interests: profile.interests, travelStyle: profile.travelStyle, budgetPreference: profile.budgetPreference,
          }} />
        </RecordCard>
        <RecordCard title="Activity summary">
          <Fields fields={{
            'Trips created': counts.createdTrips ?? 0, 'Trips joined': counts.tripMemberships ?? 0,
            'Booking requests': counts.joinRequests ?? 0, 'Trip bookings': counts.tripBookings ?? 0,
            'Guide bookings': counts.guideBookings ?? 0,
            Stories: counts.stories ?? 0, 'Chat memberships': counts.chatMemberships ?? 0,
          }} />
        </RecordCard>
        {fields.guideProfile ? <RecordCard title="Guide listing"><Fields fields={objectFields(fields.guideProfile)} hideEmpty /></RecordCard> : null}
        {fields.safetyStatus ? <RecordCard title="Safety status"><Fields fields={objectFields(fields.safetyStatus)} hideEmpty /></RecordCard> : null}
      </View>
      <View style={styles.card}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={styles.cardHeader} onPress={() => setExpanded((value) => !value)}>
          <Text style={styles.heading}>Settings and record details</Text><Text style={styles.label}>{expanded ? 'Hide' : 'Show'}</Text>
        </Pressable>
        {expanded ? <View style={styles.details}><Fields fields={fields} /></View> : null}
      </View>
    </>
  );
}

function PaymentDetails({ token, row, refresh }: { token: string; row: PaymentAdminRow; refresh: () => Promise<unknown> }) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [reference, setReference] = useState('');
  const [credit, setCredit] = useState('');
  const [settled, setSettled] = useState('');
  const [bankRef, setBankRef] = useState('');
  const { payout, settlement, refund } = row;
  const canSend = payoutIsDue(row) && !payout.routeStatus && !payout.routeTransfer;
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      await refresh();
    } catch (error) {
      toast(errorToastMessage(error, 'Could not save the payment update.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={styles.details}>
      <Text style={styles.heading}>Booking and people</Text>
      <Fields fields={{
        'Booking ID': row.bookingId, 'Ledger entry': row.id, 'Trip ID': row.tripId,
        'Current checkout': row.current, 'Booking status': display(row.bookingStatus),
        'Trip starts': date(row.tripStartsAt), 'Joining date': date(row.joiningDate), seats: row.partySize,
        boarding: row.fromCity, destination: row.toCity, traveller: row.traveller, organizer: row.organizer,
        passengers: row.passengers, 'Booking token': row.token, 'Allocation verified': date(row.allocationVerifiedAt),
      }} />
      <Text style={styles.heading}>Collection and refund</Text>
      <Fields fields={{
        'Payment amount': money(row.amount), 'Platform fee': money(row.platformFee), 'Organizer share': money(row.organizerShare),
        'Gateway debit': money(row.gatewayDebit), 'Wallet debit': money(row.walletDebit),
        source: row.gateway, 'Payment status': display(row.paymentStatus), 'Razorpay order': row.orderId,
        'Razorpay payment': row.paymentId, opened: date(row.createdAt), captured: date(row.capturedAt), updated: date(row.updatedAt),
        'Refund amount': money(refund.amount), 'Refund status': refund.status,
        'Refund reference': refund.reference, 'Refund recorded': date(refund.date),
      }} />
      <Text style={styles.heading}>Yatrenzo bank settlement</Text>
      <Fields fields={{
        status: settlement.recordedAt ? 'Bank credit recorded' : row.paymentMode === 'TEST' || row.gateway === 'DIRECT'
          ? 'Simulated' : row.gateway === 'RAZORPAY' ? 'Bank credit unverified' : 'Wallet payment',
        'Bank credit': money(settlement.amount), 'Settlement reference': settlement.reference,
        'Bank credit date': settlement.date?.slice(0, 10), 'Recorded on': date(settlement.recordedAt), 'Recorded by': settlement.recordedBy,
      }} />
      {settlement.canRecord ? (
        <View style={styles.form}>
          <Text style={styles.body}>Match this payment in Razorpay’s settlement report and enter its bank credit.</Text>
          <TextInput style={styles.input} accessibilityLabel="Bank credit amount" placeholder="Bank credit amount" keyboardType="decimal-pad" value={credit} onChangeText={setCredit} />
          <TextInput style={styles.input} accessibilityLabel="Settlement or bank reference" placeholder="Settlement ID or bank UTR" value={bankRef} onChangeText={setBankRef} />
          <TextInput style={styles.input} accessibilityLabel="Settlement date" placeholder="Settlement date YYYY-MM-DD" value={settled} onChangeText={setSettled} />
          <Button title="Record bank credit" disabled={busy || !(Number(credit) > 0) || bankRef.trim().length < 6 || !/^\d{4}-\d{2}-\d{2}$/.test(settled)}
            onPress={async () => {
              if (await confirm({ title: 'Record bank credit?', message: 'Confirm that you matched this credit to the payment in the settlement report.', confirmLabel: 'Record credit' })) {
                void run(() => apiService.recordPaymentSettlement(token, row.id, { amount: credit.trim(), reference: bankRef.trim(), date: settled }));
              }
            }} />
        </View>
      ) : null}
      <Text style={styles.heading}>Organizer payout</Text>
      <Fields fields={{
        'Transfer reference': payout.reference,
        'Claimed by': payout.claimedBy, sent: date(payout.sentAt), 'Organizer acknowledged': date(payout.receivedAt),
        'Legacy Route status': payout.routeStatus, 'Route transfer': payout.routeTransfer, 'Held until': date(payout.holdUntil),
        reversed: money(payout.reversed), error: payout.error,
      }} />
      <View style={styles.paymentFigures}>
        <View style={styles.paymentFigure}>
          <Text style={styles.label}>Recipient · {row.organizer.name}</Text>
          <Text selectable style={styles.rowTitle}>{payout.upiId ?? 'No UPI ID saved for this booking'}</Text>
          {payout.upiId ? <Text style={styles.label}>Organizer UPI ID saved for this booking</Text> : null}
        </View>
        <View style={styles.paymentFigure}>
          <Text style={styles.label}>{payout.sentAt ? 'Recorded transfer amount' : 'Organizer share after refunds'}</Text>
          <Text style={styles.metricValue}>{money(payout.sentAt ? payout.amount : payout.due)}</Text>
        </View>
      </View>
      {canSend ? payout.claimedBy ? (
        <View style={styles.form}>
          <Text style={styles.label}>{row.paymentMode === 'TEST' || row.gateway === 'DIRECT'
            ? 'Test payout · enter a demo reference such as DEMO-UPI-001.'
            : 'After paying the organizer, enter the transaction reference from your UPI app.'}</Text>
          <TextInput style={styles.input} accessibilityLabel="Organizer UPI transfer reference" placeholder="UPI transfer reference" value={reference} onChangeText={setReference} />
          <Button title="Record transfer as sent" disabled={busy || !/^[A-Z0-9-]{6,40}$/i.test(reference.trim())} onPress={() => void run(() => apiService.updateManualPayout(row.id, { action: 'sent', reference }, token))} />
          <Button title="Release claim if no transfer was sent" disabled={busy} onPress={() => void run(() => apiService.updateManualPayout(row.id, { action: 'release' }, token))} />
        </View>
      ) : <Button title="Claim payout" disabled={busy} onPress={() => void run(() => apiService.updateManualPayout(row.id, { action: 'claim' }, token))} /> : null}
    </View>
  );
}

export default function AdminPortal() {
  const [ready, setReady] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  useEffect(() => {
    if (!__DEV__ || typeof window === 'undefined' || !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
      setReady(true);
      return;
    }
    let active = true;
    void apiService.openLocalAdminSession()
      .then((session) => { if (active && session?.token) setToken(session.token); })
      .catch(() => { /* A local server without auto sign-in uses the standard form. */ })
      .finally(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, []);

  const signIn = async () => {
    if (busy || !username.trim() || !password) return;
    setBusy(true);
    setError('');
    try {
      const session = await apiService.loginAdminPortal(username.trim(), password);
      if (!session?.token) throw new Error('Admin sign-in did not complete.');
      setToken(session.token);
    } catch (err) {
      setError(errorToastMessage(err, 'Could not sign in to the admin portal.'));
    } finally {
      setPassword('');
      setBusy(false);
    }
  };
  const signOut = () => {
    setToken(null);
    client.clear();
  };

  if (token) {
    return <QueryClientProvider client={client}><AdminDashboard token={token} onSignOut={signOut} /></QueryClientProvider>;
  }
  if (!ready) return <ScreenLoading label="Opening admin portal" />;
  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.login} keyboardShouldPersistTaps="handled">
        <View style={styles.loginCard}>
          <Text style={styles.heading}>Yatrenzo</Text>
          <Text style={styles.title}>Admin portal</Text>
          <Text style={styles.body}>Sign in with your dedicated admin credentials.</Text>
          <TextInput style={styles.input} accessibilityLabel="Admin username" placeholder="Admin username" autoComplete="username" autoCapitalize="none" editable={ready} value={username} onChangeText={setUsername} />
          <TextInput style={styles.input} accessibilityLabel="Admin password" placeholder="Password" autoComplete="current-password" secureTextEntry editable={ready} value={password} onChangeText={setPassword} onSubmitEditing={() => void signIn()} />
          {error ? <Text accessibilityRole="alert" style={styles.loginError}>{error}</Text> : null}
          <Button title={busy ? 'Signing in…' : 'Sign in to admin'} disabled={busy || !username.trim() || !password} onPress={() => void signIn()} />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}


const USER_GROUPS = {
  Account: { overview: 'Account profile', activity: 'Recent activity', sessions: 'Sign-in sessions', consents: 'Consents' },
  Travel: { trips: 'Trips created and joined', joinRequests: 'Booking requests', bookings: 'Trip and guide bookings', guideQuotes: 'Guide quotes', tripLikes: 'Trip likes', reviews: 'Reviews', savedPlaces: 'Saved destinations' },
  Finance: { payments: 'Trip payments and payouts', wallet: 'Wallet history', transactions: 'Transactions', tripExpenses: 'Shared trip expenses' },
  Community: { groups: 'Groups joined', groupPosts: 'Group posts', groupComments: 'Group comments', stories: 'Stories', storyLikes: 'Story likes', storyViews: 'Story views', blogs: 'Blog posts', blogLikes: 'Blog likes', comments: 'Comments', follows: 'Follows', chats: 'Chat memberships', sentMessages: 'Message activity', calls: 'Call history', notifications: 'Notifications' },
  Safety: { reports: 'Safety reports', sos: 'SOS history', blocks: 'Blocks' },
} as const;
type UserGroup = keyof typeof USER_GROUPS;
const userSourceLabels: Record<string, string> = Object.assign({}, ...Object.values(USER_GROUPS));

function UserTripPanel({ token, userId, section, title, description, onSignOut }: {
  token: string; userId: string; section: 'createdTrips' | 'tripMemberships'; title: string; description: string; onSignOut: () => void;
}) {
  const query = useInfiniteQuery({
    queryKey: ['admin-user-trips', userId, section],
    queryFn: ({ pageParam }) => apiService.getAdminUserRecords(token, userId, section, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (next) => next.next ?? undefined,
  });
  useEffect(() => {
    if (query.error instanceof ApiError && [401, 403].includes(query.error.statusCode ?? 0)) onSignOut();
  }, [query.error, onSignOut]);
  const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
  const created = section === 'createdTrips';
  return (
    <View style={[styles.tripPanel, created ? styles.createdTripsPanel : styles.joinedTripsPanel]}>
      <View style={styles.tripPanelHeader}>
        <View style={styles.summary}>
          <Text style={styles.tripPanelEyebrow}>{created ? 'ORGANIZER ACTIVITY' : 'TRAVELLER ACTIVITY'}</Text>
          <Text style={styles.heading}>{title}</Text>
          <Text style={styles.label}>{description}</Text>
        </View>
        <Text style={styles.tripCount}>{query.isLoading ? 'Loading' : `${rows.length}${query.hasNextPage ? '+' : ''}`}</Text>
      </View>
      {query.error ? <ScreenError title={`Could not load ${title.toLowerCase()}`} message={errorToastMessage(query.error, 'Please try again.')} onRetry={() => void query.refetch()} /> : null}
      {query.isLoading ? <ScreenLoading label={`Loading ${title.toLowerCase()}`} /> : rows.map((row) => {
        const trip = created ? row : objectFields(row.trip);
        const counts = objectFields(trip._count);
        const organizer = objectFields(trip.creator);
        const organizerProfile = objectFields(organizer.profile);
        const organizerName = [organizerProfile.firstName, organizerProfile.lastName].filter(Boolean).join(' ') || 'Organizer details unavailable';
        const cities = Array.isArray(trip.cities) ? trip.cities.map(String).filter(Boolean).join(' → ') : '';
        const allocations = Array.isArray(row.allocations) ? row.allocations.map(objectFields) : [];
        const allocationSummary = allocations.length ? allocations.map((allocation) => [
          allocation.checkpointName,
          allocation.dayNumber != null ? `Day ${allocation.dayNumber}` : null,
          allocation.seatNumber ? `Seat ${allocation.seatNumber}` : null,
          allocation.roomNumber ? `Room ${allocation.roomNumber}` : null,
        ].filter(Boolean).join(' · ')).join('; ') : 'No seat or room allocation recorded';
        return (
          <View key={row.id} style={styles.tripRecord}>
            <View style={styles.tripRecordHeading}>
              <View style={styles.summary}>
                <Text style={styles.rowTitle}>{String(trip.name ?? 'Untitled trip')}</Text>
                <Text style={styles.label}>{cities || 'Route not recorded'}</Text>
              </View>
              <Text style={[styles.tripStatus, created ? styles.createdTripStatus : styles.joinedTripStatus]}>
                {display(String(trip.status ?? 'unknown'))}
              </Text>
            </View>
            <View style={styles.tripFacts}>
              <View style={styles.tripFact}><Text style={styles.label}>Trip dates</Text><Text style={styles.body}>{date(typeof trip.startDate === 'string' ? trip.startDate : null)} – {date(typeof trip.endDate === 'string' ? trip.endDate : null)}</Text></View>
              {created ? <>
                <View style={styles.tripFact}><Text style={styles.label}>Budget per traveller</Text><Text style={styles.body}>{trip.budget != null ? money(String(trip.budget)) : '—'}</Text></View>
                <View style={styles.tripFact}><Text style={styles.label}>Seats available</Text><Text style={styles.body}>{String(trip.availableSeats ?? '—')} of {String(trip.totalSeats ?? '—')}</Text></View>
                <View style={styles.tripFact}><Text style={styles.label}>Members · requests</Text><Text style={styles.body}>{String(counts.members ?? 0)} · {String(counts.requests ?? 0)}</Text></View>
                <View style={styles.tripFact}><Text style={styles.label}>Visibility</Text><Text style={styles.body}>{display(String(trip.privacy ?? 'unknown'))}</Text></View>
                <View style={styles.tripFact}><Text style={styles.label}>Payout UPI ID</Text><Text selectable style={styles.body}>{String(trip.payoutUpiId ?? 'Not set')}</Text></View>
              </> : <>
                <View style={[styles.tripFact, styles.tripFactWide]}><Text style={styles.label}>Organizer</Text><Text style={styles.body}>{organizerName}{organizer.phoneNumber ? ` · ${String(organizer.phoneNumber)}` : ''}{organizer.email ? ` · ${String(organizer.email)}` : ''}</Text></View>
                <View style={styles.tripFact}><Text style={styles.label}>Joined</Text><Text style={styles.body}>{date(typeof row.joinedAt === 'string' ? row.joinedAt : null)}</Text></View>
                <View style={styles.tripFact}><Text style={styles.label}>Member role · party size</Text><Text style={styles.body}>{display(String(row.role ?? 'member'))} · {String(row.partySize ?? 1)}</Text></View>
                <View style={[styles.tripFact, styles.tripFactWide]}><Text style={styles.label}>Seat and room allocation</Text><Text style={styles.body}>{allocationSummary}</Text></View>
              </>}
              <View style={[styles.tripFact, styles.tripFactWide]}><Text style={styles.label}>Trip overview</Text><Text style={styles.body}>{String(trip.description ?? 'No overview recorded')}</Text></View>
              <View style={[styles.tripFact, styles.tripFactWide]}><Text style={styles.label}>Meeting point</Text><Text style={styles.body}>{String(trip.meetingPoint ?? 'Not specified')}</Text></View>
              <View style={styles.tripFact}><Text style={styles.label}>Category · travel style</Text><Text style={styles.body}>{[trip.category, trip.genderPref].filter(Boolean).map((value) => display(String(value))).join(' · ') || '—'}</Text></View>
              <View style={styles.tripFact}><Text style={styles.label}>Trip inclusions</Text><Text style={styles.body}>{[
                trip.foodIncluded ? 'Food' : null, trip.hotelIncluded ? 'Hotel' : null,
                trip.cabIncluded ? 'Cab' : null, trip.guideIncluded ? 'Guide' : null,
              ].filter(Boolean).join(' · ') || 'No inclusions listed'}</Text></View>
              <View style={[styles.tripFact, styles.tripFactWide]}><Text style={styles.label}>Rules and requirements</Text><Text style={styles.body}>{[trip.rules, trip.requirements].filter(Boolean).map(String).join(' · ') || 'None recorded'}</Text></View>
            </View>
          </View>
        );
      })}
      {!query.isLoading && !query.error && rows.length === 0 ? <Text style={styles.emptyTripText}>{created ? 'This user has not created any trips.' : 'This user has not joined any trips.'}</Text> : null}
      {query.hasNextPage ? <Button title={query.isFetchingNextPage ? 'Loading…' : `Load more ${created ? 'created' : 'joined'} trips`} disabled={query.isFetchingNextPage} onPress={() => void query.fetchNextPage()} /> : null}
    </View>
  );
}

function UserTripsPanel({ token, userId, onSignOut }: { token: string; userId: string; onSignOut: () => void }) {
  return (
    <View style={styles.tripPanels}>
      <UserTripPanel token={token} userId={userId} onSignOut={onSignOut} section="createdTrips" title="Trips created" description="Trips this user owns and manages, with capacity and booking activity." />
      <UserTripPanel token={token} userId={userId} onSignOut={onSignOut} section="tripMemberships" title="Trips joined" description="Trips this user participates in, with membership and allocation details." />
    </View>
  );
}

function UserRecordScreen({ userId, token, bookingId, onBack, onSignOut }: {
  userId: string; token: string; bookingId?: string | undefined; onBack: () => void; onSignOut: () => void;
}) {
  const [group, setGroup] = useState<UserGroup>(bookingId ? 'Travel' : 'Account');
  const [section, setSection] = useState(bookingId ? 'joinRequests' : 'overview');
  const [recordId, setRecordId] = useState<string | null>(bookingId ?? null);
  const overview = useQuery({
    queryKey: ['admin-user', userId], queryFn: () => apiService.getAdminUserOverview(token, userId),
  });
  const records = useInfiniteQuery({
    queryKey: ['admin-user-records', userId, section],
    queryFn: ({ pageParam }) => apiService.getAdminUserRecords(token, userId, section, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (next) => next.next ?? undefined,
    enabled: section !== 'overview' && section !== 'trips',
  });
  const error = overview.error ?? records.error;
  useEffect(() => {
    if (error instanceof ApiError && [401, 403].includes(error.statusCode ?? 0)) onSignOut();
  }, [error, onSignOut]);
  const rows = records.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <SafeAreaView style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.top}>
          <Button title="Back to management" onPress={onBack} />
          <Button title="Sign out" onPress={onSignOut} />
        </View>
        <View style={styles.userHeader}>
          <Text style={styles.userHeaderEyebrow}>USER RECORD</Text>
          <Text style={styles.title}>{overview.data?.title ?? 'User record'}</Text>
          <View style={styles.userIdentityFacts}>
            <Text style={styles.label}>{String(overview.data?.fields.email ?? 'No email on record')}</Text>
            <Text style={styles.label}>{String(overview.data?.fields.phoneNumber ?? 'No phone on record')}</Text>
            <Text selectable style={styles.userId}>ID · {userId}</Text>
          </View>
        </View>
        <View style={styles.navigationPanel}>
          <View style={styles.navigationHeading}>
            <Text style={styles.navigationTitle}>Record areas</Text>
            <Text style={styles.label}>Choose a category to inspect this user’s data.</Text>
          </View>
          <View style={styles.chips}>{Object.keys(USER_GROUPS).map((key) => (
            <Pressable key={key} accessibilityRole="button" accessibilityState={{ selected: group === key }} style={[styles.chip, group === key && styles.selected]}
              onPress={() => { setGroup(key as UserGroup); setSection(Object.keys(USER_GROUPS[key as UserGroup])[0] ?? 'overview'); setRecordId(null); }}>
              <Text style={styles.chipText}>{key}</Text>
            </Pressable>
          ))}</View>
        </View>
        <View style={styles.navigationPanel}>
          <View style={styles.navigationHeading}>
            <Text style={styles.navigationTitle}>{group} details</Text>
            <Text style={styles.label}>Select the record type you want to review.</Text>
          </View>
          <View style={styles.chips}>{Object.entries(USER_GROUPS[group]).map(([key, label]) => (
            <Pressable key={key} accessibilityRole="button" accessibilityState={{ selected: section === key }} style={[styles.chip, section === key && styles.selected]}
              onPress={() => { setSection(key); setRecordId(null); }}><Text style={styles.chipText}>{label}</Text></Pressable>
          ))}</View>
        </View>
        {error ? (
          <ScreenError title="Could not load user record" message={errorToastMessage(error, 'Please try again.')} onRetry={() => void (overview.error ? overview.refetch() : records.refetch())} />
        ) : section === 'trips' ? <UserTripsPanel token={token} userId={userId} onSignOut={onSignOut} /> : section === 'overview' ? overview.isLoading ? <ScreenLoading /> : overview.data ? (
          <UserOverview fields={overview.data.fields} />
        ) : null : records.isLoading ? <ScreenLoading /> : (
          <>
            {section === 'activity' ? <Text style={styles.body}>Recent events from saved account and booking records. Open a category to browse its full available history.</Text> : null}
            {rows.map((row) => {
              const stamp = row.date ?? row.createdAt ?? row.joinedAt ?? row.startedAt ?? row.alertTime;
              const label = section === 'activity'
                ? [userSourceLabels[String(row.source)] ?? row.source, row.event].join(' · ')
                : String(row.title ?? row.status ?? row.category ?? row.type ?? userSourceLabels[section]);
              return (
                <View key={row.id} style={styles.card}>
                  <Pressable style={styles.cardHeader} accessibilityRole="button" accessibilityState={{ expanded: recordId === row.id }}
                    onPress={() => setRecordId((value) => value === row.id ? null : row.id)}>
                    <Text style={styles.heading}>{label}</Text>
                    <Text style={styles.label}>{typeof stamp === 'string' ? date(stamp) : 'View details'}</Text>
                  </Pressable>
                  {recordId === row.id ? <View style={styles.details}><Fields fields={row} /></View> : null}
                </View>
              );
            })}
            {rows.length === 0 ? <ScreenEmpty title="No records in this category" /> : null}
            {records.hasNextPage ? <Button title="Load more" disabled={records.isFetchingNextPage} onPress={() => void records.fetchNextPage()} /> : null}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}


type ManagementData = Awaited<ReturnType<typeof apiService.getAdminManagement>>;
type OverviewRow = { id: string; title: string; context: string; status?: string; onPress?: () => void };

function OverviewList({ title, rows, empty, action }: { title: string; rows: OverviewRow[]; empty: string; action?: () => void }) {
  return (
    <View style={styles.recordCard}>
      <View style={styles.listHeading}>
        <Text style={styles.heading}>{title}</Text>
        {action ? <Pressable accessibilityRole="button" accessibilityLabel={'View all ' + title.toLowerCase()} onPress={action}>
          <Text style={styles.link}>View all</Text>
        </Pressable> : null}
      </View>
      {rows.length ? rows.map(({ id, title: rowTitle, context, status, onPress }) => {
        const content = <>
          <View style={styles.summary}><Text style={styles.rowTitle}>{rowTitle}</Text><Text style={styles.label}>{context}</Text></View>
          {status ? <Text style={styles.statusPill}>{status}</Text> : null}
          {onPress ? <ChevronRight size={15} color="#64748b" /> : null}
        </>;
        return onPress ? <Pressable key={id} accessibilityRole="button" style={styles.activityRow} onPress={onPress}>{content}</Pressable> :
          <View key={id} style={styles.activityRow}>{content}</View>;
      }) : <Text style={styles.label}>{empty}</Text>}
    </View>
  );
}

function ManagementOverview({ data, navigate, openUser, openTrip, openBooking }: {
  data: ManagementData; navigate: (section: Section) => void; openUser: (id: string) => void; openTrip: (id: string) => void;
  openBooking: (userId: string, bookingId: string) => void;
}) {
  const metrics = [
    ['Users', data.users, 'users'], ['Organizers', data.organizers, 'organizers'], ['Active trips', data.activeTrips, 'trips'],
    ['Guide listings', data.guides, 'guides'], ['Trip requests', data.tripRequests], ['Trip bookings', data.bookings],
    ['Guide bookings', data.guideBookings], ['Open reports', data.openReports],
  ] as const;
  return (
    <>
      <View style={styles.metrics}>{metrics.map(([label, value, section]) => {
        const content = <><Text style={styles.label}>{label}</Text><Text style={styles.dashboardValue}>{value}</Text></>;
        return section ? <Pressable key={label} style={styles.dashboardMetric} accessibilityRole="button" onPress={() => navigate(section)}>{content}</Pressable> :
          <View key={label} style={styles.dashboardMetric}>{content}</View>;
      })}</View>
      <View style={styles.managementGrid}>
        <OverviewList title="Recent booking requests" empty="No trip booking requests yet." rows={data.recentBookings.map((booking) => ({
          id: booking.id, title: booking.tripName, context: booking.travellerName + ' · ' + booking.partySize + ' seat(s)',
          status: labelFor(display(booking.status)), onPress: () => openBooking(booking.userId, booking.id),
        }))} />
        <OverviewList title="Recent users" empty="No users yet." action={() => navigate('users')} rows={data.recentUsers.map((user) => ({
          id: user.id, title: user.name, context: 'Joined ' + date(user.createdAt), status: labelFor(display(user.role)),
          onPress: () => openUser(user.id),
        }))} />
        <OverviewList title="Recent trips" empty="No trips yet." action={() => navigate('trips')} rows={data.recentTrips.map((trip) => ({
          id: trip.id, title: trip.name, context: trip.cities.join(' → ') + ' · ' + trip.availableSeats + ' seats available',
          status: labelFor(display(trip.status)), onPress: () => openTrip(trip.id),
        }))} />
        <OverviewList title="Open safety reports" empty="No open reports." rows={data.recentReports.map((report) => ({
          id: report.id, title: report.reason, context: labelFor(display(report.kind)) + ' · ' + date(report.createdAt),
          ...(report.subjectUserId ? { onPress: () => openUser(report.subjectUserId!) } : {}),
        }))} />
      </View>
    </>
  );
}

const sectionIcons = { management: LayoutDashboard, users: Users, organizers: Briefcase, trips: Map, guides: Compass, destinations: Compass, payments: Wallet };
const sectionDescriptions: Record<Section, string> = {
  management: 'Recent bookings, accounts, trips and reports across Yatrenzo.',
  users: 'Find a user and open their account history.',
  organizers: 'Review organizer accounts, trip activity and payout settings.',
  trips: 'Browse trips, routes, schedules and booking activity.',
  guides: 'Review guide listings, packages and service areas.',
  destinations: 'Choose the destinations featured on the Yatrenzo home page.',
  payments: 'Review checkout, bank settlement, refunds and organizer transfers.',
};

function AdminDashboard({ token, onSignOut }: { token: string; onSignOut: () => void }) {
  const [section, setSection] = useState<Section>('management');
  const desktop = useWindowDimensions().width >= 930;
  const [selectedUser, setSelectedUser] = useState<string | null>(null);
  const [selectedBooking, setSelectedBooking] = useState<string | null>(null);
  const management = useQuery({ queryKey: ['admin-management'], queryFn: () => apiService.getAdminManagement(token), enabled: section === 'management' });
  const [filter, setFilter] = useState<PaymentAdminFilter>('ALL');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const unreadPayments = useQuery({
    queryKey: ['admin-unread-payments'],
    queryFn: () => apiService.getUnreadAdminPayments(token),
    refetchInterval: 15_000,
  });
  const unreadCount = unreadPayments.data?.count ?? 0;
  const payments = useInfiniteQuery({
    queryKey: ['payment-admin', filter, search],
    queryFn: ({ pageParam }) => apiService.getPaymentAdminPage(token, filter, search, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page?.next ?? undefined,
    enabled: section === 'payments',
    refetchInterval: section === 'payments' && filter === 'NEW' ? 15_000 : false,
  });
  const markPaymentsSeen = useMutation({
    mutationFn: (ids: string[]) => apiService.markAdminPaymentsSeen(token, ids),
    onSuccess: async () => { await Promise.all([unreadPayments.refetch(), payments.refetch()]); },
    onError: (error) => toast(errorToastMessage(error, 'Could not mark payments as seen.'), 'error'),
  });
  const directory = useInfiniteQuery({
    queryKey: ['payment-admin-directory', section, search],
    queryFn: ({ pageParam }) => section === 'payments' || section === 'management' || section === 'destinations' ? null : apiService.getAdminDirectory(token, section, search, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page?.next ?? undefined,
    enabled: section !== 'payments' && section !== 'management' && section !== 'destinations',
  });
  const query = section === 'management' ? management : section === 'payments' ? payments : directory;
  useEffect(() => {
    if (query.error instanceof ApiError && [401, 403].includes(query.error.statusCode ?? 0)) onSignOut();
  }, [query.error, onSignOut]);
  const totals = payments.data?.pages[0]?.totals;
  const rows = payments.data?.pages.flatMap((page) => page?.items ?? []) ?? [];
  const visibleUnread = rows.filter((row) => row.unread).slice(0, 25);
  const entries = directory.data?.pages.flatMap((page) => page?.items ?? []) ?? [];
  const toggle = (id: string) => setExpanded((current) => current === id ? null : id);
  const navigate = (next: Section) => {
    if (next === 'payments') setFilter(unreadCount ? 'NEW' : 'ALL');
    setSection(next); setExpanded(null); setSearch(''); setDraft('');
  };
  const navigation = Object.entries(sections).map(([id, label]) => {
    const Icon = sectionIcons[id as Section];
    const count = id === 'payments' ? unreadCount : 0;
    return (
      <Pressable key={id} accessibilityRole="button" accessibilityState={{ selected: section === id }}
        accessibilityLabel={count ? `Payments, ${count} new` : label}
        style={[desktop ? styles.railLink : [styles.chip, styles.mobileNav], section === id && (desktop ? styles.railSelected : styles.selected)]}
        onPress={() => navigate(id as Section)}>
        {desktop ? <Icon size={17} color={section === id ? '#fff' : '#a9b9d4'} /> : null}
        <Text style={desktop ? styles.railText : styles.chipText}>{label}</Text>
        {count ? <Text accessibilityLiveRegion="polite" style={[styles.newPaymentBadge, desktop && styles.railBadge]}>{count > 99 ? '99+' : count}</Text> : null}
      </Pressable>
    );
  });
  if (selectedUser) return <UserRecordScreen key={selectedUser} userId={selectedUser} bookingId={selectedBooking ?? undefined} token={token}
    onBack={() => { setSelectedUser(null); setSelectedBooking(null); }} onSignOut={onSignOut} />;
  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.workspace}>
        {desktop ? <View style={styles.rail}>
          <Text style={styles.brand}>Yatrenzo</Text>
          <Text style={styles.railCaption}>Admin portal</Text>
          <View style={styles.railLinks}>{navigation}</View>
          <Pressable accessibilityRole="button" style={styles.railLink} onPress={onSignOut}><Text style={styles.railText}>Sign out</Text></Pressable>
        </View> : null}
        <ScrollView style={styles.main} contentContainerStyle={[styles.content, desktop && styles.desktopContent]} keyboardShouldPersistTaps="handled">
          <View style={styles.top}>
            <View style={styles.summary}>
              <Text style={styles.title}>{sections[section]}</Text>
              <Text style={styles.body}>{sectionDescriptions[section]}</Text>
            </View>
            {desktop ? null : <Button title="Sign out" onPress={onSignOut} />}
          </View>
          {desktop ? null : <View style={styles.chips}>{navigation}</View>}
        {query.isError ? (
          <ScreenError title="Could not open admin" message={errorToastMessage(query.error, 'Check your connection and try again.')} onRetry={() => void query.refetch()} />
        ) : (
          <>
            {section === 'management' ? management.isLoading ? <ScreenLoading label="Loading management" /> : management.data ? (
              <ManagementOverview data={management.data} navigate={navigate} openUser={setSelectedUser}
                openBooking={(id, bookingId) => { setSelectedBooking(bookingId); setSelectedUser(id); }} openTrip={(id) => {
                setSection('trips'); setDraft(id); setSearch(id); setExpanded(id);
              }} />
            ) : null : null}
            {section === 'payments' && totals ? (
              <View style={styles.metrics}>{Object.entries({
                'Live payments captured': money(totals.capturedLive), 'Bank credits recorded': money(totals.confirmedBankCredits),
                'Platform fees booked': money(totals.platformFees), 'Live refunds processed': money(totals.processedRefunds),
                'Live UPI payouts recorded': money(totals.recordedPayouts),
              }).map(([label, value]) => <View key={label} style={styles.metric}><Text style={styles.label}>{label}</Text><Text style={styles.metricValue}>{value}</Text></View>)}
              {([
                { id: 'OPEN_PAYOUTS', label: 'Payouts due · all modes', count: totals.pendingCount, colors: payoutColors.due },
                { id: 'SENT', label: 'Awaiting receipt · all modes', count: totals.sentCount, colors: payoutColors.sent },
              ] as const).map(({ id, label, count, colors }) => (
                <Pressable key={id} accessibilityRole="button" accessibilityState={{ selected: filter === id }}
                  style={[styles.metric, { backgroundColor: colors.fill }]} onPress={() => { setFilter(id); setExpanded(null); }}>
                  <Text style={[styles.label, { color: colors.ink }]}>{label}</Text>
                  <Text style={[styles.metricValue, { color: colors.ink }]}>{count}</Text>
                </Pressable>
              ))}</View>
            ) : null}
            {section === 'destinations' ? <TrendingDestinationsEditor token={token} /> : null}
            {section === 'management' || section === 'destinations' ? null : <>
            <View style={styles.search}>
              <TextInput style={[styles.input, styles.searchInput]} accessibilityLabel="Search records" placeholder="Search by name, account, or reference" value={draft} maxLength={120} onChangeText={setDraft} onSubmitEditing={() => { setSearch(draft.trim()); setExpanded(null); }} />
              <Button title="Search" onPress={() => { setSearch(draft.trim()); setExpanded(null); }} />
              {search ? <Button title="Clear" onPress={() => { setSearch(''); setDraft(''); }} /> : null}
            </View>
            {section === 'payments' ? <View style={styles.chips}>{Object.entries(filters).map(([id, label]) => (
              <Pressable key={id} accessibilityRole="button" accessibilityState={{ selected: filter === id }} style={[styles.chip, filter === id && styles.selected]}
                onPress={() => { setFilter(id as PaymentAdminFilter); setExpanded(null); }}><Text style={styles.chipText}>{label}</Text></Pressable>
            ))}</View> : null}
            {section === 'payments' && filter === 'NEW' && visibleUnread.length ? (
              <View style={styles.listHeading}>
                <Text style={styles.label}>Newly captured payments</Text>
                <Pressable accessibilityRole="button" style={styles.chip} disabled={markPaymentsSeen.isPending}
                  onPress={() => markPaymentsSeen.mutate(visibleUnread.map((row) => row.id))}>
                  <Text style={styles.chipText}>{markPaymentsSeen.isPending ? 'Saving…' : `Mark ${visibleUnread.length} as seen`}</Text>
                </Pressable>
              </View>
            ) : null}
            {query.isLoading ? <ScreenLoading label="Loading records" /> : null}
            {section === 'payments' ? rows.map((row) => (
              <PaymentCard key={row.id} token={token} row={row} expanded={expanded === row.id} toggle={() => toggle(row.id)} refresh={() => payments.refetch()}
                openOrganizer={() => { setSelectedBooking(null); setSelectedUser(row.organizer.id); }}>
                <PaymentDetails token={token} row={row} refresh={() => payments.refetch()} />
              </PaymentCard>
            )) : entries.map((row) => (
              <View key={row.id} style={styles.card}>
                <Pressable style={styles.cardHeader} accessibilityRole="button" accessibilityState={{ expanded: expanded === row.id }} onPress={() => section === 'users' || section === 'organizers' ? setSelectedUser(row.id) : toggle(row.id)}>
                  <View style={styles.summary}>
                    <Text style={styles.heading}>{row.title}</Text>
                    {section === 'guides' ? <Text style={styles.label}>
                      {row.fields.verifiedStatus === 'VERIFIED' ? 'Guide approved' : row.fields.verifiedStatus === 'REJECTED' ? 'Guide rejected' : 'Guide pending'}
                      {' · '}{row.fields.licenseNumber ? `Licence ${display(String(row.fields.licenseReviewStatus ?? 'PENDING'))}` : 'No licence provided'}
                    </Text> : null}
                  </View>
                  <Text style={styles.label}>{section === 'users' || section === 'organizers' ? 'Open user record' : expanded === row.id ? 'Hide details' : 'View details'}</Text>
                </Pressable>
                {expanded === row.id ? <View style={styles.details}>
                  {section === 'guides' ? <GuideReviewActions token={token} row={row} refresh={() => directory.refetch()} /> : null}
                  <Fields fields={row.fields} />
                  {typeof (row.fields.creatorId ?? row.fields.userId) === 'string' ? <Button title="Open related user record"
                    onPress={() => setSelectedUser(String(row.fields.creatorId ?? row.fields.userId))} /> : null}
                </View> : null}
              </View>
            ))}
            {!query.isLoading && (section === 'payments' ? rows.length === 0 : entries.length === 0) ? (
              <ScreenEmpty title={section === 'payments' && filter === 'NEW' && !search ? 'No new payments' : 'No matching records'} />
            ) : null}
            {(section === 'payments' ? payments : directory).hasNextPage ? <Button title="Load more"
              disabled={(section === 'payments' ? payments : directory).isFetchingNextPage}
              onPress={() => void (section === 'payments' ? payments : directory).fetchNextPage()} /> : null}
            </>}
          </>
        )}
        </ScrollView>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f1f5f9' },
  content: { width: '100%', maxWidth: 1120, alignSelf: 'center', padding: 20, gap: 16 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
  userHeader: { gap: 8, padding: 20, borderRadius: 14, backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe3ee', borderLeftWidth: 5, borderLeftColor: '#3b82f6' },
  userHeaderEyebrow: { color: '#2563eb', fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  userIdentityFacts: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  userId: { color: '#64748b', fontSize: 12 },
  navigationPanel: { gap: 12, padding: 16, borderRadius: 12, backgroundColor: '#e8eef7', borderWidth: 1, borderColor: '#d5dfec' },
  navigationHeading: { gap: 3 },
  navigationTitle: { color: '#172554', fontSize: 16, fontWeight: '800' },
  tripPanels: { gap: 16 },
  tripPanel: { gap: 12, padding: 16, borderRadius: 14, backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe3ee', borderLeftWidth: 5 },
  createdTripsPanel: { borderLeftColor: '#2563eb' },
  joinedTripsPanel: { borderLeftColor: '#0f9f7a' },
  tripPanelHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: '#e2e8f0' },
  tripPanelEyebrow: { color: '#64748b', fontSize: 10, fontWeight: '800', letterSpacing: 1 },
  tripCount: { color: '#172554', fontSize: 15, fontWeight: '800', minWidth: 34, textAlign: 'center', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 9, backgroundColor: '#eff6ff' },
  tripRecord: { gap: 12, padding: 14, borderRadius: 11, backgroundColor: '#f8fafc', borderWidth: 1, borderColor: '#e2e8f0' },
  tripRecordHeading: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  tripStatus: { paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8, fontSize: 11, fontWeight: '800', overflow: 'hidden' },
  createdTripStatus: { backgroundColor: '#dbeafe', color: '#1d4ed8' },
  joinedTripStatus: { backgroundColor: '#d1fae5', color: '#047857' },
  tripFacts: { flexDirection: 'row', flexWrap: 'wrap', gap: 9 },
  tripFact: { flexBasis: 190, flexGrow: 1, minWidth: 0, gap: 3, padding: 10, borderRadius: 8, backgroundColor: '#fff' },
  tripFactWide: { flexBasis: '100%' },
  emptyTripText: { padding: 16, borderRadius: 8, color: '#475569', backgroundColor: '#f8fafc' },
  login: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 20 },
  loginCard: { width: '100%', maxWidth: 420, gap: 14, padding: 24, backgroundColor: '#fff', borderRadius: 16, borderWidth: 1, borderColor: '#dbe3ee' },
  loginError: { color: '#991b1b' },
  title: { color: '#0f172a', fontSize: 29, fontWeight: '800' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, borderColor: '#cbd5e1', backgroundColor: '#fff', borderRadius: 9 },
  selected: { backgroundColor: '#dbeafe', borderColor: '#60a5fa' },
  chipText: { color: '#172554', fontWeight: '600' },
  metrics: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  metric: { flexGrow: 1, minWidth: 137, padding: 13, gap: 5, borderRadius: 12, backgroundColor: '#fff' },
  metricValue: { color: '#172554', fontSize: 17, fontWeight: '700' },
  search: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  searchInput: { flex: 1 },
  input: { borderWidth: 1, borderColor: '#94a3b8', color: '#0f172a', backgroundColor: '#fff', borderRadius: 8, padding: 11 },
  card: { backgroundColor: '#fff', borderRadius: 12, borderWidth: 1, borderColor: '#dbe3ee' },
  paymentCard: { borderLeftWidth: 5 },
  paymentSummary: { padding: 16, gap: 12 },
  paymentBadges: { alignItems: 'flex-end', gap: 5, flexShrink: 1 },
  testBadge: { color: '#6b21a8', backgroundColor: '#f3e8ff' },
  paymentFigures: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  paymentFigure: { flexBasis: 135, flexGrow: 1, gap: 4, padding: 10, borderRadius: 8, backgroundColor: '#f8fafc' },
  handoff: { alignItems: 'flex-start', gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f3efff' },
  phonePeButton: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8, backgroundColor: '#582daf' },
  phonePeLabel: { color: '#fff', fontWeight: '700' },
  cardHeader: { padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  summary: { flex: 1, gap: 4 },
  details: { gap: 12, borderTopWidth: 1, borderColor: '#e2e8f0', padding: 14 },
  guideReview: { gap: 11, padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#bfdbfe', backgroundColor: '#eff6ff' },
  guideReviewFact: { alignItems: 'flex-start', gap: 5, padding: 11, borderRadius: 8, backgroundColor: '#fff' },
  guidePending: { color: '#854d0e', backgroundColor: '#fef3c7' },
  guideApproved: { color: '#166534', backgroundColor: '#dcfce7' },
  guideRejected: { color: '#991b1b', backgroundColor: '#fee2e2' },
  guideNeutral: { color: '#475569', backgroundColor: '#f1f5f9' },
  guideAction: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8, backgroundColor: '#dbeafe', borderWidth: 1, borderColor: '#93c5fd' },
  guideActionPrimary: { backgroundColor: '#15803d', borderColor: '#15803d' },
  guideActionDisabled: { opacity: 0.55 },
  guideActionText: { color: '#1e3a8a', fontWeight: '700' },
  guideActionPrimaryText: { color: '#fff' },
  form: { gap: 8, backgroundColor: '#f8fafc', padding: 10, borderRadius: 8 },
  fields: { flexDirection: 'row', flexWrap: 'wrap', gap: 14 },
  field: { flexBasis: 175, flexGrow: 1, minWidth: 0, gap: 3 },
  nestedField: { width: '100%', gap: 10, paddingTop: 12, borderTopWidth: 1, borderTopColor: '#e2e8f0' },
  managementGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  recordCard: { flexBasis: 424, flexGrow: 1, flexShrink: 1, minWidth: 0, padding: 16, gap: 12, backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe3ee', borderRadius: 12 },
  dashboardMetric: { flexBasis: '23%', flexGrow: 1, minWidth: 115, padding: 13, gap: 5, borderRadius: 12, backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe3ee' },
  workspace: { flex: 1, flexDirection: 'row' },
  main: { flex: 1 },
  desktopContent: { maxWidth: 1340, padding: 28, gap: 20 },
  rail: { width: 208, backgroundColor: '#111e34', paddingHorizontal: 15, paddingVertical: 23 },
  brand: { color: '#fff', fontWeight: '800', fontSize: 24, marginLeft: 9 },
  railCaption: { color: '#a9b9d4', marginLeft: 10, marginTop: 3, fontSize: 13 },
  railLinks: { flex: 1, marginTop: 26, gap: 5 },
  railLink: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 11, paddingVertical: 11, borderRadius: 8 },
  railSelected: { backgroundColor: '#2b4974' },
  railText: { color: '#e4edf9', fontWeight: '600', fontSize: 14 },
  mobileNav: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  newPaymentBadge: { borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3, backgroundColor: '#fee2e2', color: '#991b1b', fontSize: 12, fontWeight: '800' },
  railBadge: { marginLeft: 'auto', backgroundColor: '#c02636', color: '#fff', minWidth: 25, textAlign: 'center' },
  dashboardValue: { color: '#172554', fontSize: 24, fontWeight: '800' },
  listHeading: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  link: { color: '#1d4ed8', fontWeight: '700', fontSize: 13 },
  rowTitle: { color: '#0f172a', fontWeight: '700', fontSize: 14 },
  statusPill: { backgroundColor: '#edf3ff', color: '#234778', fontSize: 12, fontWeight: '600', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7 },
  activityRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderTopWidth: 1, borderTopColor: '#e2e8f0', paddingVertical: 9 },
  heading: { color: '#0f172a', fontWeight: '700', fontSize: 17 },
  label: { color: '#475569', fontSize: 13 },
  body: { color: '#172554', fontSize: 14 },
});
