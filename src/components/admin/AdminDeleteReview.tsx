import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { apiService, type AdminDeletionPreview, type AdminDeletionType } from '@/services/api';
import { errorToastMessage, toast } from '@/lib/feedback';

export function AdminDeleteReview({
  token,
  type,
  id,
  close,
  deleted,
  mode = 'delete',
}: {
  token: string;
  type: AdminDeletionType;
  id: string;
  close: () => void;
  deleted: () => Promise<unknown>;
  mode?: 'delete' | 'lifecycle';
}) {
  const [preview, setPreview] = useState<AdminDeletionPreview | null>(null);
  const [step, setStep] = useState(1);
  const [confirmation, setConfirmation] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const previewRequest =
      mode === 'lifecycle'
        ? apiService.previewAdminLifecycle(token, type, id)
        : apiService.previewAdminDeletion(token, type, id);
    previewRequest
      .then((value) => {
        if (active) setPreview(value);
      })
      .catch((e) => {
        if (active) setError(errorToastMessage(e, 'Could not review this record.'));
      });
    return () => {
      active = false;
    };
  }, [token, type, id, mode]);
  const remove = async () => {
    if (busy || !preview?.ticket || confirmation !== preview.confirmation || !password || step !== 3) return;
    setBusy(true);
    setError('');
    const suppliedPassword = password;
    setPassword('');
    try {
      const confirmAction = mode === 'lifecycle' ? apiService.confirmAdminLifecycle : apiService.confirmAdminDeletion;
      const result = await confirmAction(token, type, id, {
        ticket: preview.ticket,
        confirmation,
        password: suppliedPassword,
      });
      if (!result?.deleted) throw new Error('Deletion was not confirmed.');
    } catch (e) {
      setError(errorToastMessage(e, 'Deletion failed. Close this window and review the record again.'));
      setBusy(false);
      return;
    }
    toast(mode === 'lifecycle' ? 'Access settings updated.' : 'Record permanently deleted.', 'success');
    close();
    await deleted();
  };
  return (
    <Modal
      visible
      transparent
      animationType="none"
      onRequestClose={() => {
        if (!busy) close();
      }}
    >
      <View style={s.backdrop}>
        <View style={s.panel}>
          <Text style={s.eyebrow}>
            {mode === 'lifecycle' ? 'ACCESS REVIEW' : 'DELETION REVIEW'} · STEP {step} OF 3
          </Text>
          <Text accessibilityRole="header" style={s.title}>
            {mode === 'lifecycle'
              ? (preview?.actionLabel ?? 'Manage access')
              : type === 'USER'
                ? 'Delete account'
                : type === 'GUIDE'
                  ? 'Delete guide listing'
                  : 'Delete record'}
          </Text>
          <ScrollView contentContainerStyle={s.body}>
            {!preview && !error ? <ActivityIndicator /> : null}
            {preview ? (
              <>
                <Text style={s.name}>{preview.title}</Text>
                <Text selectable style={s.meta}>
                  {type} · {id}
                </Text>
                {step === 1 ? (
                  <>
                    <Text style={s.label}>What will be removed</Text>
                    {preview.impact.map((item) => (
                      <Text key={item} style={s.text}>
                        {item}
                      </Text>
                    ))}
                    <Text style={s.warning}>
                      {mode === 'lifecycle'
                        ? 'This action preserves records and can be reversed through this menu.'
                        : type === 'GUIDE'
                          ? 'The listing and the guide history described above are permanently deleted.'
                          : 'Deletion is permanent. Use Demo Mode to restrict visibility while preserving the record.'}
                    </Text>
                    {preview.blockers.map((item) => (
                      <Text key={item} style={s.warning}>
                        {item}
                      </Text>
                    ))}
                  </>
                ) : step === 2 ? (
                  <>
                    <Text style={s.label}>Verify the exact record</Text>
                    <Text style={s.text}>Type the entire phrase below, including the record ID.</Text>
                    <Text selectable style={s.name}>
                      {preview.confirmation}
                    </Text>
                    <TextInput
                      accessibilityLabel="Deletion confirmation phrase"
                      autoCapitalize="none"
                      autoCorrect={false}
                      value={confirmation}
                      onChangeText={setConfirmation}
                      style={s.input}
                    />
                  </>
                ) : (
                  <>
                    <Text style={s.label}>Verify your admin identity</Text>
                    <Text style={s.text}>
                      Re-enter the admin portal password to confirm this action. This does not use the selected account password.
                    </Text>
                    <TextInput
                      accessibilityLabel="Admin password for deletion"
                      secureTextEntry
                      autoCapitalize="none"
                      autoCorrect={false}
                      value={password}
                      onChangeText={setPassword}
                      style={s.input}
                      editable={!busy}
                    />
                  </>
                )}
              </>
            ) : null}
            {error ? (
              <Text accessibilityRole="alert" style={s.warning}>
                {error}
              </Text>
            ) : null}
          </ScrollView>
          <View style={s.actions}>
            <Pressable accessibilityRole="button" disabled={busy} onPress={close} style={s.secondary}>
              <Text>Cancel</Text>
            </Pressable>
            {step > 1 ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => {
                  setPassword('');
                  setStep(step - 1);
                }}
                style={s.secondary}
              >
                <Text>Back</Text>
              </Pressable>
            ) : null}
            {preview?.canDelete ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy || (step === 2 && confirmation !== preview.confirmation) || (step === 3 && !password)}
                onPress={() => {
                  if (step < 3) setStep(step + 1);
                  else void remove();
                }}
                style={[
                  s.primary,
                  (busy || (step === 2 && confirmation !== preview.confirmation) || (step === 3 && !password)) &&
                    s.disabled,
                ]}
              >
                <Text style={s.primaryText}>
                  {busy
                    ? 'Saving…'
                    : step === 3
                      ? mode === 'lifecycle'
                        ? (preview.actionLabel ?? 'Confirm action')
                        : 'Permanently delete'
                      : 'Continue'}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}
const s = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15,23,42,0.5)',
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  panel: {
    width: '100%',
    maxWidth: 620,
    maxHeight: '90%',
    padding: 24,
    backgroundColor: '#fff',
    borderRadius: 18,
    gap: 12,
  },
  eyebrow: { color: '#64748b', fontSize: 12, fontWeight: '700' },
  title: { fontSize: 24, fontWeight: '800', color: '#0f172a' },
  body: { gap: 12, paddingVertical: 12 },
  name: { fontWeight: '700', color: '#0f172a', fontSize: 16 },
  meta: { fontSize: 12, color: '#64748b' },
  label: { fontWeight: '700', color: '#334155' },
  text: { color: '#475569', lineHeight: 22 },
  warning: { color: '#991b1b', backgroundColor: '#fff1f2', padding: 12, borderRadius: 8, lineHeight: 21 },
  input: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 12, color: '#0f172a' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 },
  secondary: { padding: 12, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8 },
  primary: { padding: 12, borderRadius: 8, backgroundColor: '#b91c1c' },
  primaryText: { color: '#fff', fontWeight: '700' },
  disabled: { opacity: 0.4 },
});
