/**
 * Announcements — owner inbox for platform announcements/broadcasts.
 * Web AnnouncementsPage/BroadcastPage are super-admin compose screens; the
 * owner-relevant half is reading what was sent to this chain:
 * GET /superadmin/announcements/for-chain/:headOfficeId (tenant-scoped).
 * Route: /(tabs)/announcements — register in more.jsx/_layout by nav track.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, RefreshControl, TouchableOpacity, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { TYPE } from '../../src/constants/typography';
import { useTheme } from '../../src/context/ThemeContext';
import { useAuth } from '../../src/context/AuthContext';
import { canAccessOwner } from '../../src/lib/roles';
import { announcementMeta } from '../../src/lib/growth';
import { useAnnouncements } from '../../src/hooks/useGrowth';

export default function AnnouncementsScreen() {
  const { colors } = useTheme();
  const { user } = useAuth();
  const { announcements, hasChain, isLoading, isError, isRefetching, refetch } = useAnnouncements();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(async () => { setRefreshing(true); await refetch(); setRefreshing(false); }, [refetch]);

  return (
    <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
      <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={12} accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={[s.headerTitle, { color: colors.text }]}>Announcements</Text>
        <View style={{ width: 24 }} />
      </View>

      {!canAccessOwner(user?.role) ? (
        <View style={s.center}>
          <Ionicons name="lock-closed-outline" size={44} color={colors.textMuted} />
          <Text style={[s.stateText, { color: colors.textMuted }]}>Announcements are for owners and managers.</Text>
        </View>
      ) : !hasChain ? (
        <View style={s.center}>
          <Ionicons name="business-outline" size={44} color={colors.textMuted} />
          <Text style={[s.stateText, { color: colors.textMuted }]}>
            No restaurant chain is linked to this account, so there is no announcement inbox to show.
          </Text>
        </View>
      ) : isLoading ? (
        <View style={s.center}><ActivityIndicator size="large" color={colors.accent} /></View>
      ) : isError ? (
        <View style={s.center}>
          <Ionicons name="cloud-offline-outline" size={44} color={colors.textMuted} />
          <Text style={[s.stateText, { color: colors.textMuted }]}>Could not load announcements.</Text>
          <TouchableOpacity style={[s.retryBtn, { backgroundColor: colors.accent }]} onPress={refetch}>
            <Text style={s.retryText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={s.scroll}
          refreshControl={<RefreshControl refreshing={refreshing || isRefetching} onRefresh={onRefresh} tintColor={colors.accent} />}
        >
          {announcements.length === 0 ? (
            <View style={s.center}>
              <Ionicons name="megaphone-outline" size={44} color={colors.textMuted} />
              <Text style={[s.stateText, { color: colors.textMuted }]}>No announcements for your restaurant right now.</Text>
            </View>
          ) : announcements.map((a) => {
            const meta = announcementMeta(a.type);
            return (
              <View key={a.id} style={[s.card, { backgroundColor: colors.card, borderColor: colors.border, borderLeftColor: meta.color }]}>
                <View style={s.cardTop}>
                  <Ionicons name={meta.icon} size={18} color={meta.color} />
                  <Text style={[s.badge, { color: meta.color }]}>{meta.label}</Text>
                  <Text style={[s.date, { color: colors.textMuted }]}>
                    {a.created_at ? new Date(a.created_at).toLocaleDateString() : ''}
                  </Text>
                </View>
                <Text style={[s.title, { color: colors.text }]}>{a.title}</Text>
                <Text style={[s.body, { color: colors.textSecondary }]}>{a.message}</Text>
                {a.expires_at ? (
                  <Text style={[s.expiry, { color: colors.textMuted }]}>Valid until {new Date(a.expires_at).toLocaleDateString()}</Text>
                ) : null}
              </View>
            );
          })}
          <View style={{ height: 32 }} />
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingVertical: 14, borderBottomWidth: 1 },
  headerTitle: { ...TYPE.h2 },
  scroll: { padding: 16, gap: 12 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 12 },
  stateText: { ...TYPE.body, textAlign: 'center' },
  retryBtn: { paddingHorizontal: 24, paddingVertical: 10, borderRadius: 8 },
  retryText: { color: '#fff', fontWeight: '700' },
  card: { borderWidth: 1, borderLeftWidth: 4, borderRadius: 12, padding: 16, gap: 6 },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  badge: { ...TYPE.caption, fontWeight: '800', textTransform: 'uppercase' },
  date: { ...TYPE.caption, marginLeft: 'auto' },
  title: { ...TYPE.bodyMed, fontWeight: '700' },
  body: { ...TYPE.small, lineHeight: 20 },
  expiry: { ...TYPE.caption },
});
