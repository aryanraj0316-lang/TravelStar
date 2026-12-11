import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View, type TextInput } from 'react-native';
import { apiService } from '@/services/api';
import type { GuideAssignment } from '@/types/api';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';
import { formatINR } from '@/lib/money';
import { useRouter } from 'expo-router';
import { Button, Input } from '@/components/ui';
const dates = (row: GuideAssignment) =>
  `${new Date(row.trip.startDate).toLocaleDateString('en-IN')} – ${new Date(row.trip.endDate).toLocaleDateString('en-IN')}`;
export function GuideAssignments({
  inputProps,
}: { inputProps?: { ref: (input: TextInput | null) => void; onFocus: () => void } } = {}) {
  const [rows, setRows] = useState<GuideAssignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const confirm = useConfirm();
  const router = useRouter();
  const [rates, setRates] = useState<Record<string, string>>({});
  const [editingRate, setEditingRate] = useState<string | null>(null);
  const load = async () => {
    setLoading(true);
    try {
      setRows(await apiService.getGuideAssignments());
      setError('');
    } catch (e) {
      setError(errorToastMessage(e, 'Could not load guide requests.'));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    let active = true;
    apiService
      .getGuideAssignments()
      .then((data) => {
        if (active) setRows(data);
      })
      .catch((e) => {
        if (active) setError(errorToastMessage(e, 'Could not load guide requests.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);
  const decide = async (row: GuideAssignment, decision: 'ACCEPTED' | 'DECLINED') => {
    if (
      !(await confirm({
        title: decision === 'ACCEPTED' ? 'Accept guide request?' : 'Decline guide request?',
        message: `${row.trip.name} · ${row.city}\n${dates(row)}\nOffered fee: ${formatINR(row.amount, { showPaise: true })}\nAcceptance reserves availability for the trip date range. Payment is not collected by this action.`,
        confirmLabel: decision === 'ACCEPTED' ? 'Accept dates and fee' : 'Decline',
      }))
    )
      return;
    setBusy(row.id);
    try {
      await apiService.decideGuideAssignment(row.id, row.revision, decision);
      toast(decision === 'ACCEPTED' ? 'Guide request accepted.' : 'Guide request declined.', 'success');
      await load();
    } catch (e) {
      toast(errorToastMessage(e, 'The request changed. Refresh and try again.'), 'error');
      await load();
    } finally {
      setBusy(null);
    }
  };
  const chat = async (row: GuideAssignment) => {
    setBusy(row.id);
    try {
      const thread = await apiService.openGuideProposalChat(row.id);
      if (thread) router.push({ pathname: '/(tabs)/chat', params: { roomId: thread.chatRoomId } });
    } catch (e) {
      toast(errorToastMessage(e, 'Could not open organizer chat.'), 'error');
    } finally {
      setBusy(null);
    }
  };
  const proposeRate = async (row: GuideAssignment) => {
    const raw = (rates[row.id] ?? '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(raw) || Number(raw) > 10_000_000) {
      toast('Enter a valid total trip fee with at most two decimal places.', 'error');
      return;
    }
    if (
      !(await confirm({
        title: 'Send this custom rate?',
        message: `${row.trip.name} · ${row.city}\n${dates(row)}\nYour fee: ${formatINR(Number(raw), { showPaise: true })}\nIf the organizer accepts, you will be confirmed as a guide for these dates. Your profile rates stay the same.`,
        confirmLabel: 'Send custom rate',
      }))
    )
      return;
    setBusy(row.id);
    try {
      await apiService.proposeGuideRate(row.id, row.revision, Number(raw));
      setEditingRate(null);
      await load();
      toast('Custom rate sent to organizer.', 'success');
    } catch (e) {
      toast(errorToastMessage(e, 'Could not send custom rate.'), 'error');
      await load();
    } finally {
      setBusy(null);
    }
  };
  return (
    <View style={s.panel}>
      <View style={s.panelHeader}>
        <View style={s.top}>
          <Text style={s.heading}>Organizer proposals</Text>
          <Button size="sm" variant="ghost" label="Refresh proposals" onPress={() => void load()} disabled={loading} />
        </View>
        <Text style={s.help}>Review the trip dates, location and total fee before responding.</Text>
        {!loading && !error ? (
          <Text style={s.summary}>
            {rows.filter((row) => row.status === 'PENDING').length} awaiting response /{' '}
            {rows.filter((row) => row.status === 'ACCEPTED').length} confirmed
          </Text>
        ) : null}
      </View>
      {loading ? <ActivityIndicator accessibilityLabel="Loading organizer proposals" /> : null}
      {error ? (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      ) : null}
      {!loading && !error && !rows.length ? (
        <View style={s.empty}>
          <Text style={s.name}>No proposals yet</Text>
          <Text style={s.help}>
            Organizer requests will appear here when an eligible trip needs a guide for your listed places.
          </Text>
        </View>
      ) : null}
      {rows.map((row) => (
        <View style={s.card} key={row.id}>
          <View style={s.cardHeader}>
            <Text style={s.eyebrow}>TRIP GUIDE PROPOSAL</Text>
            <View style={s.top}>
              <Text style={[s.name, { flex: 1 }]}>{row.trip.name}</Text>
              <Text
                style={[
                  s.badge,
                  row.status === 'ACCEPTED' ? s.accepted : row.status === 'PENDING' ? s.pending : s.neutral,
                ]}
              >
                {row.status === 'ACCEPTED'
                  ? 'Confirmed'
                  : row.status === 'PENDING'
                    ? 'Awaiting response'
                    : row.status === 'NEEDS_REVIEW'
                      ? 'Review required'
                      : row.status === 'DECLINED'
                        ? 'Declined'
                        : 'Cancelled'}
              </Text>
            </View>
          </View>
          <View style={s.details}>
            <View style={s.detailCell}>
              <Text style={s.label}>Guide location</Text>
              <Text style={s.value}>{row.city}</Text>
            </View>
            <View style={s.detailCell}>
              <Text style={s.label}>Trip dates</Text>
              <Text style={s.value}>{dates(row)}</Text>
            </View>
            <View style={s.detailCell}>
              <Text style={s.label}>{row.status === 'ACCEPTED' ? 'Agreed total fee' : 'Offered total fee'}</Text>
              <Text style={s.amount}>{formatINR(row.amount, { showPaise: true })}</Text>
            </View>
          </View>
          {row.customAmount != null ? (
            <View style={s.customRate}>
              <Text style={s.label}>Your custom rate: {formatINR(row.customAmount, { showPaise: true })}</Text>
              <Text style={s.help}>Awaiting organizer response. Your profile rates remain unchanged.</Text>
            </View>
          ) : null}
          {row.note ? (
            <View style={s.note}>
              <Text style={s.label}>Organizer note</Text>
              <Text style={s.help}>{row.note}</Text>
            </View>
          ) : null}
          {row.status === 'NEEDS_REVIEW' ? (
            <Text style={[s.error, s.note]}>
              Details changed or this is a legacy assignment. Ask the organizer for a fresh request.
            </Text>
          ) : null}
          <View style={s.actionSection}>
            <View style={s.actions}>
              <Button
                size="sm"
                variant="secondary"
                label="Chat with organizer"
                onPress={() => void chat(row)}
                disabled={!!busy}
              />
              {row.status === 'ACCEPTED' && row.chatRoomId ? (
                <Button
                  size="sm"
                  label="Open trip group"
                  onPress={() => router.push({ pathname: '/(tabs)/chat', params: { roomId: row.chatRoomId! } })}
                />
              ) : null}
              {row.status === 'PENDING' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  label={
                    editingRate === row.id
                      ? 'Cancel rate edit'
                      : row.customAmount != null
                        ? 'Change custom rate'
                        : 'Set custom rate for this trip'
                  }
                  onPress={() => setEditingRate(editingRate === row.id ? null : row.id)}
                  disabled={!!busy}
                />
              ) : null}
            </View>
            {row.status === 'PENDING' && editingRate === row.id ? (
              <View style={s.rateEditor}>
                <Input
                  {...inputProps}
                  label="Total fee for this proposal (INR)"
                  labelStyle={s.label}
                  keyboardType="decimal-pad"
                  value={rates[row.id] ?? ''}
                  onChangeText={(value) => setRates((old) => ({ ...old, [row.id]: value }))}
                  editable={!busy}
                />
                <Button
                  size="sm"
                  label="Send custom rate"
                  onPress={() => void proposeRate(row)}
                  disabled={!!busy}
                  style={{ alignSelf: 'flex-start' }}
                />
              </View>
            ) : null}
            {row.status === 'PENDING' ? (
              <View style={s.decisionRow}>
                <Text style={s.help}>Acceptance reserves the trip dates. It does not transfer payment.</Text>
                <View style={s.actions}>
                  <Button
                    size="sm"
                    variant="secondary"
                    label="Decline"
                    disabled={!!busy}
                    onPress={() => void decide(row, 'DECLINED')}
                  />
                  {row.customAmount == null ? (
                    <Button
                      size="sm"
                      label="Accept dates and fee"
                      loading={busy === row.id}
                      disabled={!!busy}
                      onPress={() => void decide(row, 'ACCEPTED')}
                    />
                  ) : null}
                </View>
              </View>
            ) : null}
          </View>
        </View>
      ))}
    </View>
  );
}
const s = StyleSheet.create({
  panel: { backgroundColor: '#fff', borderRadius: 10, borderWidth: 1, borderColor: '#dbe2ec', padding: 14, gap: 12 },
  panelHeader: { gap: 4, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: '#e2e8f0' },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  heading: { fontSize: 15, fontWeight: '700', color: '#0f172a' },
  name: { fontSize: 14, fontWeight: '700', color: '#0f172a' },
  help: { fontSize: 12, color: '#64748b', lineHeight: 18 },
  summary: { fontSize: 12, color: '#475569', fontWeight: '600', marginTop: 4 },
  error: { fontSize: 13, color: '#b91c1c', lineHeight: 19 },
  empty: { paddingVertical: 16, gap: 6 },
  card: { borderWidth: 1, borderColor: '#dbe2ec', borderRadius: 8, overflow: 'hidden' },
  cardHeader: { padding: 12, backgroundColor: '#f8fafc', gap: 7, borderBottomWidth: 1, borderBottomColor: '#e2e8f0' },
  eyebrow: { fontSize: 12, letterSpacing: 0.8, fontWeight: '600', color: '#64748b' },
  badge: { fontSize: 12, fontWeight: '600', paddingVertical: 4, paddingHorizontal: 7, borderRadius: 5 },
  accepted: { color: '#166534', backgroundColor: '#dcfce7' },
  pending: { color: '#854d0e', backgroundColor: '#fef3c7' },
  neutral: { color: '#475569', backgroundColor: '#f1f5f9' },
  details: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, padding: 12 },
  detailCell: { flexGrow: 1, flexBasis: 130, gap: 5 },
  label: { fontSize: 12, color: '#475569', fontWeight: '600' },
  value: { fontSize: 13, color: '#0f172a', lineHeight: 19 },
  amount: { fontSize: 16, color: '#172554', fontWeight: '700' },
  customRate: {
    marginHorizontal: 12,
    marginBottom: 12,
    padding: 10,
    gap: 4,
    backgroundColor: '#fffbeb',
    borderRadius: 6,
  },
  note: { paddingHorizontal: 12, paddingBottom: 12, gap: 4 },
  actionSection: { padding: 12, gap: 12, borderTopWidth: 1, borderTopColor: '#e2e8f0' },
  actions: { flexDirection: 'row', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
  rateEditor: { gap: 8, padding: 10, backgroundColor: '#f8fafc', borderRadius: 6 },
  decisionRow: { gap: 8, borderTopWidth: 1, borderTopColor: '#eef2f6', paddingTop: 10 },
});
