import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Linking, Alert } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import Constants from 'expo-constants';
import { useTheme } from '../../src/context/ThemeContext';

/**
 * Privacy & permissions — plain-language summary of what this app accesses
 * and why. This is an in-app summary, NOT a substitute for the published
 * privacy policy / terms (linked below when configured). It must stay
 * truthful: every permission listed here is one the code actually requests,
 * and anything not listed (location, contacts, photo library) is not used.
 */
const SECTIONS = [
  {
    title: 'What the app accesses',
    body: [
      'Your restaurant account data — orders, menu, inventory, staff, customers and reports for the outlet you select — fetched from the MSRM server over an encrypted connection.',
      'On this device, the app caches the menu and tables and stores orders taken while offline, so the POS keeps working without internet. Queued orders sync when connectivity returns.',
      'Login tokens are stored in the device secure store, not in plain storage.',
    ],
  },
  {
    title: 'Permissions and why',
    body: [
      'Camera — only to scan table QR codes. No photos are taken or uploaded.',
      'Microphone — only when you use voice input in the assistant.',
      'Notifications — order, stock and approval alerts. You can turn these off in device settings; the app still works.',
      'Biometrics (Face ID / fingerprint) — optional app unlock, checked by your device. MSRM never receives your biometric data.',
      'The app does not use your location, contacts or photo library.',
    ],
  },
  {
    title: 'Your data',
    body: [
      'Customer and staff data you enter belongs to your business and is processed to run your restaurant operations.',
      'Signing out clears the session on this device. Offline orders that have not synced yet stay queued on the device until they sync or are re-entered — check the sync bar before handing the device over.',
    ],
  },
];

export default function PolicyScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const privacyUrl = Constants.expoConfig?.extra?.privacyPolicyUrl;

  const openPrivacy = async () => {
    if (!privacyUrl) return;
    try {
      await Linking.openURL(privacyUrl);
    } catch {
      Alert.alert('Could not open link', 'The privacy policy page could not be opened. Check your connection and try again.');
    }
  };

  return (
    <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
      <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
        <TouchableOpacity
          onPress={() => router.back()}
          style={s.backBtn}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityLabel="Go back"
        >
          <Ionicons name="chevron-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={[s.title, { color: colors.text }]}>Privacy & Permissions</Text>
      </View>
      <ScrollView contentContainerStyle={s.content}>
        {SECTIONS.map((section) => (
          <View key={section.title} style={s.section}>
            <Text style={[s.sectionTitle, { color: colors.text }]}>{section.title}</Text>
            {section.body.map((line) => (
              <Text key={line} style={[s.body, { color: colors.textMuted }]}>{line}</Text>
            ))}
          </View>
        ))}
        {!!privacyUrl && (
          <TouchableOpacity
            onPress={openPrivacy}
            style={[s.linkBtn, { borderColor: colors.border, backgroundColor: colors.card }]}
            accessibilityLabel="Open the full privacy policy in your browser"
          >
            <Ionicons name="open-outline" size={18} color={colors.text} />
            <Text style={[s.linkText, { color: colors.text }]}>Full privacy policy (opens in browser)</Text>
          </TouchableOpacity>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  backBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 18, fontWeight: '800' },
  content: { padding: 20, paddingBottom: 40, gap: 24 },
  section: { gap: 8 },
  sectionTitle: { fontSize: 16, fontWeight: '700' },
  body: { fontSize: 14, lineHeight: 21 },
  linkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 16,
    borderWidth: 1,
    borderRadius: 12,
  },
  linkText: { fontSize: 14, fontWeight: '600', flex: 1 },
});
