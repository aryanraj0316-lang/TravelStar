import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

export function AuthModeBookmark({ label, action }: { label: string; action: string }) {
  return (
    <View style={styles.footer}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.action}>{action}{' \u2192'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  footer: {
    flexShrink: 0,
    minHeight: 48,
    paddingVertical: 12,
    paddingHorizontal: 8,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    columnGap: 6,
    rowGap: 4,
  },
  label: {
    flexShrink: 1,
    color: '#64748B',
    fontSize: 13,
    textAlign: 'center',
    includeFontPadding: true,
  },
  action: {
    flexShrink: 1,
    maxWidth: '100%',
    color: '#0B63E5',
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'center',
    includeFontPadding: true,
  },
});
