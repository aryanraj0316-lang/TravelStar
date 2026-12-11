import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Check from 'lucide-react-native/icons/check';
import { searchPlaces, type PlaceResult } from '@/services/map-routing';
import { apiService } from '@/services/api';
import { errorToastMessage, toast } from '@/lib/feedback';
export function GuidePlacesPicker({
  value,
  onChange,
  compact = false,
  inputProps,
}: {
  value: string;
  onChange: (text: string) => void;
  compact?: boolean;
  inputProps?: { ref: (input: TextInput | null) => void; onFocus: () => void };
}) {
  const [catalog, setCatalog] = useState<{ id: string; name: string; state: string }[]>([]);
  const [mapSearch, setMapSearch] = useState<{
    query: string;
    loading: boolean;
    results: PlaceResult[];
    error: boolean;
  } | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  useEffect(() => () => searchRequest.current?.abort(), []);
  useEffect(() => {
    let active = true;
    apiService
      .getGuidePlaceCatalog()
      .then((rows) => {
        if (active) setCatalog(rows);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  const parts = value.split(',');
  const query = parts[parts.length - 1]?.trim() ?? '';
  const acceptTypedPlace = async () => {
    if (!query || query.length > 120) return;
    const selected = parts
      .slice(0, -1)
      .map((name) => name.trim())
      .filter(Boolean);
    if (selected.length >= 50) {
      toast('Add up to 50 guide places.', 'error');
      return;
    }
    if (!selected.some((name) => name.toLowerCase() === query.toLowerCase())) selected.push(query);
    onChange(selected.join(', ') + ', ');
    searchRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    setMapSearch({ query, loading: true, results: [], error: false });
    try {
      const results = await searchPlaces(query, controller.signal);
      if (!controller.signal.aborted) setMapSearch({ query, loading: false, results, error: false });
    } catch {
      if (!controller.signal.aborted) setMapSearch({ query, loading: false, results: [], error: true });
    }
  };
  return (
    <View style={s.box}>
      <Text style={[s.label, compact && s.compactLabel]}>Places you guide</Text>
      <View style={s.inputRow}>
        <TextInput
          {...inputProps}
          accessibilityLabel="Guide places"
          style={[s.input, compact && s.compactInput, { flex: 1, minWidth: 0 }]}
          value={value}
          onChangeText={onChange}
          placeholder="Search or type places, separated by commas"
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Accept typed guide place${query ? `: ${query}` : ''}`}
          accessibilityState={{ disabled: !query || query.length > 120 }}
          disabled={!query || query.length > 120}
          onPress={() => void acceptTypedPlace()}
          style={[s.tick, !query && { opacity: 0.4 }]}
        >
          <Check size={20} color="#166534" />
        </Pressable>
      </View>
      {mapSearch ? (
        <View style={s.mapResult}>
          <Text style={s.help}>
            Accepted exactly as typed: {mapSearch.query}. Save your profile to keep this place.
          </Text>
          {mapSearch.loading ? (
            <ActivityIndicator accessibilityLabel="Searching typed guide place on map" />
          ) : (
            <>
              <Text style={s.help}>
                {mapSearch.error
                  ? 'Map search is unavailable. Your typed place is still accepted.'
                  : mapSearch.results.length
                    ? `Map matches: ${mapSearch.results.map((place) => place.name).join(', ')}. These do not change your saved place name.`
                    : 'No map match found. Your typed place is still accepted.'}
              </Text>
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`Search map for ${mapSearch.query}`}
                style={s.mapLink}
                onPress={() =>
                  void Linking.openURL(
                    `https://www.openstreetmap.org/search?query=${encodeURIComponent(mapSearch.query)}`,
                  ).catch(() => toast('Could not open the map search.', 'error'))
                }
              >
                <Text style={s.mapLinkText}>Open map search for {mapSearch.query}</Text>
              </Pressable>
            </>
          )}
        </View>
      ) : null}
      {query.trim()
        ? catalog
            .filter(
              (p) =>
                p.name.toLowerCase() !== query.trim().toLowerCase() &&
                `${p.name} ${p.state}`.toLowerCase().includes(query.trim().toLowerCase()),
            )
            .slice(0, 8)
            .map((p) => (
              <Pressable
                key={p.id}
                accessibilityRole="button"
                onPress={() => {
                  const selected = parts
                    .slice(0, -1)
                    .map((n) => n.trim())
                    .filter(Boolean);
                  if (!selected.some((n) => n.toLowerCase() === p.name.toLowerCase())) selected.push(p.name);
                  onChange(selected.join(', ') + ', ');
                }}
                style={s.option}
              >
                <Text style={s.label}>{p.name}</Text>
                <Text style={s.help}>{p.state}</Text>
              </Pressable>
            ))
        : null}
      <Text style={s.help}>
        Choose a suggestion or tap the tick to accept your exact text and search the map. Add more places with commas.
        Use the same place names as the trip.
      </Text>
    </View>
  );
}
export function GuideCoverageSettings({ places, saved }: { places: string[]; saved: () => Promise<unknown> }) {
  const [value, setValue] = useState(places.join(', '));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await apiService.updateMyGuidePlaces(
        value
          .split(',')
          .map((n) => n.trim())
          .filter(Boolean),
      );
      toast('Places saved. Changed guide assignments require a fresh review.', 'success');
      await saved();
    } catch (e) {
      toast(errorToastMessage(e, 'Could not update guide places.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={s.panel}>
      <GuidePlacesPicker value={value} onChange={setValue} />
      <Pressable accessibilityRole="button" disabled={busy} onPress={() => void save()} style={s.button}>
        <Text style={s.white}>{busy ? 'Saving…' : 'Save guide places'}</Text>
      </Pressable>
    </View>
  );
}
const s = StyleSheet.create({
  panel: { padding: 16, backgroundColor: '#fff', borderRadius: 14, gap: 12, marginBottom: 16 },
  box: { gap: 8 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  tick: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#bbf7d0',
    backgroundColor: '#f0fdf4',
  },
  mapResult: { gap: 6, padding: 10, backgroundColor: '#f8fafc', borderRadius: 8 },
  mapLink: { minHeight: 44, justifyContent: 'center' },
  mapLinkText: { fontSize: 13, color: '#2563eb', fontWeight: '600' },
  label: { color: '#0f172a', fontWeight: '700' },
  input: { padding: 12, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 9, color: '#0f172a' },
  compactLabel: { fontSize: 12, color: '#64748b', fontWeight: '600' },
  compactInput: { minHeight: 44, padding: 10, fontSize: 15, borderRadius: 8 },
  help: { color: '#64748b', fontSize: 12, lineHeight: 18 },
  option: { padding: 10, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 8 },
  button: { padding: 12, borderRadius: 8, backgroundColor: '#2563eb', alignSelf: 'flex-start' },
  white: { color: '#fff', fontWeight: '700' },
});
