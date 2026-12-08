import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import ArrowLeft from 'lucide-react-native/icons/arrow-left';
import Check from 'lucide-react-native/icons/check';
import { apiService } from '@/services/api';
import { useApp } from '@/store/AppContext';
import { C, MIN_TOUCH_TARGET } from '@/theme/tokens';
import type { TravellerDetails, TravellerGender, TravellerIdType } from '@/types/api';

type Draft = {
  fullName: string;
  age: string;
  gender: TravellerGender | null;
  phone: string;
  emergencyContactName: string;
  emergencyContactPhone: string;
  idType: TravellerIdType | null;
  idNumber: string;
};

type FieldErrors = Partial<Record<keyof Draft, string>>;

const genders: TravellerGender[] = ['Male', 'Female', 'Other'];
const idTypes: { value: TravellerIdType; label: string }[] = [
  { value: 'AADHAAR', label: 'Aadhaar' },
  { value: 'PASSPORT', label: 'Passport' },
  { value: 'DRIVING_LICENCE', label: 'Driving licence' },
  { value: 'VOTER_ID', label: 'Voter ID' },
  { value: 'PAN', label: 'PAN card' },
];
const phonePattern = /^\+?[0-9][0-9 -]{6,18}[0-9]$/;
const idPattern = /^[A-Za-z0-9 -]{4,30}$/;

function makeDraft(details: TravellerDetails | null | undefined, profile: ReturnType<typeof useApp>['profile']): Draft {
  return {
    fullName: details?.fullName ?? profile.name ?? '',
    age: details?.age != null ? String(details.age) : '',
    gender:
      details?.gender ??
      (genders.includes(profile.gender as TravellerGender) ? (profile.gender as TravellerGender) : null),
    phone: details?.phone ?? profile.phoneNumber ?? '',
    emergencyContactName: details?.emergencyContactName ?? '',
    emergencyContactPhone: details?.emergencyContactPhone ?? profile.emergencyContact ?? '',
    idType: details?.idType ?? null,
    idNumber: details?.idNumber ?? '',
  };
}

function normalizePhone(value: string) {
  const digits = value.replace(/\D/g, '');
  return digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
}

function validate(draft: Draft): FieldErrors {
  const errors: FieldErrors = {};
  if (draft.fullName.trim().length < 2) errors.fullName = 'Enter the full name shown on your ID.';
  const age = Number(draft.age);
  if (!draft.age.trim() || !Number.isInteger(age) || age < 0 || age > 120) errors.age = 'Enter a valid age.';
  if (!draft.gender) errors.gender = 'Choose a gender.';
  if (!phonePattern.test(draft.phone.trim())) errors.phone = 'Enter a valid phone number.';
  if (draft.emergencyContactName.trim().length < 2) errors.emergencyContactName = 'Enter the contact’s name.';
  if (!phonePattern.test(draft.emergencyContactPhone.trim()))
    errors.emergencyContactPhone = 'Enter a valid phone number.';
  else if (normalizePhone(draft.phone) === normalizePhone(draft.emergencyContactPhone)) {
    errors.emergencyContactPhone = 'Use a different number for your emergency contact.';
  }
  if (!draft.idType) errors.idType = 'Choose an ID type.';
  if (!idPattern.test(draft.idNumber.trim())) errors.idNumber = 'Enter a valid ID number.';
  return errors;
}

export default function TravellerProfileScreen() {
  const router = useRouter();
  const { isLoggedIn, profile, updateProfile } = useApp();
  const editedRef = useRef(false);
  const [draft, setDraft] = useState<Draft>(() => makeDraft(profile.travellerDetails, profile));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [loadingSaved, setLoadingSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    if (!isLoggedIn) return;
    let active = true;
    setLoadingSaved(true);
    void apiService
      .getProfile()
      .then((remoteProfile) => {
        if (!active || !remoteProfile || editedRef.current) return;
        setDraft(makeDraft(remoteProfile.travellerDetails, remoteProfile));
      })
      .catch(() => {
        // Existing account name and phone remain available if profile refresh is offline.
      })
      .finally(() => {
        if (active) setLoadingSaved(false);
      });
    return () => {
      active = false;
    };
  }, [isLoggedIn, profile.id]);

  const setValue = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    editedRef.current = true;
    setSavedNotice(false);
    setSaveError(null);
    setDraft((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined }));
  };

  const save = async () => {
    if (saving) return;
    const nextErrors = validate(draft);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setSaveError('Please correct the highlighted fields.');
      return;
    }

    const details: TravellerDetails = {
      fullName: draft.fullName.trim(),
      age: Number(draft.age),
      gender: draft.gender!,
      phone: draft.phone.trim(),
      emergencyContactName: draft.emergencyContactName.trim(),
      emergencyContactPhone: draft.emergencyContactPhone.trim(),
      idType: draft.idType!,
      idNumber: draft.idNumber.trim(),
    };

    setSaving(true);
    setSaveError(null);
    try {
      const saved = await updateProfile({ travellerDetails: details });
      if (!saved) {
        setSaveError('Your details could not be saved. Please try again.');
        return;
      }
      setDraft(makeDraft(saved.travellerDetails, saved));
      editedRef.current = false;
      setSavedNotice(true);
    } catch {
      setSaveError('Your details could not be saved. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          <TouchableOpacity
            onPress={() => router.back()}
            style={styles.backButton}
            accessibilityRole="button"
            accessibilityLabel="Go back"
          >
            <ArrowLeft size={20} color={C.text} />
            <Text style={styles.backText}>Profile</Text>
          </TouchableOpacity>

          <View style={styles.headingBlock}>
            <Text style={styles.eyebrow}>YOUR ACCOUNT</Text>
            <Text style={styles.title}>Traveller booking details</Text>
            <Text style={styles.description}>
              Save these once to use them automatically for future solo bookings. Edit them here any time; companion
              details are still collected when you book for others.
            </Text>
          </View>

          <View style={styles.privacyNote}>
            <Text style={styles.privacyTitle}>Private to your account</Text>
            <Text style={styles.privacyText}>
              Your ID details are encrypted when stored. When you book, the traveller details you submit are shared with
              that trip’s organizer.
            </Text>
          </View>

          {loadingSaved ? <Text style={styles.loadingText}>Checking for saved details…</Text> : null}

          <View style={styles.formCard}>
            <Text style={styles.sectionTitle}>Identity</Text>
            <TextField
              label="Full name (as on ID)"
              value={draft.fullName}
              onChangeText={(v) => setValue('fullName', v)}
              error={errors.fullName}
              autoCapitalize="words"
            />

            <View style={styles.twoColumns}>
              <View style={styles.column}>
                <TextField
                  label="Age"
                  value={draft.age}
                  onChangeText={(v) => setValue('age', v.replace(/[^0-9]/g, ''))}
                  error={errors.age}
                  keyboardType="number-pad"
                  maxLength={3}
                />
              </View>
              <View style={styles.column}>
                <FieldLabel>Gender</FieldLabel>
                <View style={styles.chips}>
                  {genders.map((gender) => (
                    <Choice
                      key={gender}
                      label={gender}
                      selected={draft.gender === gender}
                      onPress={() => setValue('gender', gender)}
                    />
                  ))}
                </View>
                {errors.gender ? <Text style={styles.errorText}>{errors.gender}</Text> : null}
              </View>
            </View>

            <Text style={styles.sectionTitle}>Contact</Text>
            <TextField
              label="Phone number"
              value={draft.phone}
              onChangeText={(v) => setValue('phone', v)}
              error={errors.phone}
              keyboardType="phone-pad"
              maxLength={20}
            />
            <TextField
              label="Emergency contact name"
              value={draft.emergencyContactName}
              onChangeText={(v) => setValue('emergencyContactName', v)}
              error={errors.emergencyContactName}
              autoCapitalize="words"
            />
            <TextField
              label="Emergency contact number"
              value={draft.emergencyContactPhone}
              onChangeText={(v) => setValue('emergencyContactPhone', v)}
              error={errors.emergencyContactPhone}
              keyboardType="phone-pad"
              maxLength={20}
            />

            <Text style={styles.sectionTitle}>Identity proof</Text>
            <FieldLabel>ID proof type</FieldLabel>
            <View style={styles.chips}>
              {idTypes.map((item) => (
                <Choice
                  key={item.value}
                  label={item.label}
                  selected={draft.idType === item.value}
                  onPress={() => setValue('idType', item.value)}
                />
              ))}
            </View>
            {errors.idType ? <Text style={styles.errorText}>{errors.idType}</Text> : null}
            <TextField
              label="ID number"
              value={draft.idNumber}
              onChangeText={(v) => setValue('idNumber', v)}
              error={errors.idNumber}
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={30}
            />

            {saveError ? (
              <Text style={styles.formError} accessibilityLiveRegion="polite">
                {saveError}
              </Text>
            ) : null}
            {savedNotice ? (
              <View style={styles.successNotice}>
                <Check size={17} color={C.greenText} />
                <Text style={styles.successText}>Your booking details are saved.</Text>
              </View>
            ) : null}

            <TouchableOpacity
              style={[styles.saveButton, saving && styles.disabledButton]}
              onPress={() => void save()}
              disabled={saving}
              accessibilityRole="button"
            >
              {saving ? <ActivityIndicator size="small" color={C.white} /> : null}
              <Text style={styles.saveButtonText}>{saving ? 'Saving…' : 'Save booking details'}</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return <Text style={styles.fieldLabel}>{children}</Text>;
}

function TextField({
  label,
  value,
  onChangeText,
  error,
  ...inputProps
}: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  error?: string;
} & Omit<React.ComponentProps<typeof TextInput>, 'value' | 'onChangeText'>) {
  return (
    <View style={styles.field}>
      <FieldLabel>{label}</FieldLabel>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        style={[styles.input, error ? styles.inputError : null]}
        placeholderTextColor={C.textMuted}
        {...inputProps}
      />
      {error ? <Text style={styles.errorText}>{error}</Text> : null}
    </View>
  );
}

function Choice({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      style={[styles.choice, selected && styles.choiceSelected]}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      accessibilityLabel={label}
    >
      <Text style={[styles.choiceText, selected && styles.choiceTextSelected]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  safeArea: { flex: 1, backgroundColor: C.bg },
  content: {
    width: '100%',
    maxWidth: 820,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 36,
    gap: 18,
  },
  backButton: {
    minHeight: MIN_TOUCH_TARGET,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
  },
  backText: { color: C.textSec, fontSize: 14, fontWeight: '700' },
  headingBlock: { gap: 6, marginTop: 2 },
  eyebrow: { color: C.blueText, fontSize: 11, fontWeight: '800', letterSpacing: 1.1 },
  title: { color: C.text, fontSize: 26, lineHeight: 32, fontWeight: '800' },
  description: { color: C.textSec, fontSize: 14, lineHeight: 21 },
  privacyNote: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    backgroundColor: '#EFF6FF',
    padding: 14,
    gap: 4,
  },
  privacyTitle: { color: '#1E40AF', fontWeight: '800', fontSize: 13 },
  privacyText: { color: '#334E78', fontSize: 12.5, lineHeight: 18 },
  loadingText: { color: C.textSec, fontSize: 12 },
  formCard: { backgroundColor: C.card, borderRadius: 18, borderWidth: 1, borderColor: C.border, padding: 18, gap: 16 },
  sectionTitle: { color: C.text, fontSize: 16, fontWeight: '800', marginTop: 2 },
  field: { gap: 6 },
  fieldLabel: { color: C.textSec, fontSize: 12.5, fontWeight: '700' },
  input: {
    minHeight: MIN_TOUCH_TARGET + 2,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: C.borderGlow,
    backgroundColor: C.card,
    paddingHorizontal: 12,
    color: C.text,
    fontSize: 15,
  },
  inputError: { borderColor: C.redText },
  errorText: { color: C.redText, fontSize: 11.5, fontWeight: '600' },
  twoColumns: { flexDirection: 'row', gap: 14, alignItems: 'flex-start' },
  column: { flex: 1, gap: 6 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: {
    minHeight: MIN_TOUCH_TARGET - 6,
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.borderGlow,
    backgroundColor: C.card,
  },
  choiceSelected: { backgroundColor: C.blue, borderColor: C.blue },
  choiceText: { color: C.text, fontSize: 12.5, fontWeight: '600' },
  choiceTextSelected: { color: C.white },
  formError: { color: C.redText, fontSize: 12.5, textAlign: 'center', fontWeight: '700' },
  successNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    backgroundColor: '#ECFDF5',
    padding: 11,
    borderRadius: 10,
  },
  successText: { color: C.greenText, fontSize: 13, fontWeight: '700' },
  saveButton: {
    minHeight: MIN_TOUCH_TARGET + 6,
    backgroundColor: C.blue,
    borderRadius: 12,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
  },
  disabledButton: { opacity: 0.65 },
  saveButtonText: { color: C.white, fontSize: 15, fontWeight: '800' },
});
