import { ScreenError, ScreenLoading } from '@/components/ui/ScreenState';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';
import { formatINR } from '@/lib/money';
import { UPI_ID_PATTERN } from '@/lib/upi';
import { apiService, type ManualPayoutAction } from '@/services/api';
import { useApp } from '@/store/AppContext';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import React, { useState } from 'react';
import { Button, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export default function PayoutsScreen() {
  const router = useRouter();
  const confirm = useConfirm();
  const { isLoggedIn, profile } = useApp();
  // UPI setup is part of organizer onboarding, so a first-time organizer can
  // configure it before creating their first trip. This does not grant the
  // account any additional authorization.
  const canEditUpi = isLoggedIn;
  const settings = useQuery({
    queryKey: ['payouts', 'upi-settings', profile.id],
    queryFn: () => apiService.getOrganizerUpiSettings(),
    enabled: canEditUpi,
  });
  const [upiDraft, setUpiDraft] = useState<string | null>(null);
  const upiId = upiDraft ?? settings.data?.upiId ?? '';
  const saveUpi = async () => {
    setBusy(true);
    try {
      await apiService.saveOrganizerUpiSettings(upiId.trim());
      await settings.refetch();
      setUpiDraft(null);
      toast('Organizer UPI ID saved.', 'success');
    } catch (err) {
      toast(errorToastMessage(err, 'Could not save your organizer UPI ID.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  const query = useQuery({
    queryKey: ['payouts', 'manual', profile.id],
    queryFn: () => apiService.getManualPayouts(),
    enabled: isLoggedIn,
  });
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const change = (id: string, value: string) => setDrafts((draft) => ({ ...draft, [id]: value }));
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      toast(errorToastMessage(err, 'Could not save the payout update.'), 'error');
    } finally {
      await query.refetch();
      setBusy(false);
    }
  };
  const update = (id: string, action: ManualPayoutAction) => {
    void run(() => apiService.updateManualPayout(id, action));
  };
  const data = isLoggedIn ? query.data : null;

  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.header}>
        <Button title="Back" onPress={() => router.back()} />
        <Text style={styles.title}>Payouts</Text>
      </View>
      {query.isLoading ? <ScreenLoading label="Loading payouts" /> : query.isError ? (
        <ScreenError title="Could not load payouts" message={errorToastMessage(query.error, 'Please try again.')} onRetry={() => void query.refetch()} />
      ) : (
        <ScrollView contentContainerStyle={styles.content} refreshControl={
          <RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />
        }>
          {data?.canManage ? (
            <Text style={styles.body}>Match the payment against settled funds. Claim the payout before sending the listed share through your UPI app, then record the successful transfer reference.</Text>
          ) : null}
          {canEditUpi ? (
            <View style={styles.card}>
              <Text style={styles.heading}>Organizer UPI settings</Text>
              <Text style={styles.body}>New trips use this UPI ID for payouts.</Text>
              {settings.isError ? (
                <Button title="Retry loading UPI settings" onPress={() => void settings.refetch()} />
              ) : (
                <>
                  <TextInput
                    style={styles.input}
                    accessibilityLabel="Organizer UPI ID"
                    placeholder="name@bank"
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!settings.isPending}
                    value={upiId}
                    onChangeText={setUpiDraft}
                  />
                  <Button title="Save UPI ID"
                    disabled={busy || !UPI_ID_PATTERN.test(upiId.trim()) || upiId.trim() === settings.data?.upiId}
                    onPress={() => void saveUpi()} />
                </>
              )}
            </View>
          ) : null}
          <Text style={styles.heading}>Booking payouts</Text>
          {data?.items.map((item) => {
            const reference = drafts[item.id] ?? '';
            return (
              <View key={item.id} style={styles.card}>
                <Text style={styles.heading}>{item.tripName} · {formatINR(item.amount)}</Text>
                <Text style={styles.body} selectable>{item.upiId}</Text>
                {item.paymentId ? <Text style={styles.body} selectable>Razorpay payment {item.paymentId}</Text> : null}
                {item.source === 'WALLET' ? <Text style={styles.body}>Paid from traveller wallet</Text> : null}
                <Text style={styles.body}>
                  {Number(item.reconciliationAmount) > 0 ? `Traveller refund recorded. Reconcile ${formatINR(item.reconciliationAmount)} with Yatrenzo.`
                    : item.received ? 'Receipt confirmed'
                    : item.sent ? 'Sent · awaiting organizer confirmation'
                    : item.claimed ? 'Transfer in progress'
                    : 'Awaiting payout from Yatrenzo'}
                </Text>
                {item.partiallyRefunded && !item.sent ? <Text style={styles.body}>Amount adjusted for the traveller refund.</Text> : null}
              {item.reference ? <Text style={styles.body} selectable>UPI reference {item.reference}</Text> : null}
                {data.canManage && !item.sent ? (
                  item.claimedByMe ? (
                    <>
                      <TextInput
                        style={styles.input}
                        accessibilityLabel="UPI transaction reference"
                        placeholder="Successful UPI transaction reference"
                        autoCapitalize="characters"
                        value={reference}
                        onChangeText={(value) => change(item.id, value)}
                      />
                      <Button title="Record successful transfer" disabled={busy || !/^[A-Z0-9-]{6,40}$/i.test(reference.trim())}
                        onPress={() => update(item.id, { action: 'sent', reference })} />
                      <Button title="Release claim if no money was sent" disabled={busy} onPress={() => update(item.id, { action: 'release' })} />
                    </>
                  ) : <Button title="Claim payout" disabled={busy || item.claimed} onPress={() => update(item.id, { action: 'claim' })} />
                ) : null}
                {item.canConfirm && item.sent && !item.received && Number(item.reconciliationAmount) === 0 ? (
                  <Button title="Confirm amount received" disabled={busy} onPress={async () => {
                    if (await confirm({ title: 'Confirm UPI receipt?', message: `Confirm after checking that ${formatINR(item.amount)} arrived in your account.`, confirmLabel: 'Confirm receipt' })) {
                      update(item.id, { action: 'received' });
                    }
                  }} />
                ) : null}
                {item.canConfirm && item.received && item.awaitingAllocation ? (
                  <Button title="Open booking approvals" onPress={() => router.push({
                    pathname: '/group-organizer', params: { tripId: item.tripId, tab: 'chat', subTab: 'approvals' },
                  })} />
                ) : null}
              </View>
            );
          })}
          {!data?.items.length ? <Text style={styles.body}>No booking payouts yet.</Text> : null}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#F8FAFC' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 16, padding: 16, backgroundColor: '#FFF' },
  title: { color: '#0F172A', fontSize: 23, fontWeight: '700' },
  content: { width: '100%', maxWidth: 680, alignSelf: 'center', padding: 16, gap: 12 },
  card: { backgroundColor: '#FFF', borderColor: '#E2E8F0', borderWidth: 1, borderRadius: 12, padding: 16, gap: 10 },
  heading: { color: '#0F172A', fontSize: 17, fontWeight: '700' },
  body: { color: '#475569', fontSize: 15, lineHeight: 22 },
  input: { borderColor: '#CBD5E1', borderWidth: 1, borderRadius: 8, padding: 12, color: '#0F172A' },
});
