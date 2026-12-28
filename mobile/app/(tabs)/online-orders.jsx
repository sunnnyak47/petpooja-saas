/**
 * Online & QR Orders — aggregator inbox + table-QR pending orders.
 * Expo 54 · RN 0.81 · expo-router 6 · React 19 · FlashList 2
 *
 * Aggregator tab: accept (with prep time) / reject (with reason) / mark
 * ready against the real /aggregators/orders APIs. Platform status
 * push-back is not live in the backend yet and simulated test orders exist,
 * so both are labelled on screen — never presented as live sync.
 * Table-QR tab: guests who ordered by scanning a table QR and are waiting
 * for staff acceptance (PUT /online-orders/:id/accept|reject).
 * Data + pure logic live in src/hooks/useOnlineOrders.js.
 * NOTE for coordinator: route /(tabs)/online-orders needs nav wiring
 * (more.jsx / _layout.jsx intentionally untouched by this track).
 */
import React, { useState, useCallback, useMemo, useEffect } from 'react';
import {
  View, Text, StyleSheet, StatusBar, TouchableOpacity,
  ActivityIndicator, RefreshControl, Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { FlashList } from '@shopify/flash-list';
import { Ionicons } from '@expo/vector-icons';
import Animated, { FadeIn, FadeInDown } from 'react-native-reanimated';

import { useTheme } from '../../src/context/ThemeContext';
import { useOutlet } from '../../src/context/OutletContext';
import { useAuth } from '../../src/context/AuthContext';
import { useCurrency } from '../../src/hooks/useCurrency';
import { EmptyState } from '../../src/components/EmptyState';
import {
  useOnlineOrders, platformLabel, statusLabel, aggregatorActions,
  isSimulatedOrder, elapsedMinutes, urgencyLevel, orderItems,
  canActOnAggregator, canActOnQr, summarizeInbox,
  PREP_TIME_OPTIONS, REJECT_REASONS,
} from '../../src/hooks/useOnlineOrders';

const STATUS_TONE = { created: '#f59e0b', pending: '#f59e0b', confirmed: '#3b82f6', preparing: '#8b5cf6', ready: '#22c55e' };
const URGENCY_TONE = { normal: '#64748b', warning: '#f59e0b', urgent: '#ef4444' };

function apiErrorMessage(err, fallback) {
  if (err?.response?.status === 403) return "You don't have permission to do that.";
  return err?.response?.data?.message || err?.message || fallback;
}

function Pill({ label, tone, s }) {
  return (
    <View style={[s.pill, { backgroundColor: tone + '1e' }]}>
      <View style={[s.pillDot, { backgroundColor: tone }]} />
      <Text style={[s.pillText, { color: tone }]}>{label}</Text>
    </View>
  );
}

// ─── Order card ─────────────────────────────────────────────────────────────
function OrderCard({ order, kind, canAct, colors, s, symbol, now, onAct, isActing }) {
  const [prep, setPrep] = useState(20);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState(REJECT_REASONS[0]);
  const status = String(order.status || '').toLowerCase();
  const actions = kind === 'aggregator' ? aggregatorActions(order) : ['accept', 'reject'];
  const mins = elapsedMinutes(order.created_at, now);
  const items = orderItems(order);
  const tableNo = order.table?.table_number ?? order.table_number;

  return (
    <Animated.View entering={FadeIn.duration(200)} style={s.card}>
      <View style={s.cardTop}>
        <Text style={s.orderNo} numberOfLines={1}>
          {order.order_number || `#${String(order.id || '').slice(-6)}`}
        </Text>
        {kind === 'aggregator'
          ? <Pill label={platformLabel(order.aggregator)} tone="#f97316" s={s} />
          : <Pill label={tableNo ? `Table ${tableNo}` : 'Table QR'} tone="#0ea5e9" s={s} />}
        <Pill label={statusLabel(status)} tone={STATUS_TONE[status] || '#94a3b8'} s={s} />
        <View style={{ flex: 1 }} />
        <Text style={[s.elapsed, { color: URGENCY_TONE[urgencyLevel(mins)] }]}>
          {mins < 1 ? 'just now' : `${mins}m`}
        </Text>
      </View>

      {isSimulatedOrder(order) ? (
        <View style={s.simBanner}>
          <Ionicons name="flask-outline" size={13} color="#b45309" />
          <Text style={s.simText}>Simulated test order — not a live platform order.</Text>
        </View>
      ) : null}

      <Text style={s.meta} numberOfLines={1}>
        {[order.customer_name, order.customer_phone].filter(Boolean).join(' · ') || 'Guest'}
      </Text>
      {items.slice(0, 6).map((i, idx) => (
        <View key={i.id || idx} style={s.lineRow}>
          <Text style={s.lineDesc} numberOfLines={1}>{Number(i.quantity) || 1}× {i.name || i.item_name || 'Item'}</Text>
          {(i.item_total ?? i.unit_price ?? i.price) != null ? (
            <Text style={s.lineQty}>{symbol}{Number(i.item_total ?? i.unit_price ?? i.price).toFixed(2)}</Text>
          ) : null}
        </View>
      ))}
      {items.length > 6 ? <Text style={s.meta}>+{items.length - 6} more items</Text> : null}
      <Text style={s.total}>Total {symbol}{Number(order.grand_total ?? order.total_amount ?? 0).toFixed(2)}</Text>

      {!canAct ? (
        <Text style={s.readOnly}>View only for your role — ask a manager/cashier to act on this order.</Text>
      ) : rejecting ? (
        <View style={s.rejectBox}>
          <Text style={s.rejectLabel}>Reason for rejecting</Text>
          <View style={s.chipRow}>
            {REJECT_REASONS.map((r) => (
              <TouchableOpacity key={r} style={[s.chip, reason === r && s.chipOn]} onPress={() => setReason(r)} activeOpacity={0.85}>
                <Text style={[s.chipText, reason === r && s.chipTextOn]}>{r}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={s.actionRow}>
            <TouchableOpacity style={s.ghostBtn} onPress={() => setRejecting(false)} activeOpacity={0.85}>
              <Text style={s.ghostBtnText}>Back</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.dangerBtn, isActing && { opacity: 0.6 }]}
              disabled={isActing}
              onPress={() => onAct(kind, 'reject', order, { reason })}
              activeOpacity={0.88}
            >
              <Text style={s.actionBtnText}>Confirm reject</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : actions.length ? (
        <View>
          {actions.includes('accept') ? (
            <View style={s.chipRow}>
              <Text style={s.prepLabel}>Prep</Text>
              {PREP_TIME_OPTIONS.map((m) => (
                <TouchableOpacity key={m} style={[s.chip, prep === m && s.chipOn]} onPress={() => setPrep(m)} activeOpacity={0.85}>
                  <Text style={[s.chipText, prep === m && s.chipTextOn]}>{m}m</Text>
                </TouchableOpacity>
              ))}
            </View>
          ) : null}
          <View style={s.actionRow}>
            {actions.includes('reject') ? (
              <TouchableOpacity style={s.ghostBtn} onPress={() => setRejecting(true)} disabled={isActing} activeOpacity={0.85}>
                <Text style={[s.ghostBtnText, { color: '#ef4444' }]}>Reject</Text>
              </TouchableOpacity>
            ) : null}
            {actions.includes('accept') ? (
              <TouchableOpacity
                style={[s.primaryBtn, isActing && { opacity: 0.6 }]}
                disabled={isActing}
                onPress={() => onAct(kind, 'accept', order, { prepMinutes: prep })}
                activeOpacity={0.88}
              >
                <Ionicons name="checkmark-circle" size={16} color="#fff" />
                <Text style={s.actionBtnText}>Accept · {prep}m</Text>
              </TouchableOpacity>
            ) : null}
            {actions.includes('ready') ? (
              <TouchableOpacity
                style={[s.primaryBtn, { backgroundColor: '#22c55e' }, isActing && { opacity: 0.6 }]}
                disabled={isActing}
                onPress={() => onAct(kind, 'ready', order, {})}
                activeOpacity={0.88}
              >
                <Ionicons name="checkmark-done-circle" size={16} color="#fff" />
                <Text style={s.actionBtnText}>Mark ready</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </View>
      ) : (
        <Text style={s.readOnly}>Ready — waiting for rider pickup.</Text>
      )}
    </Animated.View>
  );
}

// ─── Screen ─────────────────────────────────────────────────────────────────
export default function OnlineOrdersScreen() {
  const { colors } = useTheme();
  const { currentOutlet } = useOutlet();
  const { user } = useAuth();
  const { symbol, isAU } = useCurrency();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const [tab, setTab] = useState('aggregator'); // 'aggregator' | 'qr'
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const {
    aggregatorOrders, qrOrders, isLoading, aggError, qrError, isRefetching,
    refetch, acceptAggregator, rejectAggregator, markAggregatorReady,
    acceptQr, rejectQr, isActing, hasOutlet,
  } = useOnlineOrders();

  const summary = useMemo(() => summarizeInbox(aggregatorOrders, qrOrders), [aggregatorOrders, qrOrders]);
  const canAct = tab === 'aggregator' ? canActOnAggregator(user?.role) : canActOnQr(user?.role);
  const rows = tab === 'aggregator' ? aggregatorOrders : qrOrders;
  const isError = tab === 'aggregator' ? aggError : qrError;

  const onAct = useCallback(async (kind, action, order, opts) => {
    try {
      if (kind === 'aggregator') {
        if (action === 'accept') await acceptAggregator(order.id, opts.prepMinutes);
        else if (action === 'reject') await rejectAggregator(order.id, opts.reason);
        else await markAggregatorReady(order.id);
      } else if (action === 'accept') await acceptQr(order.id, opts.prepMinutes);
      else await rejectQr(order.id, opts.reason);
    } catch (err) {
      Alert.alert('Could not update order', apiErrorMessage(err, 'Please try again.'));
    }
  }, [acceptAggregator, rejectAggregator, markAggregatorReady, acceptQr, rejectQr]);

  const ListHeader = (
    <Animated.View entering={FadeInDown.duration(260)}>
      <View style={s.toggle}>
        {[['aggregator', `Aggregator (${summary.aggregatorNew} new)`], ['qr', `Table QR (${summary.qrPending})`]].map(([k, label]) => (
          <TouchableOpacity key={k} style={[s.toggleBtn, tab === k && { backgroundColor: colors.accent }]} onPress={() => setTab(k)} activeOpacity={0.85}>
            <Text style={[s.toggleText, tab === k && { color: '#fff' }]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {tab === 'aggregator' ? (
        <View style={s.simBanner}>
          <Ionicons name="information-circle-outline" size={14} color="#b45309" />
          <Text style={s.simText}>
            Accept/reject/ready update MSRM immediately. Live status sync back to
            Swiggy/Zomato/DoorDash/Menulog is not connected yet — simulated test
            orders are labelled on their card.
          </Text>
        </View>
      ) : (
        <View style={s.simBanner}>
          <Ionicons name="qr-code-outline" size={14} color="#0369a1" />
          <Text style={[s.simText, { color: '#0369a1' }]}>
            Guests at the table are waiting for acceptance — oldest first.
          </Text>
        </View>
      )}
    </Animated.View>
  );

  return (
    <View style={s.root}>
      <StatusBar barStyle={colors.bg === '#0f172a' ? 'light-content' : 'dark-content'} />
      <SafeAreaView edges={['top']} style={{ backgroundColor: colors.headerBg }}>
        <View style={s.header}>
          <View style={{ flex: 1 }}>
            <Text style={s.eyebrow}>MS RM · {isAU ? 'AU' : 'IN'}</Text>
            <Text style={s.title}>Online & QR Orders</Text>
            <Text style={s.subtitle} numberOfLines={1}>{currentOutlet?.name || 'Selected outlet'}</Text>
          </View>
          <View style={[s.headerBadge, { backgroundColor: colors.accent + '18' }]}>
            <Ionicons name="globe-outline" size={13} color={colors.accent} />
            <Text style={[s.headerBadgeText, { color: colors.accent }]}>
              {summary.aggregatorNew + summary.qrPending} new
            </Text>
          </View>
        </View>
      </SafeAreaView>

      {!hasOutlet ? (
        <EmptyState icon="🏬" title="No outlet selected" subtitle="Choose an outlet to see its online orders." />
      ) : isLoading ? (
        <View style={s.center}><ActivityIndicator size="large" color={colors.accent} /></View>
      ) : isError ? (
        <EmptyState icon="⚠️" title="Couldn't load orders" subtitle="Something went wrong. Pull to refresh or retry." action={{ label: 'Retry', onPress: refetch }} />
      ) : (
        <FlashList
          data={rows}
          keyExtractor={(o) => String(o.id)}
          estimatedItemSize={220}
          contentContainerStyle={{ padding: 16, paddingBottom: 40 }}
          ListHeaderComponent={ListHeader}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={colors.accent} />}
          ListEmptyComponent={(
            <EmptyState
              icon={tab === 'aggregator' ? '🛵' : '📱'}
              title={tab === 'aggregator' ? 'No active aggregator orders' : 'No pending QR orders'}
              subtitle={tab === 'aggregator'
                ? 'New Swiggy/Zomato/DoorDash/Menulog orders will appear here.'
                : 'When a guest orders from a table QR, it will appear here for acceptance.'}
            />
          )}
          renderItem={({ item }) => (
            <View style={{ marginBottom: 12 }}>
              <OrderCard
                order={item} kind={tab} canAct={canAct} colors={colors} s={s}
                symbol={symbol} now={now} onAct={onAct} isActing={isActing}
              />
            </View>
          )}
        />
      )}
    </View>
  );
}

// ─── Styles ─────────────────────────────────────────────────────────────────
function makeStyles(c) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: c.bg },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    header: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 16, paddingTop: 8, paddingBottom: 12, backgroundColor: c.headerBg },
    eyebrow: { fontSize: 10, fontWeight: '800', letterSpacing: 1, color: c.textMuted, marginBottom: 2 },
    title: { fontSize: 24, fontWeight: '800', color: c.text, letterSpacing: -0.5 },
    subtitle: { fontSize: 13, color: c.textSecondary, marginTop: 2, fontWeight: '500' },
    headerBadge: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999 },
    headerBadgeText: { fontSize: 12, fontWeight: '800' },

    toggle: { flexDirection: 'row', backgroundColor: c.card, borderRadius: 12, borderWidth: 1, borderColor: c.border, padding: 4, gap: 4, marginBottom: 12 },
    toggleBtn: { flex: 1, height: 38, alignItems: 'center', justifyContent: 'center', borderRadius: 9 },
    toggleText: { fontSize: 13, fontWeight: '700', color: c.textSecondary },

    simBanner: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, backgroundColor: '#f59e0b14', borderWidth: 1, borderColor: '#f59e0b33', borderRadius: 10, padding: 10, marginBottom: 12 },
    simText: { flex: 1, fontSize: 12, lineHeight: 16, color: '#b45309', fontWeight: '600' },

    card: { backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, padding: 14 },
    cardTop: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
    orderNo: { fontSize: 15, fontWeight: '800', color: c.text, letterSpacing: -0.2 },
    elapsed: { fontSize: 12, fontWeight: '800' },
    pill: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999 },
    pillDot: { width: 6, height: 6, borderRadius: 3 },
    pillText: { fontSize: 11, fontWeight: '800' },
    meta: { fontSize: 12.5, color: c.textSecondary, fontWeight: '600', marginTop: 8 },
    lineRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 4 },
    lineDesc: { fontSize: 13.5, color: c.text, fontWeight: '600', flexShrink: 1 },
    lineQty: { fontSize: 12.5, color: c.textSecondary, fontWeight: '600' },
    total: { fontSize: 14, fontWeight: '800', color: c.text, marginTop: 8 },
    readOnly: { fontSize: 12.5, color: c.textMuted, fontWeight: '600', marginTop: 10 },

    chipRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 12 },
    prepLabel: { fontSize: 12, fontWeight: '800', color: c.textMuted, textTransform: 'uppercase' },
    chip: { paddingHorizontal: 11, height: 30, borderRadius: 999, borderWidth: 1, borderColor: c.border, backgroundColor: c.bg, alignItems: 'center', justifyContent: 'center' },
    chipOn: { backgroundColor: c.accent, borderColor: c.accent },
    chipText: { fontSize: 12, fontWeight: '700', color: c.textSecondary },
    chipTextOn: { color: '#fff' },

    actionRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
    primaryBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, height: 46, borderRadius: 12, backgroundColor: c.accent },
    dangerBtn: { flex: 1, alignItems: 'center', justifyContent: 'center', height: 46, borderRadius: 12, backgroundColor: '#ef4444' },
    ghostBtn: { paddingHorizontal: 18, height: 46, alignItems: 'center', justifyContent: 'center', borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.pillBg },
    ghostBtnText: { color: c.textSecondary, fontWeight: '700', fontSize: 14 },
    actionBtnText: { color: '#fff', fontWeight: '800', fontSize: 14.5 },

    rejectBox: { marginTop: 4 },
    rejectLabel: { fontSize: 13, fontWeight: '700', color: c.text, marginTop: 10 },
  });
}
