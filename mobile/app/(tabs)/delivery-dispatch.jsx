/**
 * Delivery Dispatch — book/track/cancel own-delivery couriers
 * (Uber Direct / DoorDash Drive) for the outlet's own orders.
 * Expo 54 · RN 0.81 · expo-router 6 · React 19 · FlashList 2
 *
 * Real APIs: GET /delivery, POST /delivery/quote, POST /delivery,
 * POST /delivery/:id/cancel (create/cancel need MANAGE_PAYMENTS —
 * owner/manager/cashier). Without provider credentials the backend
 * simulates quotes/bookings; simulated results are labelled on screen.
 * Data + pure logic live in src/hooks/useDeliveryDispatch.js.
 * NOTE for coordinator: route /(tabs)/delivery-dispatch needs nav wiring
 * (more.jsx / _layout.jsx intentionally untouched by this track).
 */
import React, { useState, useCallback, useMemo } from 'react';
import {
  View, Text, StyleSheet, StatusBar, TextInput, TouchableOpacity,
  ActivityIndicator, RefreshControl, Modal, Pressable, Alert, ScrollView, Linking,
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
  useDeliveryDispatch, DISPATCH_PROVIDERS, providerLabel, dispatchStatusLabel,
  canCancelDispatch, isSimulatedDispatch, isSimulatedQuote, canManageDispatch,
  buildQuotePayload, buildCreatePayload, summarizeDispatches,
} from '../../src/hooks/useDeliveryDispatch';

const STATUS_TONE = {
  created: '#3b82f6', pickup: '#8b5cf6', pickup_complete: '#8b5cf6',
  dropoff: '#f59e0b', delivered: '#22c55e', canceled: '#ef4444',
  cancelled: '#ef4444', failed: '#ef4444', returned: '#f97316',
};

function apiErrorMessage(err, fallback) {
  if (err?.response?.status === 403) return "You don't have permission to do that.";
  return err?.response?.data?.message || err?.message || fallback;
}
function fmtWhen(ts) {
  if (!ts) return '';
  try { return new Date(ts).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }
  catch (_) { return ''; }
}

// ─── Dispatch card ──────────────────────────────────────────────────────────
function DispatchCard({ dispatch: d, canManage, s, onCancel, isCancelling }) {
  const tone = STATUS_TONE[String(d.status || '').toLowerCase()] || '#94a3b8';
  const simulated = isSimulatedDispatch(d);
  return (
    <Animated.View entering={FadeIn.duration(200)} style={s.card}>
      <View style={s.cardTop}>
        <Text style={s.cardTitle} numberOfLines={1}>{providerLabel(d.provider)}</Text>
        <View style={[s.pill, { backgroundColor: tone + '1e' }]}>
          <View style={[s.pillDot, { backgroundColor: tone }]} />
          <Text style={[s.pillText, { color: tone }]}>{dispatchStatusLabel(d.status)}</Text>
        </View>
        <View style={{ flex: 1 }} />
        <Text style={s.fee}>{d.currency || ''} {Number(d.fee || 0).toFixed(2)}</Text>
      </View>
      {simulated ? (
        <View style={s.simBanner}>
          <Ionicons name="flask-outline" size={13} color="#b45309" />
          <Text style={s.simText}>Simulated booking — no real courier was dispatched (provider not connected).</Text>
        </View>
      ) : null}
      <Text style={s.meta} numberOfLines={2}>
        To {[d.dropoff_name, d.dropoff_phone].filter(Boolean).join(' · ') || 'customer'}
        {d.dropoff_address ? `\n${d.dropoff_address}` : ''}
      </Text>
      <Text style={s.meta}>
        {fmtWhen(d.created_at)}
        {d.courier_name ? ` · Courier ${d.courier_name}` : ''}
        {d.eta ? ` · ETA ${fmtWhen(d.eta)}` : ''}
      </Text>
      <View style={s.actionRow}>
        {d.tracking_url && !simulated ? (
          <TouchableOpacity style={s.ghostBtn} onPress={() => Linking.openURL(d.tracking_url).catch(() => Alert.alert('Could not open tracking link'))} activeOpacity={0.85}>
            <Text style={s.ghostBtnText}>Track</Text>
          </TouchableOpacity>
        ) : null}
        {canManage && canCancelDispatch(d) ? (
          <TouchableOpacity
            style={[s.ghostBtn, isCancelling && { opacity: 0.6 }]}
            disabled={isCancelling}
            onPress={() => Alert.alert('Cancel this delivery?', 'The courier booking will be cancelled.', [
              { text: 'Keep delivery', style: 'cancel' },
              { text: 'Cancel delivery', style: 'destructive', onPress: () => onCancel(d) },
            ])}
            activeOpacity={0.85}
          >
            <Text style={[s.ghostBtnText, { color: '#ef4444' }]}>Cancel delivery</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </Animated.View>
  );
}

// ─── Create sheet (quote → book) ────────────────────────────────────────────
function CreateSheet({ visible, onClose, outletId, colors, s, getQuote, isQuoting, createDispatch, isCreating }) {
  const [provider, setProvider] = useState(DISPATCH_PROVIDERS[0].id);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [quote, setQuote] = useState(null);

  const reset = () => { setName(''); setPhone(''); setAddress(''); setQuote(null); };
  const close = () => { reset(); onClose(); };

  const doQuote = async () => {
    const { errors, payload } = buildQuotePayload({ outletId, provider, dropoffAddress: address });
    if (errors.length) { Alert.alert('Check details', errors.join('\n')); return; }
    try { setQuote(await getQuote(payload)); }
    catch (err) { Alert.alert('Quote failed', apiErrorMessage(err, 'Please try again.')); }
  };

  const doCreate = async () => {
    const { errors, payload } = buildCreatePayload(
      { outletId, provider, dropoffName: name, dropoffPhone: phone, dropoffAddress: address }, quote,
    );
    if (errors.length) { Alert.alert('Check details', errors.join('\n')); return; }
    try {
      await createDispatch(payload);
      close();
      Alert.alert('Delivery requested', isSimulatedQuote(quote || {})
        ? 'Simulated booking created — connect the provider for real couriers.'
        : 'Courier booking created.');
    } catch (err) { Alert.alert('Booking failed', apiErrorMessage(err, 'Please try again.')); }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={close}>
      <View style={s.sheetOverlay}>
        <Pressable style={{ flex: 1 }} onPress={close} />
        <View style={s.sheet}>
          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <View style={s.sheetHandle} />
            <Text style={s.sheetTitle}>Book a courier</Text>
            <Text style={s.sheetSub}>Get a quote first, then book with the quoted fee.</Text>

            <Text style={s.fieldLabel}>Provider</Text>
            <View style={s.chipRow}>
              {DISPATCH_PROVIDERS.map((p) => (
                <TouchableOpacity
                  key={p.id}
                  style={[s.chip, provider === p.id && s.chipOn]}
                  onPress={() => { setProvider(p.id); setQuote(null); }}
                  activeOpacity={0.85}
                >
                  <Text style={[s.chipText, provider === p.id && s.chipTextOn]}>{p.label}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={s.fieldLabel}>Customer name</Text>
            <TextInput style={s.input} value={name} onChangeText={setName} placeholder="e.g. Alex Smith" placeholderTextColor={colors.textMuted} />
            <Text style={s.fieldLabel}>Customer phone</Text>
            <TextInput style={s.input} value={phone} onChangeText={setPhone} placeholder="e.g. +61 400 000 000" placeholderTextColor={colors.textMuted} keyboardType="phone-pad" />
            <Text style={s.fieldLabel}>Drop-off address</Text>
            <TextInput
              style={[s.input, { minHeight: 56, textAlignVertical: 'top' }]}
              value={address}
              onChangeText={(v) => { setAddress(v); setQuote(null); }}
              placeholder="Street, suburb, postcode"
              placeholderTextColor={colors.textMuted}
              multiline
            />

            {quote ? (
              <View style={s.quoteBox}>
                <Text style={s.quoteText}>
                  {providerLabel(quote.provider || provider)} · {quote.currency || ''} {Number(quote.fee || 0).toFixed(2)}
                  {quote.eta_minutes ? ` · ETA ~${quote.eta_minutes} min` : ''}
                </Text>
                {isSimulatedQuote(quote) ? (
                  <Text style={s.simText}>Simulated quote — provider not connected; fee is an estimate only.</Text>
                ) : null}
              </View>
            ) : null}

            <View style={s.actionRow}>
              <TouchableOpacity style={[s.ghostBtn, { flex: 1 }, isQuoting && { opacity: 0.6 }]} disabled={isQuoting} onPress={doQuote} activeOpacity={0.85}>
                {isQuoting ? <ActivityIndicator size="small" color={colors.accent} /> : <Text style={s.ghostBtnText}>Get quote</Text>}
              </TouchableOpacity>
              <TouchableOpacity style={[s.primaryBtn, isCreating && { opacity: 0.6 }]} disabled={isCreating} onPress={doCreate} activeOpacity={0.88}>
                {isCreating ? <ActivityIndicator size="small" color="#fff" /> : <Text style={s.actionBtnText}>Book courier</Text>}
              </TouchableOpacity>
            </View>
            <TouchableOpacity style={s.closeBtn} onPress={close} activeOpacity={0.85}>
              <Text style={s.ghostBtnText}>Close</Text>
            </TouchableOpacity>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

// ─── Screen ─────────────────────────────────────────────────────────────────
export default function DeliveryDispatchScreen() {
  const { colors } = useTheme();
  const { currentOutlet } = useOutlet();
  const { user } = useAuth();
  const { isAU } = useCurrency();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const [creating, setCreating] = useState(false);

  const {
    outletId, dispatches, isLoading, isError, isRefetching, refetch,
    getQuote, isQuoting, createDispatch, isCreating, cancelDispatch, isCancelling, hasOutlet,
  } = useDeliveryDispatch();

  const canManage = canManageDispatch(user?.role);
  const summary = useMemo(() => summarizeDispatches(dispatches), [dispatches]);

  const onCancel = useCallback(async (d) => {
    try { await cancelDispatch(d.id); }
    catch (err) { Alert.alert('Cancel failed', apiErrorMessage(err, 'Please try again.')); }
  }, [cancelDispatch]);

  const ListHeader = (
    <Animated.View entering={FadeInDown.duration(260)}>
      <View style={s.summaryCard}>
        <View style={s.summaryStat}><Text style={[s.summaryValue, { color: '#3b82f6' }]}>{summary.active}</Text><Text style={s.summaryLabel}>Active</Text></View>
        <View style={s.summaryDivider} />
        <View style={s.summaryStat}><Text style={[s.summaryValue, { color: '#22c55e' }]}>{summary.delivered}</Text><Text style={s.summaryLabel}>Delivered</Text></View>
        <View style={s.summaryDivider} />
        <View style={s.summaryStat}><Text style={[s.summaryValue, { color: '#ef4444' }]}>{summary.cancelled + summary.failed}</Text><Text style={s.summaryLabel}>Cancelled/failed</Text></View>
      </View>
      {canManage ? (
        <TouchableOpacity style={[s.primaryBtn, { marginTop: 12 }]} onPress={() => setCreating(true)} activeOpacity={0.88}>
          <Ionicons name="bicycle-outline" size={17} color="#fff" />
          <Text style={s.actionBtnText}>Book a courier</Text>
        </TouchableOpacity>
      ) : (
        <Text style={s.readOnly}>View only for your role — booking/cancelling needs manager or cashier access.</Text>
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
            <Text style={s.title}>Delivery Dispatch</Text>
            <Text style={s.subtitle} numberOfLines={1}>Own-delivery couriers · {currentOutlet?.name || 'Selected outlet'}</Text>
          </View>
          <View style={[s.headerBadge, { backgroundColor: colors.accent + '18' }]}>
            <Ionicons name="bicycle-outline" size={13} color={colors.accent} />
            <Text style={[s.headerBadgeText, { color: colors.accent }]}>{summary.total}</Text>
          </View>
        </View>
      </SafeAreaView>

      {!hasOutlet ? (
        <EmptyState icon="🏬" title="No outlet selected" subtitle="Choose an outlet to see its courier dispatches." />
      ) : isLoading ? (
        <View style={s.center}><ActivityIndicator size="large" color={colors.accent} /></View>
      ) : isError ? (
        <EmptyState icon="⚠️" title="Couldn't load dispatches" subtitle="Something went wrong. Pull to refresh or retry." action={{ label: 'Retry', onPress: refetch }} />
      ) : (
        <FlashList
          data={dispatches}
          keyExtractor={(d) => String(d.id)}
          estimatedItemSize={170}
          contentContainerStyle={{ padding: 16, paddingBottom: 40 }}
          ListHeaderComponent={ListHeader}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={colors.accent} />}
          ListEmptyComponent={(
            <EmptyState icon="🛵" title="No courier dispatches yet" subtitle="Book a courier for an own-delivery order and it will be tracked here." />
          )}
          renderItem={({ item }) => (
            <View style={{ marginBottom: 12 }}>
              <DispatchCard dispatch={item} canManage={canManage} s={s} onCancel={onCancel} isCancelling={isCancelling} />
            </View>
          )}
        />
      )}

      <CreateSheet
        visible={creating} onClose={() => setCreating(false)} outletId={outletId}
        colors={colors} s={s} getQuote={getQuote} isQuoting={isQuoting}
        createDispatch={createDispatch} isCreating={isCreating}
      />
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

    summaryCard: { flexDirection: 'row', backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, paddingVertical: 16 },
    summaryStat: { flex: 1, alignItems: 'center' },
    summaryDivider: { width: 1, backgroundColor: c.border, marginVertical: 4 },
    summaryValue: { fontSize: 22, fontWeight: '800', letterSpacing: -0.5 },
    summaryLabel: { fontSize: 11, color: c.textMuted, fontWeight: '700', marginTop: 3, textTransform: 'uppercase', letterSpacing: 0.3 },
    readOnly: { fontSize: 12.5, color: c.textMuted, fontWeight: '600', marginTop: 12, textAlign: 'center' },

    card: { backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, padding: 14 },
    cardTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    cardTitle: { fontSize: 15, fontWeight: '800', color: c.text },
    fee: { fontSize: 14, fontWeight: '800', color: c.text },
    pill: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999 },
    pillDot: { width: 6, height: 6, borderRadius: 3 },
    pillText: { fontSize: 11, fontWeight: '800' },
    meta: { fontSize: 12.5, color: c.textSecondary, fontWeight: '600', marginTop: 7, lineHeight: 17 },

    simBanner: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, backgroundColor: '#f59e0b14', borderWidth: 1, borderColor: '#f59e0b33', borderRadius: 10, padding: 10, marginTop: 10 },
    simText: { flex: 1, fontSize: 12, lineHeight: 16, color: '#b45309', fontWeight: '600' },

    actionRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
    primaryBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, height: 48, borderRadius: 12, backgroundColor: c.accent },
    ghostBtn: { paddingHorizontal: 16, height: 48, alignItems: 'center', justifyContent: 'center', borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.pillBg },
    ghostBtnText: { color: c.textSecondary, fontWeight: '700', fontSize: 14 },
    actionBtnText: { color: '#fff', fontWeight: '800', fontSize: 14.5 },
    closeBtn: { height: 48, alignItems: 'center', justifyContent: 'center', borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.pillBg, marginTop: 12 },

    sheetOverlay: { flex: 1, backgroundColor: '#00000066', justifyContent: 'flex-end' },
    sheet: { backgroundColor: c.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20, paddingBottom: 34, maxHeight: '90%' },
    sheetHandle: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.border, marginBottom: 14 },
    sheetTitle: { fontSize: 20, fontWeight: '800', color: c.text, letterSpacing: -0.4 },
    sheetSub: { fontSize: 13, color: c.textMuted, marginTop: 2, fontWeight: '500' },
    fieldLabel: { fontSize: 12, fontWeight: '800', color: c.textMuted, textTransform: 'uppercase', letterSpacing: 0.4, marginTop: 16, marginBottom: 7 },
    input: { borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 12, fontSize: 14, color: c.text, backgroundColor: c.card },
    chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: { paddingHorizontal: 14, height: 36, borderRadius: 999, borderWidth: 1, borderColor: c.border, backgroundColor: c.card, alignItems: 'center', justifyContent: 'center' },
    chipOn: { backgroundColor: c.accent, borderColor: c.accent },
    chipText: { fontSize: 13, fontWeight: '700', color: c.textSecondary },
    chipTextOn: { color: '#fff' },
    quoteBox: { backgroundColor: c.card, borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 12, marginTop: 16, gap: 6 },
    quoteText: { fontSize: 14.5, fontWeight: '800', color: c.text },
  });
}
