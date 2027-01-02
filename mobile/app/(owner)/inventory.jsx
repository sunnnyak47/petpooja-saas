/**
 * Inventory — Owner App
 * Low stock alerts, stock search, wastage logs
 */
import React, { useState, useMemo, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  RefreshControl,
  TextInput,
  TouchableOpacity,
  Dimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { LC } from '../../src/constants/colors';
import { TYPE } from '../../src/constants/typography';
import { useTheme } from '../../src/context/ThemeContext';
import { useCurrency } from '../../src/hooks/useCurrency';
import { PressCard } from '../../src/components/PressCard';
import SkeletonBox from '../../src/components/SkeletonBox';
import { useLowStock, useWastageLogs } from '../../src/hooks/useOwnerApi';
import { useOutlet } from '../../src/context/OutletContext';

const { width: SCREEN_W } = Dimensions.get('window');


function getSeverity(current, min) {
  const ratio = current / min;
  if (ratio <= 0.3) return { label: 'Critical', color: LC.error, bg: '#FFF0F0' };
  if (ratio <= 0.6) return { label: 'Low', color: LC.warning, bg: '#FFF8EB' };
  return { label: 'Warning', color: '#F5A623', bg: '#FFF8EB' };
}

export default function InventoryScreen() {
  const { outletId } = useOutlet();
  const { colors } = useTheme();
  const { symbol, locale } = useCurrency();
  const { data: lowStockData, isLoading: loadingStock, isError: errorStock, refetch: refetchStock } = useLowStock(outletId);
  const { data: wastageData, isLoading: loadingWastage, isError: errorWastage, refetch: refetchWastage } = useWastageLogs(outletId);

  const [tab, setTab] = useState('stock'); // 'stock' | 'wastage'
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const lowStock = lowStockData || [];
  const wastage = wastageData || [];

  const filteredStock = useMemo(() => {
    if (!search.trim()) return lowStock;
    const q = search.toLowerCase();
    return lowStock.filter(i => i.name.toLowerCase().includes(q) || i.category?.toLowerCase().includes(q));
  }, [lowStock, search]);

  // WastageLog has no cost column in the backend, so a rupee total would be a
  // fabricated ₹0. We surface the entry count instead and label cost as untracked.
  const wastageEntryCount = wastage.length;

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([refetchStock(), refetchWastage()]);
    setRefreshing(false);
  }, []);

  const isLoading = loadingStock || loadingWastage;
  const isError = errorStock && errorWastage;

  if (isError) {
    return (
      <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
        <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
          <TouchableOpacity onPress={() => router.back()} hitSlop={12}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={[s.headerTitle, { color: colors.text }]}>Inventory</Text>
          <View style={{ width: 24 }} />
        </View>
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 20 }}>
          <Ionicons name="cloud-offline" size={48} color={colors.textMuted} />
          <Text style={{ fontSize: 16, color: colors.textMuted, marginTop: 12 }}>Unable to load data</Text>
          <TouchableOpacity onPress={() => onRefresh()} style={{ marginTop: 16, paddingHorizontal: 24, paddingVertical: 10, backgroundColor: colors.accent, borderRadius: 8 }}>
            <Text style={{ color: colors.bg, fontWeight: '600' }}>Retry</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
      {/* Header */}
      <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={12}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={[s.headerTitle, { color: colors.text }]}>Inventory</Text>
        <View style={{ width: 24 }} />
      </View>

      {/* Tabs */}
      <View style={[s.tabBar, { backgroundColor: colors.headerBg }]}>
        {['stock', 'wastage'].map((t) => (
          <TouchableOpacity
            key={t}
            style={[s.tab, { backgroundColor: colors.pillBg }, tab === t && { backgroundColor: colors.pillActiveBg }]}
            onPress={() => setTab(t)}
          >
            <Text style={[s.tabText, { color: colors.pillText }, tab === t && { color: colors.pillActiveText }]}>
              {t === 'stock' ? `Low Stock (${lowStock.length})` : 'Wastage Log'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView
        contentContainerStyle={s.scroll}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#000" />}
      >
        {tab === 'stock' ? (
          <>
            {/* Search */}
            <View style={[s.searchWrap, { backgroundColor: colors.inputBg, borderColor: colors.border }]}>
              <Ionicons name="search" size={18} color={colors.textMuted} />
              <TextInput
                style={[s.searchInput, { color: colors.text }]}
                placeholder="Search items..."
                placeholderTextColor={colors.textMuted}
                value={search}
                onChangeText={setSearch}
              />
              {search.length > 0 && (
                <TouchableOpacity onPress={() => setSearch('')}>
                  <Ionicons name="close-circle" size={18} color="#BBB" />
                </TouchableOpacity>
              )}
            </View>

            {/* Summary Badge */}
            <View style={s.summaryBadge}>
              <Ionicons name="warning" size={16} color={LC.error} />
              <Text style={s.summaryText}>
                <Text style={{ fontWeight: '800' }}>{lowStock.filter(i => i.currentQty / i.minQty <= 0.3).length}</Text> critical,{' '}
                <Text style={{ fontWeight: '800' }}>{lowStock.length}</Text> items below minimum
              </Text>
            </View>

            {/* Loading */}
            {isLoading ? (
              Array.from({ length: 5 }).map((_, i) => (
                <View key={i} style={s.card}>
                  <SkeletonBox width="60%" height={16} borderRadius={4} />
                  <SkeletonBox width="40%" height={12} borderRadius={4} style={{ marginTop: 8 }} />
                  <SkeletonBox width="100%" height={6} borderRadius={3} style={{ marginTop: 12 }} />
                </View>
              ))
            ) : filteredStock.length === 0 ? (
              <View style={s.emptyState}>
                <Ionicons name="checkmark-circle" size={48} color="#00B341" />
                <Text style={s.emptyTitle}>All stocked up!</Text>
                <Text style={s.emptyDesc}>No items below minimum level</Text>
              </View>
            ) : (
              filteredStock.map((item) => {
                const sev = getSeverity(item.currentQty, item.minQty);
                const ratio = Math.min(item.currentQty / item.minQty, 1);
                return (
                  <PressCard key={item.id || item.name} onPress={() => router.push('/(tabs)/inventory')} style={[s.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                    <View style={s.cardRow}>
                      <View style={{ flex: 1 }}>
                        <Text style={[s.itemName, { color: colors.text }]}>{item.name}</Text>
                        <Text style={[s.itemCategory, { color: colors.textMuted }]}>{item.category || 'General'}</Text>
                      </View>
                      <View style={[s.severityBadge, { backgroundColor: sev.bg }]}>
                        <Text style={[s.severityText, { color: sev.color }]}>{sev.label}</Text>
                      </View>
                    </View>
                    {/* Qty bar */}
                    <View style={s.qtyRow}>
                      <Text style={[s.qtyText, { color: colors.textSecondary }]}>
                        {item.currentQty} / {item.minQty} {item.unit}
                      </Text>
                    </View>
                    <View style={[s.barBg, { backgroundColor: colors.pillBg }]}>
                      <View style={[s.barFill, { width: `${ratio * 100}%`, backgroundColor: sev.color }]} />
                    </View>
                  </PressCard>
                );
              })
            )}
          </>
        ) : (
          <>
            {/* Wastage Summary — cost is not tracked by the backend, so we show
                the number of logged entries rather than a fake ₹0 total. */}
            <View style={[s.wastageSummary, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[s.wastageLabel, { color: colors.textMuted }]}>Wastage Entries</Text>
              <Text style={[s.wastageAmount, { color: colors.text }]}>{wastageEntryCount}</Text>
              <Text style={[s.wastageLabel, { color: colors.textMuted, marginTop: 6, letterSpacing: 0 }]}>
                Cost per entry is not tracked
              </Text>
            </View>

            {isLoading ? (
              Array.from({ length: 4 }).map((_, i) => (
                <View key={i} style={s.card}>
                  <SkeletonBox width="50%" height={16} borderRadius={4} />
                  <SkeletonBox width="70%" height={12} borderRadius={4} style={{ marginTop: 8 }} />
                </View>
              ))
            ) : wastage.length === 0 ? (
              <View style={s.emptyState}>
                <Ionicons name="leaf" size={48} color="#00B341" />
                <Text style={s.emptyTitle}>No wastage recorded</Text>
                <Text style={s.emptyDesc}>Great job minimizing waste!</Text>
              </View>
            ) : (
              wastage.map((w) => (
                <PressCard key={w.id} onPress={() => router.push('/(tabs)/waste-log')} style={[s.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  <View style={s.cardRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={[s.itemName, { color: colors.text }]}>{w.item}</Text>
                      <Text style={[s.itemCategory, { color: colors.textMuted }]}>
                        {w.qty} {w.unit} — {w.reason}
                      </Text>
                    </View>
                    {/* Cost is genuinely unavailable (no column on WastageLog). */}
                    <Text style={[s.wastageCost, { color: colors.textMuted }]}>—</Text>
                  </View>
                  <View style={s.wastageFooter}>
                    <Text style={[s.wastageTime, { color: colors.textMuted }]}>{w.date}</Text>
                    {w.staff && <Text style={s.wastageStaff}>{w.staff}</Text>}
                  </View>
                </PressCard>
              ))
            )}
          </>
        )}

        <View style={{ height: 40 }} />
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#F7F7F7' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: '#FFF',
    borderBottomWidth: 1,
    borderBottomColor: '#EAEAEA',
  },
  headerTitle: { ...TYPE.h2, color: '#000' },
  tabBar: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
    backgroundColor: '#FFF',
  },
  tab: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: '#F0F0F0',
    alignItems: 'center',
  },
  tabActive: { backgroundColor: '#2563eb' },
  tabText: { ...TYPE.smallMed, color: '#888' },
  tabTextActive: { color: '#FFF' },
  scroll: { padding: 16, gap: 10 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFF',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
    borderWidth: 1,
    borderColor: '#EAEAEA',
  },
  searchInput: { flex: 1, fontSize: 15, color: '#000' },
  summaryBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#FFF0F0',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  summaryText: { ...TYPE.small, color: '#444' },
  card: {
    backgroundColor: '#FFF',
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: '#EAEAEA',
  },
  cardRow: { flexDirection: 'row', alignItems: 'center' },
  itemName: { ...TYPE.bodyMed, color: '#000' },
  itemCategory: { ...TYPE.small, color: '#888', marginTop: 2 },
  severityBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  severityText: { ...TYPE.caption, fontWeight: '700' },
  qtyRow: { marginTop: 10 },
  qtyText: { ...TYPE.small, color: '#444' },
  barBg: {
    height: 6,
    backgroundColor: '#F0F0F0',
    borderRadius: 3,
    marginTop: 6,
    overflow: 'hidden',
  },
  barFill: { height: 6, borderRadius: 3 },
  wastageSummary: {
    backgroundColor: '#FFF',
    borderRadius: 14,
    padding: 20,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#EAEAEA',
  },
  wastageLabel: { ...TYPE.caption, color: '#888', letterSpacing: 1 },
  wastageAmount: { ...TYPE.amountLg, color: LC.error, marginTop: 4 },
  wastageCost: { ...TYPE.amount, color: LC.error },
  wastageFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  wastageTime: { ...TYPE.caption, color: '#888' },
  wastageStaff: { ...TYPE.caption, color: '#2563eb' },
  emptyState: {
    alignItems: 'center',
    paddingVertical: 60,
    gap: 10,
  },
  emptyTitle: { ...TYPE.h3, color: '#000' },
  emptyDesc: { ...TYPE.small, color: '#888' },
});
