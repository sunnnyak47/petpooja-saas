/**
 * Feature Access — owner READ view of own plan + chain feature flags.
 * Web FeatureAccessPage is super-admin management (PATCH chains/:id/features)
 * and stays web-only; owners see what is enabled for them via login
 * user.features + GET /ho/my-subscription plan_limits.
 * Route: /(tabs)/feature-access — register in more.jsx/_layout by nav track.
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
import { useFeatureAccess } from '../../src/hooks/useGrowth';

export default function FeatureAccessScreen() {
  const { colors } = useTheme();
  const { user } = useAuth();
  const { plan, isActive, features, isLoading, isError, isRefetching, refetch } = useFeatureAccess();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(async () => { setRefreshing(true); await refetch(); setRefreshing(false); }, [refetch]);
  const enabledCount = features.filter((f) => f.enabled).length;

  return (
    <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
      <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={12} accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={[s.headerTitle, { color: colors.text }]}>Feature Access</Text>
        <View style={{ width: 24 }} />
      </View>

      {!canAccessOwner(user?.role) ? (
        <View style={s.center}>
          <Ionicons name="lock-closed-outline" size={44} color={colors.textMuted} />
          <Text style={[s.stateText, { color: colors.textMuted }]}>Feature access is for owners and managers.</Text>
        </View>
      ) : isLoading ? (
        <View style={s.center}><ActivityIndicator size="large" color={colors.accent} /></View>
      ) : isError ? (
        <View style={s.center}>
          <Ionicons name="cloud-offline-outline" size={44} color={colors.textMuted} />
          <Text style={[s.stateText, { color: colors.textMuted }]}>Could not load your plan and features.</Text>
          <TouchableOpacity style={[s.retryBtn, { backgroundColor: colors.accent }]} onPress={refetch}>
            <Text style={s.retryText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={s.scroll}
          refreshControl={<RefreshControl refreshing={refreshing || isRefetching} onRefresh={onRefresh} tintColor={colors.accent} />}
        >
          <View style={[s.planCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[s.planLabel, { color: colors.textMuted }]}>CURRENT PLAN</Text>
            <Text style={[s.planName, { color: colors.text }]}>{plan || '—'}{isActive === false ? ' (inactive)' : ''}</Text>
            <Text style={[s.planSub, { color: colors.textSecondary }]}>
              {enabledCount} of {features.length} features enabled. Plan changes and feature toggles are managed by the platform team — raise a support ticket to request a change.
            </Text>
          </View>
          <View style={[s.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {features.map((f) => (
              <View key={f.key} style={[s.row, { borderBottomColor: colors.borderLight }]}>
                <Ionicons
                  name={f.enabled ? 'checkmark-circle' : 'close-circle-outline'}
                  size={20}
                  color={f.enabled ? '#16a34a' : colors.textMuted}
                />
                <Text style={[s.rowLabel, { color: colors.text }]}>{f.label}</Text>
                <Text style={[s.rowValue, { color: f.enabled ? '#16a34a' : colors.textMuted }]}>
                  {f.enabled ? 'Enabled' : 'Not included'}
                </Text>
              </View>
            ))}
          </View>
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
  scroll: { padding: 16, gap: 14 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 12 },
  stateText: { ...TYPE.body, textAlign: 'center' },
  retryBtn: { paddingHorizontal: 24, paddingVertical: 10, borderRadius: 8 },
  retryText: { color: '#fff', fontWeight: '700' },
  planCard: { borderWidth: 1, borderRadius: 14, padding: 18, gap: 4 },
  planLabel: { ...TYPE.label },
  planName: { ...TYPE.h2 },
  planSub: { ...TYPE.small, lineHeight: 19 },
  section: { borderWidth: 1, borderRadius: 14, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 13, borderBottomWidth: 1 },
  rowLabel: { ...TYPE.body, flex: 1 },
  rowValue: { ...TYPE.smallMed, fontWeight: '700' },
});
