import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { apiService } from '@/services/api';
import type { GuideAssignment } from '@/types/api';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';
import { formatINR } from '@/lib/money';
const dates = (row: GuideAssignment) =>
  `${new Date(row.trip.startDate).toLocaleDateString('en-IN')} – ${new Date(row.trip.endDate).toLocaleDateString('en-IN')}`;
export function GuideAssignments() {
  const [rows, setRows] = useState<GuideAssignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const confirm = useConfirm();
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
        message: `${row.trip.name} · ${row.city}\n${dates(row)}\nOffered fee: ${formatINR(row.amount)}\nAcceptance reserves availability for the trip date range. Payment is not collected by this action.`,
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
  return (
    <View style={s.panel}>
      <View style={s.top}>
        <Text style={s.heading}>Trip guide requests</Text>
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
          <Text style={s.name}>Fee offered: {formatINR(row.amount)}</Text>
          {row.note ? <Text style={s.help}>{row.note}</Text> : null}
          {row.status === 'NEEDS_REVIEW' ? (
            <Text style={s.error}>
              Details changed or this is a legacy assignment. Ask the organizer for a fresh request.
            </Text>
          ) : null}
          {row.status === 'PENDING' ? (
            <View style={s.actions}>
              <Pressable
                accessibilityRole="button"
                disabled={!!busy}
                onPress={() => void decide(row, 'DECLINED')}
                style={s.secondary}
              >
                <Text>Decline</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={!!busy}
                onPress={() => void decide(row, 'ACCEPTED')}
                style={s.primary}
              >
                <Text style={s.white}>{busy === row.id ? 'Saving…' : 'Accept dates and fee'}</Text>
              </Pressable>
            </View>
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
