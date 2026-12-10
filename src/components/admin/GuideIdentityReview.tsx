import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { apiService } from '@/services/api';
import type { AdminGuideIdentity } from '@/types/api';
import { errorToastMessage, toast, useConfirm } from '@/lib/feedback';

export function GuideIdentityReview({
  token,
  guideId,
  onReviewed,
  onRejected,
}: {
  token: string;
  guideId: string;
  onReviewed: (submittedAt: string | null) => void;
  onRejected: () => Promise<unknown>;
}) {
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [identity, setIdentity] = useState<AdminGuideIdentity | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const epoch = useRef(0);
  useEffect(
    () => () => {
      epoch.current++;
    },
    [token, guideId],
  );
  const close = () => {
    epoch.current++;
    setOpen(false);
    setIdentity(null);
  };
  const load = async () => {
    const requestEpoch = ++epoch.current;
    setOpen(true);
    setLoading(true);
    setIdentity(null);
    setConfirmed(false);
    setMessage('');
    onReviewed(null);
    try {
      const record = await apiService.getAdminGuideIdentity(token, guideId);
      if (epoch.current !== requestEpoch) return;
      setIdentity(record);
      if (!record)
        setMessage('This applicant has not submitted identity documents. Ask them to complete the guide application.');
      else if (!record.images)
        setMessage('Documents have expired or were removed. New documents are required before a new approval.');
    } catch (error) {
      if (epoch.current === requestEpoch) {
        setMessage(errorToastMessage(error, 'Could not load private documents.'));
        toast('Identity review could not be loaded.', 'error');
      }
    } finally {
      if (epoch.current === requestEpoch) setLoading(false);
    }
  };
  const reject = async (reason: 'UNMASKED_ID' | 'UNCLEAR' | 'MISMATCH') => {
    if (
      !identity ||
      !(await confirm({
        title: 'Reject these documents?',
        message:
          'The stored images will be removed and guide access will be blocked until a new submission is approved.',
        confirmLabel: 'Reject documents',
      }))
    )
      return;
    setRejecting(true);
    try {
      await apiService.rejectAdminGuideIdentity(token, guideId, identity.revision, reason);
      setConfirmed(false);
      onReviewed(null);
      close();
      await onRejected();
      toast('Documents rejected. The applicant can submit replacements.', 'success');
    } catch (error) {
      toast(errorToastMessage(error, 'Could not reject these documents.'), 'error');
    } finally {
      setRejecting(false);
    }
  };
  return (
    <View style={s.panel}>
      <Text style={s.heading}>Private identity review</Text>
      <Text style={s.body}>
        Check the ID name, privately submitted number and recent portrait. This is a manual review, not government
        authentication or automated face verification.
      </Text>
      <Pressable accessibilityRole="button" onPress={() => void load()} style={s.button}>
        <Text style={s.action}>Open ID document and portrait</Text>
      </Pressable>
      {confirmed ? (
        <Text style={s.reviewed}>Current document submission reviewed</Text>
      ) : (
        <Text style={s.body}>Guide approval requires document review.</Text>
      )}
      <Modal visible={open} animationType="none" transparent onRequestClose={close}>
        <View style={s.overlay}>
          <View style={s.dialog}>
            <View style={s.row}>
              <Text style={s.heading}>Confidential guide documents</Text>
              <Pressable accessibilityRole="button" onPress={close} style={s.button}>
                <Text style={s.action}>Close</Text>
              </Pressable>
            </View>
            <ScrollView contentContainerStyle={s.content}>
              {loading ? <ActivityIndicator /> : null}
              {message ? <Text style={s.body}>{message}</Text> : null}
              {identity ? (
                <>
                  <Text style={s.body}>
                    {identity.documentType.replace(/_/g, ' ')} · ending {identity.numberLastFour}
                  </Text>
                  <Text style={s.body}>
                    {identity.documentNumber
                      ? `Full ID number: ${identity.documentNumber}`
                      : 'Full number unavailable (legacy submission or expired documents).'}
                  </Text>
                  <Text style={s.body}>
                    Submitted {new Date(identity.submittedAt).toLocaleString()} · consent recorded
                  </Text>
                  {identity.images ? (
                    <>
                      <Text style={s.heading}>ID document — verify Aadhaar is masked</Text>
                      <Image
                        source={{ uri: identity.images.document }}
                        style={s.document}
                        resizeMode="contain"
                        accessibilityLabel="Confidential applicant ID document"
                      />
                      <Text style={s.heading}>Guide portrait</Text>
                      <Image
                        source={{ uri: identity.images.portrait }}
                        style={s.portrait}
                        resizeMode="contain"
                        accessibilityLabel="Confidential guide portrait"
                      />
                      <Text style={s.body}>
                        Do not approve an unmasked Aadhaar or an unclear or mismatched document. Ask the applicant to
                        replace the documents.
                      </Text>
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: confirmed }}
                        onPress={() => {
                          const next = !confirmed;
                          setConfirmed(next);
                          onReviewed(next ? identity.revision : null);
                        }}
                        style={s.button}
                      >
                        <Text style={s.action}>
                          {confirmed ? '☑' : '☐'} I reviewed both images and the identity details.
                        </Text>
                      </Pressable>
                      <Text style={s.heading}>Reject documents and request replacement</Text>
                      <View style={s.row}>
                        {(['UNMASKED_ID', 'UNCLEAR', 'MISMATCH'] as const).map((reason) => (
                          <Pressable
                            key={reason}
                            disabled={rejecting}
                            accessibilityRole="button"
                            onPress={() => void reject(reason)}
                            style={s.button}
                          >
                            <Text style={s.action}>
                              {reason === 'UNMASKED_ID'
                                ? 'Unmasked Aadhaar'
                                : reason === 'UNCLEAR'
                                  ? 'Unclear images'
                                  : 'Identity mismatch'}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </>
                  ) : null}
                </>
              ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}
const s = StyleSheet.create({
  panel: { gap: 10, paddingVertical: 12 },
  heading: { fontSize: 16, fontWeight: '700', color: '#0f172a' },
  body: { fontSize: 13, lineHeight: 20, color: '#475569' },
  reviewed: { color: '#15803d', fontSize: 13 },
  button: { padding: 12, backgroundColor: '#e2e8f0', borderRadius: 8, alignSelf: 'flex-start' },
  action: { color: '#1e3a8a', fontWeight: '600', fontSize: 13 },
  overlay: { flex: 1, backgroundColor: '#0f172a99', justifyContent: 'center', alignItems: 'center', padding: 20 },
  dialog: { width: '100%', maxWidth: 900, maxHeight: '90%', backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 15 },
  content: { gap: 14, paddingVertical: 18 },
  document: { width: '100%', height: 380, backgroundColor: '#f1f5f9' },
  portrait: { width: '100%', height: 280, backgroundColor: '#f1f5f9' },
});
