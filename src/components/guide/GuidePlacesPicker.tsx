import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { apiService } from '@/services/api';
import { errorToastMessage, toast } from '@/lib/feedback';
export function GuidePlacesPicker({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const [catalog, setCatalog] = useState<{ id: string; name: string; state: string }[]>([]);
  const [query, setQuery] = useState('');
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
  const names = value
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  return (
    <View style={s.box}>
      <Text style={s.label}>Places you guide</Text>
      <TextInput
        accessibilityLabel="Guide places"
        style={s.input}
        value={value}
        onChangeText={onChange}
        placeholder="Select places below, or enter exact place names separated by commas"
      />
      <TextInput
        accessibilityLabel="Search guide place catalog"
        style={s.input}
        value={query}
        onChangeText={setQuery}
        placeholder="Search standard city names"
      />
      {query.trim()
        ? catalog
            .filter((p) => `${p.name} ${p.state}`.toLowerCase().includes(query.trim().toLowerCase()))
            .slice(0, 8)
            .map((p) => (
              <Pressable
                key={p.id}
                accessibilityRole="button"
                onPress={() => {
                  if (!names.some((n) => n.toLowerCase() === p.name.toLowerCase()))
                    onChange([...names, p.name].join(', '));
                  setQuery('');
                }}
                style={s.option}
              >
                <Text style={s.label}>{p.name}</Text>
                <Text style={s.help}>
                  {p.state}
                </Text>
              </Pressable>
            ))
        : null}
      <Text style={s.help}>
        Known city aliases are treated as the same place. Other towns require the same exact name used on the trip. Saved
        geographic service areas also apply.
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
  label: { color: '#0f172a', fontWeight: '700' },
  input: { padding: 12, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 9, color: '#0f172a' },
  help: { color: '#64748b', fontSize: 12, lineHeight: 18 },
  option: { padding: 10, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 8 },
  button: { padding: 12, borderRadius: 8, backgroundColor: '#2563eb', alignSelf: 'flex-start' },
  white: { color: '#fff', fontWeight: '700' },
});
