import React, { useEffect, useRef } from 'react';
import { Image, Pressable, StyleSheet, Text, View, type TextInput } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { Button, Input } from '@/components/ui';
import { readStoryMedia } from '@/lib/story-upload';
import { errorToastMessage, toast } from '@/lib/feedback';
import type { GuideIdentityInput } from '@/types/api';
import { GuideFormValidationError, guideIdentityIssues } from '@/lib/guide-form-validation';

type Photo = GuideIdentityInput['document'] & { uri: string };
export interface GuideIdentityDraft {
  documentType: GuideIdentityInput['documentType'];
  documentNumber: string;
  aadhaarMasked: boolean;
  document: Photo | null;
  portrait: Photo | null;
  consent: boolean;
}
export const emptyGuideIdentity = (): GuideIdentityDraft => ({
  documentType: 'AADHAAR',
  documentNumber: '',
  aadhaarMasked: false,
  document: null,
  portrait: null,
  consent: false,
});
export function identitySubmission(value: GuideIdentityDraft): GuideIdentityInput {
  const issues = guideIdentityIssues(value);
  if (issues.length) throw new GuideFormValidationError(issues);
  if (!value.document || !value.portrait)
    throw new GuideFormValidationError(['Upload your ID document and a separate recent portrait.']);
  return {
    documentType: value.documentType,
    documentNumber: value.documentNumber.trim(),
    aadhaarMasked: value.aadhaarMasked,
    document: { contentType: value.document.contentType, base64: value.document.base64 },
    portrait: { contentType: value.portrait.contentType, base64: value.portrait.base64 },
    consent: true,
    consentVersion: 'guide-identity-full-number-2026-12-10',
  };
}
const types = [
  ['AADHAAR', 'Aadhaar'],
  ['PASSPORT', 'Passport'],
  ['DRIVING_LICENSE', 'Driving licence'],
  ['VOTER_ID', 'Voter ID'],
] as const;
export function GuideIdentityForm({
  value,
  onChange,
  disabled = false,
  compact = false,
  inputProps,
}: {
  value: GuideIdentityDraft;
  onChange: (value: GuideIdentityDraft) => void;
  disabled?: boolean;
  compact?: boolean;
  inputProps?: { ref: (input: TextInput | null) => void; onFocus: () => void };
}) {
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);
  const pick = async (field: 'document' | 'portrait') => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.8,
        base64: true,
        allowsEditing: field === 'portrait',
        ...(field === 'portrait' ? { aspect: [1, 1] as [number, number] } : {}),
      });
      if (result.canceled || !result.assets[0]) return;
      const asset = result.assets[0];
      if (
        (asset.fileSize ?? 0) > 3 * 1024 * 1024 ||
        asset.width > 4096 ||
        asset.height > 4096 ||
        asset.width * asset.height > 12_000_000
      )
        throw new GuideFormValidationError(['Choose a photo under 3 MB and 4096 pixels per side.']);
      const mime = asset.mimeType ?? (asset.base64?.startsWith('iVBORw0KGgo') ? 'image/png' : 'image/jpeg');
      if (mime !== 'image/jpeg' && mime !== 'image/png')
        throw new GuideFormValidationError(['Please choose a JPEG or PNG image.']);
      const image = asset.base64 ? { base64: asset.base64, contentType: mime } : await readStoryMedia(asset.uri, mime);
      if (image.base64.length > 4 * 1024 * 1024) throw new GuideFormValidationError(['Choose a photo under 3 MB.']);
      if (field === 'document' && latest.current.documentType !== value.documentType) return;
      onChange({ ...latest.current, [field]: { uri: asset.uri, base64: image.base64, contentType: mime } });
    } catch (error) {
      toast(
        error instanceof GuideFormValidationError
          ? error.message
          : errorToastMessage(error, 'This image could not be opened. Please choose another JPEG or PNG photograph.'),
        'error',
      );
    }
  };
  return (
    <View style={[s.panel, compact && s.compactPanel]}>
      <Text style={s.heading}>Identity documents · required</Text>
      <Text style={s.body}>
        Submit a clear government ID and a separate recent portrait. These are private review documents, not public
        profile photos.
      </Text>
      <View style={s.choices}>
        {types.map(([id, label]) => (
          <Pressable
            key={id}
            disabled={disabled}
            accessibilityRole="radio"
            accessibilityState={{ checked: value.documentType === id, disabled }}
            onPress={() =>
              onChange({ ...value, documentType: id, documentNumber: '', document: null, aadhaarMasked: false })
            }
            style={[s.choice, value.documentType === id && s.selected]}
          >
            <Text style={s.body}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <Input
        {...inputProps}
        label={value.documentType === 'AADHAAR' ? 'Full Aadhaar number (12 digits)' : 'Government ID number'}
        value={value.documentNumber}
        onChangeText={(documentNumber) => onChange({ ...value, documentNumber })}
        maxLength={value.documentType === 'AADHAAR' ? 12 : 32}
        keyboardType={value.documentType === 'AADHAAR' ? 'number-pad' : 'default'}
        autoCapitalize="characters"
        autoCorrect={false}
        editable={!disabled}
      />
      {value.documentType === 'AADHAAR' ? (
        <>
          <Text style={s.body}>
            Use a masked Aadhaar image: the first eight digits must be covered before upload. Do not upload an unmasked
            Aadhaar.
          </Text>
          <Pressable
            disabled={disabled}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: value.aadhaarMasked }}
            onPress={() => onChange({ ...value, aadhaarMasked: !value.aadhaarMasked })}
            style={s.check}
          >
            <Text style={s.body}>
              {value.aadhaarMasked ? '☑' : '☐'} My Aadhaar image has its first eight digits masked.
            </Text>
          </Pressable>
        </>
      ) : null}
      {(['document', 'portrait'] as const).map((field) => (
        <View key={field} style={s.photo}>
          <Text style={s.heading}>{field === 'document' ? 'ID document image' : 'Your recent portrait'}</Text>
          {value[field] ? (
            <Image
              source={{ uri: value[field].uri }}
              style={s.preview}
              resizeMode="contain"
              accessibilityLabel={field === 'document' ? 'Selected ID document preview' : 'Selected portrait preview'}
            />
          ) : null}
          <Button
            size={compact ? 'sm' : 'md'}
            label={value[field] ? 'Replace image' : 'Choose image'}
            onPress={() => void pick(field)}
            disabled={disabled}
          />
        </View>
      ))}
      <Pressable
        disabled={disabled}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: value.consent }}
        onPress={() => onChange({ ...value, consent: !value.consent })}
        style={s.check}
      >
        <Text style={s.body}>
          {value.consent ? '☑' : '☐'} I consent to Yatrenzo storing my full ID number and these documents encrypted for
          manual guide verification. Only me and authorized administrators may access them. The full number and images
          are removed within 30 days after approval, or within 90 days if not reviewed; account deletion also removes
          them.
        </Text>
      </Pressable>
    </View>
  );
}
const s = StyleSheet.create({
  panel: { gap: 14, backgroundColor: '#f1f5f9', borderRadius: 12, padding: 16, marginVertical: 12 },
  compactPanel: { gap: 10, padding: 12, marginVertical: 0, marginHorizontal: 16, borderRadius: 8 },
  heading: { fontSize: 15, fontWeight: '700', color: '#172554' },
  body: { fontSize: 13, lineHeight: 20, color: '#334155' },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { padding: 10, borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, backgroundColor: '#fff' },
  selected: { borderColor: '#2563eb', backgroundColor: '#dbeafe' },
  photo: { gap: 9 },
  preview: { width: '100%', height: 170, borderRadius: 8, backgroundColor: '#e2e8f0' },
  check: { paddingVertical: 8 },
});
