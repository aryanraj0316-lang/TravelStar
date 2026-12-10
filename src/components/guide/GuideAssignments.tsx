import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { apiService } from '@/services/api';
import type { GuideAssignment } from '@/types/api';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';
import { formatINR } from '@/lib/money';
import { useRouter } from 'expo-router';
import { Button, Input } from '@/components/ui';
const dates = (row: GuideAssignment) =>
  `${new Date(row.trip.startDate).toLocaleDateString('en-IN')} – ${new Date(row.trip.endDate).toLocaleDateString('en-IN')}`;
export function GuideAssignments() {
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
      <View style={s.top}>
        <Text style={s.heading}>Organizer proposals</Text>
        <Pressable accessibilityRole="button" onPress={() => void load()} disabled={loading}>
          <Text style={s.link}>Refresh</Text>
        </Pressable>
      </View>
      <Text style={s.help}>
        Review the dates and fee before accepting. A request is not a confirmed assignment until you accept it.
      </Text>
      {loading ? <ActivityIndicator /> : null}
      {error ? <Text style={s.error}>{error}</Text> : null}
      {!loading && !rows.length ? <Text style={s.help}>No guide requests yet.</Text> : null}
      {rows.map((row) => (
        <View style={s.card} key={row.id}>
          <View style={s.top}>
            <Text style={s.name}>
              {row.trip.name} · {row.city}
            </Text>
            <Text
              style={[
                s.badge,
                row.status === 'ACCEPTED' ? s.accepted : row.status === 'PENDING' ? s.pending : s.neutral,
              ]}
            >
              {row.status.replaceAll('_', ' ')}
            </Text>
          </View>
          <Text style={s.help}>{dates(row)}</Text>
          <Text style={s.name}>Fee offered: {formatINR(row.amount, { showPaise: true })}</Text>
          {row.customAmount != null ? (
            <Text style={s.help}>Your custom rate: {formatINR(row.customAmount, { showPaise: true })} · awaiting organizer response</Text>
          ) : null}
          {row.note ? <Text style={s.help}>{row.note}</Text> : null}
          <View style={s.actions}>
            <Button label="Chat with organizer" onPress={() => void chat(row)} disabled={!!busy} />
            {row.status === 'ACCEPTED' && row.chatRoomId ? (
              <Button
                label="Open trip group"
                onPress={() => router.push({ pathname: '/(tabs)/chat', params: { roomId: row.chatRoomId! } })}
              />
            ) : null}
          </View>
          {row.status === 'NEEDS_REVIEW' ? (
            <Text style={s.error}>
              Details changed or this is a legacy assignment. Ask the organizer for a fresh request.
            </Text>
          ) : null}
          {row.status === 'PENDING' ? (
            <>
              <Button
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
              {editingRate === row.id ? (
                <View style={{ gap: 10 }}>
                  <Input
                    label="Total fee for this proposal (INR)"
                    keyboardType="decimal-pad"
                    value={rates[row.id] ?? ''}
                    onChangeText={(value) => setRates((old) => ({ ...old, [row.id]: value }))}
                    editable={!busy}
                  />
                  <Button label="Send custom rate" onPress={() => void proposeRate(row)} disabled={!!busy} />
                </View>
              ) : null}
              <View style={s.actions}>
                <Pressable
                  accessibilityRole="button"
                  disabled={!!busy}
                  onPress={() => void decide(row, 'DECLINED')}
                  style={s.secondary}
                >
                  <Text>Decline</Text>
                </Pressable>
                {row.customAmount == null ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={!!busy}
                    onPress={() => void decide(row, 'ACCEPTED')}
                    style={s.primary}
                  >
                    <Text style={s.white}>{busy === row.id ? 'Saving…' : 'Accept dates and fee'}</Text>
                  </Pressable>
                ) : null}
              </View>
            </>
          ) : null}
        </View>
      ))}
    </View>
  );
}
const s = StyleSheet.create({
  panel: { backgroundColor: '#fff', padding: 18, borderRadius: 16, gap: 12, marginBottom: 18 },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  heading: { fontSize: 19, fontWeight: '800', color: '#0f172a' },
  name: { fontSize: 15, fontWeight: '700', color: '#0f172a' },
  help: { color: '#64748b', lineHeight: 21 },
  link: { color: '#2563eb', fontWeight: '700' },
  error: { color: '#b91c1c' },
  card: { padding: 14, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12, gap: 9 },
  badge: { fontSize: 11, fontWeight: '800', padding: 6, borderRadius: 6 },
  accepted: { color: '#166534', backgroundColor: '#dcfce7' },
  pending: { color: '#854d0e', backgroundColor: '#fef3c7' },
  neutral: { color: '#475569', backgroundColor: '#f1f5f9' },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
  secondary: { padding: 11, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8 },
  primary: { padding: 11, backgroundColor: '#2563eb', borderRadius: 8 },
  white: { color: '#fff', fontWeight: '700' },
});
