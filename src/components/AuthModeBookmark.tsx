import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';

export function AuthModeBookmark({ label, action }: { label: string; action: string }) {
  return (
    <LinearGradient
      colors={['#081635', '#1D4ED8']}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 0 }}
      style={styles.button}
    >
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.action}>{action} →</Text>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  // The background participates in layout and grows with both text rows,
  // including Android font scaling and wrapped translations.
  button: {
    flexShrink: 0,
    minHeight: 76,
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#93C5FD',
    justifyContent: 'center',
    alignItems: 'stretch',
    gap: 4,
  },
  label: {
    flexShrink: 0,
    color: '#BFDBFE',
    fontSize: 12,
    textAlign: 'center',
    includeFontPadding: true,
  },
  action: {
    flexShrink: 0,
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
    textAlign: 'center',
    includeFontPadding: true,
  },
});
