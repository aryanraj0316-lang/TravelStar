import React, { useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ScreenEmpty, ScreenError, ScreenLoading } from '@/components/ui/ScreenState';
import { errorToastMessage } from '@/lib/feedback';
import { apiService } from '@/services/api';
import type { AdminTrendingDestination } from '@/types/api';

const fields = [
  ['name', 'Destination name'], ['location', 'Location'], ['rating', 'Rating out of 5'],
  ['trendingOrder', 'Display order (lowest first)'], ['image', 'Cover image URL'],
  ['tags', 'Tags'], ['description', 'Overview'],
] as const;

function DestinationForm({ token, current, close, saved }: {
  token: string; current: AdminTrendingDestination | null; close: () => void; saved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState({
    name: current?.name ?? '', location: current?.location ?? '', rating: String(current?.rating ?? 4.5),
    trendingOrder: String(current?.trendingOrder ?? 100), image: current?.image ?? '', tags: current?.tags ?? '',
    description: current?.description ?? '', trending: current?.trending ?? false,
    specialties: current?.specialties ?? [],
  });
  const save = useMutation({
    mutationFn: () => apiService.saveAdminTrendingDestination(token, {
      ...draft, rating: Number(draft.rating), trendingOrder: Number(draft.trendingOrder),
    }, current ?? undefined),
    onSuccess: saved,
  });
  const ready = draft.name.trim() && /^https?:\/\//i.test(draft.image) &&
    draft.rating.trim() && Number(draft.rating) >= 0 && Number(draft.rating) <= 5 &&
    /^\d+$/.test(draft.trendingOrder) && Number(draft.trendingOrder) <= 10000 && draft.specialties.every((item) => item.title.trim());

  return (
    <View style={styles.panel}>
      <View style={styles.headingRow}>
        <Text style={styles.heading}>{current ? `Edit ${current.name}` : 'New destination'}</Text>
        <Pressable style={styles.button} accessibilityRole="button" disabled={save.isPending} onPress={close}><Text style={styles.action}>Cancel</Text></Pressable>
      </View>
      <View style={styles.headingRow}>
        <Text style={styles.label}>Show in Trending Destinations</Text>
        <Switch accessibilityLabel="Show in Trending Destinations" value={draft.trending}
          disabled={save.isPending} onValueChange={(trending) => setDraft((value) => ({ ...value, trending }))} />
      </View>
      <View style={styles.fields}>
        {fields.map(([key, label]) => (
          <View key={key} style={[styles.field, (key === 'image' || key === 'description') && styles.full]}>
            <Text style={styles.label}>{label}</Text>
            <TextInput accessibilityLabel={label} style={[styles.input, key === 'description' && styles.multiline]}
              value={draft[key]} editable={!save.isPending} autoCapitalize={key === 'image' ? 'none' : 'sentences'}
              keyboardType={key === 'image' ? 'url' : key === 'rating' ? 'decimal-pad' : key === 'trendingOrder' ? 'number-pad' : 'default'}
              multiline={key === 'description'}
              onChangeText={(text) => setDraft((value) => ({ ...value, [key]: text }))} />
          </View>
        ))}
      </View>
      {/^(https?):\/\//i.test(draft.image) ? <Image source={{ uri: draft.image }} accessibilityLabel="Cover image preview" style={styles.preview} /> : null}
      <View style={styles.headingRow}>
        <Text style={styles.heading}>Special attractions</Text>
        <Pressable style={styles.button} accessibilityRole="button" disabled={draft.specialties.length >= 20 || save.isPending}
          onPress={() => setDraft((value) => ({ ...value, specialties: [...value.specialties, { icon: 'map', title: '', desc: '' }] }))}>
          <Text style={styles.action}>Add attraction</Text>
        </Pressable>
      </View>
      {draft.specialties.map((item, index) => (
        <View key={index} style={styles.attraction}>
          <TextInput style={styles.input} accessibilityLabel={`Attraction ${index + 1} name`} placeholder="Attraction name" maxLength={120}
            editable={!save.isPending} value={item.title} onChangeText={(title) => setDraft((value) => ({
              ...value, specialties: value.specialties.map((attraction, i) => i === index ? { ...attraction, title } : attraction),
            }))} />
          <TextInput style={styles.input} accessibilityLabel={`Attraction ${index + 1} description`} placeholder="Description" maxLength={600}
            multiline editable={!save.isPending} value={item.desc} onChangeText={(desc) => setDraft((value) => ({
              ...value, specialties: value.specialties.map((attraction, i) => i === index ? { ...attraction, desc } : attraction),
            }))} />
          <Pressable accessibilityRole="button" accessibilityLabel={`Remove attraction ${index + 1}`} disabled={save.isPending}
            onPress={() => setDraft((value) => ({ ...value, specialties: value.specialties.filter((_, i) => i !== index) }))}>
            <Text style={styles.remove}>Remove</Text>
          </Pressable>
        </View>
      ))}
      {save.isError ? <Text accessibilityRole="alert" style={styles.remove}>{errorToastMessage(save.error, 'Could not save the destination.')}</Text> : null}
      <Pressable accessibilityRole="button" disabled={!ready || save.isPending} style={[styles.button, (!ready || save.isPending) && styles.disabled]}
        onPress={() => save.mutate()}><Text style={styles.action}>{save.isPending ? 'Saving…' : 'Save destination'}</Text></Pressable>
    </View>
  );
}

export function TrendingDestinationsEditor({ token, onDemoContextMenu }: {
  token: string;
  onDemoContextMenu?: (event: any, destination: AdminTrendingDestination) => void;
}) {
  const [current, setCurrent] = useState<AdminTrendingDestination | null>();
  const [notice, setNotice] = useState('');
  const catalogue = useQuery({ queryKey: ['admin-trending-destinations'], queryFn: () => apiService.getAdminTrendingDestinations(token) });
  if (catalogue.isLoading) return <ScreenLoading label="Loading destinations" />;
  if (catalogue.isError) return <ScreenError title="Could not load destinations" onRetry={() => void catalogue.refetch()} />;
  if (current !== undefined) return <DestinationForm token={token} current={current} close={() => setCurrent(undefined)}
    saved={async () => { await catalogue.refetch(); setCurrent(undefined); setNotice('Destination saved'); }} />;

  return (
    <View style={styles.list}>
      <View style={styles.headingRow}>
        <Text accessibilityLiveRegion="polite" style={styles.label}>{notice || 'Manage visibility and display order on the home page.'}</Text>
        <Pressable style={styles.button} accessibilityRole="button" onPress={() => setCurrent(null)}><Text style={styles.action}>Add destination</Text></Pressable>
      </View>
      {catalogue.data?.length ? catalogue.data.map((row) => (
        <Pressable key={row.id} {...(Platform.OS === 'web' && onDemoContextMenu ? ({ onContextMenu: (event: any) => onDemoContextMenu(event, row) } as any) : {})}
          style={[styles.panel, styles.headingRow]} accessibilityRole="button" accessibilityLabel={`Edit ${row.name}`} onPress={() => setCurrent(row)}>
          <Image source={{ uri: row.image }} style={styles.thumbnail} />
          <View style={styles.identity}>
            <Text style={styles.heading}>{row.name}</Text>
            <Text style={styles.label}>{row.location || row.tags} · {row.rating.toFixed(1)} stars</Text>
          </View>
          <View style={styles.rowBadges}>
            <Text style={[styles.badge, row.trending && styles.live]}>{row.trending ? `Trending · ${row.trendingOrder}` : 'Hidden'}</Text>
            <Text style={[styles.badge, row.demoMode && styles.demo]}>{row.demoMode ? `Demo · ${row.demoAuthorizedUserCount}` : 'Public'}</Text>
          </View>
        </Pressable>
      )) : <ScreenEmpty title="No destinations yet" />}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: 10 },
  panel: { padding: 16, gap: 14, backgroundColor: '#fff', borderWidth: 1, borderColor: '#dbe3ee', borderRadius: 12 },
  headingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  heading: { color: '#0f172a', fontSize: 17, fontWeight: '700' },
  label: { color: '#475569', fontSize: 13, flexShrink: 1 },
  fields: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  field: { flexBasis: 220, flexGrow: 1, gap: 5 },
  full: { flexBasis: '100%' },
  input: { color: '#0f172a', padding: 10, borderWidth: 1, borderColor: '#94a3b8', borderRadius: 8, backgroundColor: '#fff' },
  multiline: { minHeight: 94, textAlignVertical: 'top' },
  button: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 9, backgroundColor: '#e0ebff', borderRadius: 8 },
  disabled: { opacity: 0.5 },
  action: { color: '#1e3a8a', fontWeight: '700' },
  attraction: { padding: 12, gap: 8, backgroundColor: '#f1f5f9', borderRadius: 8 },
  remove: { color: '#991b1b', fontWeight: '600' },
  preview: { width: '100%', maxWidth: 400, height: 150, borderRadius: 8, backgroundColor: '#e2e8f0' },
  thumbnail: { width: 64, height: 48, borderRadius: 7, backgroundColor: '#e2e8f0' },
  identity: { flex: 1, gap: 4 },
  rowBadges: { alignItems: 'flex-end', gap: 5 },
  demo: { backgroundColor: '#ede9fe', color: '#5b21b6' },
  badge: { color: '#475569', backgroundColor: '#f1f5f9', borderRadius: 8, padding: 7, fontSize: 12, fontWeight: '700' },
  live: { color: '#166534', backgroundColor: '#dcfce7' },
});
