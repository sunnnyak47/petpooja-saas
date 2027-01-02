/**
 * Menu Overview — Owner App
 * Read-only view of menu items, prices, availability status
 */
import React, { useState, useMemo, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  FlatList,
  RefreshControl,
  TouchableOpacity,
  TextInput,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { TYPE } from '../../src/constants/typography';
import { useTheme } from '../../src/context/ThemeContext';
import { useCurrency } from '../../src/hooks/useCurrency';
import { PressCard } from '../../src/components/PressCard';
import SkeletonBox from '../../src/components/SkeletonBox';
import { useMenuOverview } from '../../src/hooks/useOwnerApi';
import { useOutlet } from '../../src/context/OutletContext';


const MENU_ITEM_HEIGHT = 62;

const MenuItem = React.memo(({ item, colors }) => {
  const { symbol } = useCurrency();
  return (
  <PressCard onPress={() => router.push('/(tabs)/menu-items')} style={[s.card, { backgroundColor: colors.card, borderColor: colors.border }, !item.available && s.cardDisabled]}>
    <View style={s.cardRow}>
      {/* Veg/Non-veg indicator */}
      <View style={[s.vegDot, { borderColor: item.veg ? '#16a34a' : '#dc2626' }]}>
        <View style={[s.vegDotInner, { backgroundColor: item.veg ? '#16a34a' : '#dc2626' }]} />
      </View>
      <View style={s.cardInfo}>
        <Text style={[s.itemName, { color: colors.text }, !item.available && { color: colors.textMuted }]}>{item.name}</Text>
        <Text style={[s.itemCat, { color: colors.textMuted }]}>{item.category}</Text>
      </View>
      <View style={s.cardRight}>
        <Text style={[s.itemPrice, { color: colors.text }]}>{symbol}{item.price}</Text>
        <View style={[s.availBadge, {
          backgroundColor: item.available ? '#f0fdf4' : '#fef2f2',
        }]}>
          <View style={[s.availDot, {
            backgroundColor: item.available ? '#16a34a' : '#dc2626',
          }]} />
          <Text style={[s.availText, {
            color: item.available ? '#15803d' : '#dc2626',
          }]}>
            {item.available ? 'Active' : 'Off'}
          </Text>
        </View>
      </View>
    </View>
  </PressCard>
  );
});

export default function MenuOverviewScreen() {
  const { outletId } = useOutlet();
  const { colors } = useTheme();
  const { data, isLoading, isError, refetch } = useMenuOverview(outletId);

  const [search, setSearch] = useState('');
  const [selectedCat, setSelectedCat] = useState('All');
  const [refreshing, setRefreshing] = useState(false);

  const items = data || [];

  const categories = useMemo(() => {
    const cats = ['All', ...new Set(items.map(i => i.category))];
    return cats;
  }, [items]);

  const filtered = useMemo(() => {
    let list = items;
    if (selectedCat !== 'All') list = list.filter(i => i.category === selectedCat);
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(i => i.name.toLowerCase().includes(q));
    }
    return list;
  }, [items, selectedCat, search]);

  const stats = useMemo(() => ({
    total: items.length,
    available: items.filter(i => i.available).length,
    unavailable: items.filter(i => !i.available).length,
    veg: items.filter(i => i.veg).length,
  }), [items]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await refetch();
    setRefreshing(false);
  }, []);

  if (isError) {
    return (
      <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
        <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
          <TouchableOpacity onPress={() => router.back()} hitSlop={12}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={[s.headerTitle, { color: colors.text }]}>Menu Overview</Text>
          <View style={{ width: 24 }} />
        </View>
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 20 }}>
          <Ionicons name="cloud-offline" size={48} color={colors.textMuted} />
          <Text style={{ fontSize: 16, color: colors.textMuted, marginTop: 12 }}>Unable to load data</Text>
          <TouchableOpacity onPress={() => refetch()} style={{ marginTop: 16, paddingHorizontal: 24, paddingVertical: 10, backgroundColor: colors.accent, borderRadius: 8 }}>
            <Text style={{ color: colors.bg, fontWeight: '600' }}>Retry</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
      <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={12}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={[s.headerTitle, { color: colors.text }]}>Menu Overview</Text>
        <View style={{ width: 24 }} />
      </View>

      {/* Stats Row */}
      <View style={[s.statsRow, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
        {[
          { label: 'Total', value: stats.total, color: colors.text },
          { label: 'Active', value: stats.available, color: '#16a34a' },
          { label: 'Off', value: stats.unavailable, color: '#dc2626' },
          { label: 'Veg', value: stats.veg, color: '#16a34a' },
        ].map(st => (
          <View key={st.label} style={s.statPill}>
            <Text style={[s.statVal, { color: st.color }]}>{st.value}</Text>
            <Text style={[s.statLabel, { color: colors.textMuted }]}>{st.label}</Text>
          </View>
        ))}
      </View>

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
            <Ionicons name="close-circle" size={18} color="#94a3b8" />
          </TouchableOpacity>
        )}
      </View>

      {/* Category Tabs */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.catScroll}>
        {categories.map(c => (
          <TouchableOpacity
            key={c}
            style={[s.catPill, { backgroundColor: colors.pillBg }, selectedCat === c && { backgroundColor: colors.pillActiveBg }]}
            onPress={() => setSelectedCat(c)}
          >
            <Text style={[s.catText, { color: colors.pillText }, selectedCat === c && { color: colors.pillActiveText }]}>{c}</Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      {isLoading ? (
        <ScrollView contentContainerStyle={s.scroll}>
          {Array.from({ length: 6 }).map((_, i) => (
            <View key={i} style={s.card}>
              <SkeletonBox width="50%" height={16} borderRadius={4} />
              <SkeletonBox width="30%" height={14} borderRadius={4} style={{ marginTop: 6 }} />
            </View>
          ))}
        </ScrollView>
      ) : filtered.length === 0 ? (
        <ScrollView
          contentContainerStyle={s.scroll}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#0f172a" />}
        >
          <View style={s.emptyState}>
            <Ionicons name="restaurant-outline" size={48} color="#cbd5e1" />
            <Text style={s.emptyTitle}>No items found</Text>
          </View>
        </ScrollView>
      ) : (
        <FlatList
          data={filtered}
          keyExtractor={(item) => String(item.id)}
          renderItem={({ item }) => <MenuItem item={item} colors={colors} />}
          contentContainerStyle={s.scroll}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#0f172a" />}
          initialNumToRender={10}
          maxToRenderPerBatch={10}
          windowSize={5}
          removeClippedSubviews={true}
          getItemLayout={(data, index) => ({
            length: MENU_ITEM_HEIGHT,
            offset: MENU_ITEM_HEIGHT * index,
            index,
          })}
          ListFooterComponent={<View style={{ height: 40 }} />}
        />
      )}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f8fafc' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: '#FFF',
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
  },
  headerTitle: { ...TYPE.h2, color: '#0f172a' },
  statsRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingVertical: 12,
    paddingHorizontal: 16,
    backgroundColor: '#FFF',
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
  },
  statPill: { alignItems: 'center' },
  statVal: { fontSize: 18, fontWeight: '800' },
  statLabel: { ...TYPE.caption, color: '#94a3b8', marginTop: 2 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFF',
    marginHorizontal: 16,
    marginTop: 12,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  searchInput: { flex: 1, fontSize: 15, color: '#0f172a' },
  catScroll: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
  },
  catPill: {
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 20,
    backgroundColor: '#f1f5f9',
    marginRight: 8,
  },
  catPillActive: { backgroundColor: '#2563eb' },
  catText: { ...TYPE.smallMed, color: '#94a3b8' },
  catTextActive: { color: '#FFF' },
  scroll: { padding: 16, gap: 8 },
  card: {
    backgroundColor: '#FFF',
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  cardDisabled: { opacity: 0.6 },
  cardRow: { flexDirection: 'row', alignItems: 'center' },
  vegDot: {
    width: 18,
    height: 18,
    borderRadius: 3,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  vegDotInner: { width: 8, height: 8, borderRadius: 4 },
  cardInfo: { flex: 1, marginLeft: 12 },
  itemName: { ...TYPE.bodyMed, color: '#0f172a' },
  itemCat: { ...TYPE.caption, color: '#94a3b8', marginTop: 2 },
  cardRight: { alignItems: 'flex-end', gap: 4 },
  itemPrice: { ...TYPE.amount, color: '#0f172a' },
  availBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  availDot: { width: 6, height: 6, borderRadius: 3 },
  availText: { ...TYPE.caption, fontWeight: '600' },
  emptyState: {
    alignItems: 'center',
    paddingVertical: 80,
    gap: 10,
  },
  emptyTitle: { ...TYPE.h3, color: '#94a3b8' },
});
