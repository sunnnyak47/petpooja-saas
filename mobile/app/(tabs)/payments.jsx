/**
 * Payments — payment transactions for the selected outlet (web PaymentsPage
 * parity): date range, method filter, search, per-method totals from actual
 * payment rows, CSV export as a shared file, and refund (amount + reason +
 * manager PIN; backend MANAGE_PAYMENTS). Owner/manager/cashier.
 */
import React, { useMemo, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator,
  RefreshControl, Alert, Modal, TextInput, Pressable } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../src/context/ThemeContext';
import { useAuth } from '../../src/context/AuthContext';
import { useOutlet } from '../../src/context/OutletContext';
import { useCurrency } from '../../src/hooks/useCurrency';
import { EmptyState } from '../../src/components/EmptyState';
import { normalizeRole } from '../../src/lib/roles';
import { usePayments } from '../../src/hooks/usePayments';
import { filterPayments, summarizePayments, paymentsCsv, validateRefund, num } from '../../src/lib/finance';
import { shareTextFile } from '../../src/lib/downloadShare';

const RANGES = [{ k: 'today', l: 'Today' }, { k: 'week', l: '7 days' }, { k: 'month', l: 'This month' }];
const METHODS = ['all', 'cash', 'card', 'upi', 'eftpos', 'online_prepaid', 'split'];

export default function PaymentsScreen() {
  const { colors: c } = useTheme();
  const router = useRouter();
  const { user } = useAuth();
  const { currentOutlet } = useOutlet();
  const { fmtFull, isAU } = useCurrency();
  const s = useMemo(() => makeStyles(c), [c]);
  const allowed = ['super_admin', 'owner', 'manager', 'cashier'].includes(normalizeRole(user?.role));
  const [range, setRange] = useState('today');
  const [method, setMethod] = useState('all');
  const [search, setSearch] = useState('');
  const [refundFor, setRefundFor] = useState(null);
  const [amount, setAmount] = useState(''); const [reason, setReason] = useState(''); const [pin, setPin] = useState('');
  const { rows, isLoading, isError, error, isRefetching, refetch, refund, from, to } = usePayments(range);
  const visible = useMemo(() => filterPayments(rows, { method, search }), [rows, method, search]);
  const summary = useMemo(() => summarizePayments(visible), [visible]);

  async function onExport() {
    try { await shareTextFile(`payments_${from}_to_${to}.csv`, paymentsCsv(visible)); }
    catch (e) { Alert.alert('Export failed', e?.message || 'Please try again.'); }
  }
  async function onRefund() {
    const problem = validateRefund({ amount, reason, pin, max: refundFor?.grand_total });
    if (problem) { Alert.alert('Check refund details', problem); return; }
    try {
      await refund.mutateAsync({ orderId: refundFor.id, amount, reason: reason.trim(), pin });
      setRefundFor(null); setAmount(''); setReason(''); setPin('');
      Alert.alert('Refund processed', 'The refund was recorded against this order.');
      refetch();
    } catch (e) { Alert.alert('Refund failed', e?.message || 'Please try again.'); }
  }

  const Header = (
    <View style={s.header}>
      <TouchableOpacity style={s.back} onPress={() => router.back()} hitSlop={10}>
        <Ionicons name="chevron-back" size={22} color={c.text} />
      </TouchableOpacity>
      <View style={{ flex: 1 }}>
        <Text style={s.title}>Payments</Text>
        <Text style={s.sub} numberOfLines={1}>Transactions & refunds{currentOutlet?.name ? ` · ${currentOutlet.name}` : ''}</Text>
      </View>
      <TouchableOpacity style={[s.export, !visible.length && s.disabled]} disabled={!visible.length} onPress={onExport}>
        <Ionicons name="share-outline" size={16} color="#fff" /><Text style={s.exportText}>CSV</Text>
      </TouchableOpacity>
    </View>
  );

  if (!allowed) return (<SafeAreaView style={s.root} edges={['top']}>{Header}
    <EmptyState icon="🔒" title="Payments access needed" subtitle="Payment transactions are visible to owners, managers and cashiers." /></SafeAreaView>);

  return (
    <SafeAreaView style={s.root} edges={['top']}>{Header}
      <View style={s.chipRow}>
        {RANGES.map((r) => (
          <TouchableOpacity key={r.k} onPress={() => setRange(r.k)}
            style={[s.chip, range === r.k && s.chipOn]}>
            <Text style={[s.chipText, range === r.k && s.chipTextOn]}>{r.l}</Text>
          </TouchableOpacity>))}
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.methodScroll} contentContainerStyle={s.chipRow}>
        {METHODS.filter((m) => isAU ? m !== 'upi' : m !== 'eftpos').map((m) => (
          <TouchableOpacity key={m} onPress={() => setMethod(m)} style={[s.chip, method === m && s.chipOn]}>
            <Text style={[s.chipText, method === m && s.chipTextOn]}>{m === 'all' ? 'All methods' : m.replace(/_/g, ' ')}</Text>
          </TouchableOpacity>))}
      </ScrollView>
      <TextInput style={s.search} value={search} onChangeText={setSearch}
        placeholder="Search order, invoice or customer" placeholderTextColor={c.textMuted} />

      {isLoading ? <View style={s.center}><ActivityIndicator size="large" color={c.accent} /></View>
        : isError ? <EmptyState icon="⚠️" title="Couldn't load payments" subtitle={error?.message || 'Pull to retry.'}
            action={{ label: 'Retry', onPress: refetch }} />
        : (
        <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={c.accent} />}>
          <View style={s.card}>
            <View style={s.rowBetween}><Text style={s.meta}>{summary.count} paid orders · {from} to {to}</Text>
              <Text style={s.total}>{fmtFull(summary.total)}</Text></View>
            {Object.entries(summary.byMethod).map(([m, amt]) => (
              <View key={m} style={s.rowBetween}>
                <Text style={s.meta}>{m.replace(/_/g, ' ')}</Text><Text style={s.meta}>{fmtFull(amt)}</Text>
              </View>))}
            {summary.refunded > 0 ? <Text style={[s.meta, { color: c.error }]}>Refunded {fmtFull(summary.refunded)}</Text> : null}
          </View>
          {visible.length === 0
            ? <EmptyState icon="🧾" title="No payments" subtitle="No paid orders match this range and filter." />
            : visible.map((o) => (
              <View key={o.id} style={s.card}>
                <View style={s.rowBetween}>
                  <Text style={s.orderNo}>{o.order_number || o.invoice_number || 'Order'}</Text>
                  <Text style={s.total}>{fmtFull(num(o.grand_total))}</Text>
                </View>
                <Text style={s.meta}>{o.customer?.full_name || o.customer_name || 'Walk-in'}
                  {(o.payments || []).length ? ` · ${o.payments.map((p) => `${p.method} ${fmtFull(num(p.amount))}`).join(' + ')}` : ''}
                  {o.created_at ? ` · ${String(o.created_at).slice(0, 10)}` : ''}</Text>
                {num(o.refund_amount) > 0 ? <Text style={[s.meta, { color: c.error }]}>Refunded {fmtFull(num(o.refund_amount))}</Text> : null}
                <TouchableOpacity style={s.refundBtn}
                  onPress={() => { setRefundFor(o); setAmount(String(num(o.grand_total) - num(o.refund_amount))); }}>
                  <Ionicons name="arrow-undo-outline" size={15} color={c.error} />
                  <Text style={s.refundText}>Refund</Text>
                </TouchableOpacity>
              </View>))}
        </ScrollView>)}

      <Modal visible={!!refundFor} transparent animationType="slide" onRequestClose={() => setRefundFor(null)}>
        <View style={s.overlay}><Pressable style={{ flex: 1 }} onPress={() => setRefundFor(null)} />
          <View style={s.sheet}>
            <Text style={s.sheetTitle}>Refund {refundFor?.order_number || ''}</Text>
            <Text style={s.meta}>Order total {fmtFull(num(refundFor?.grand_total))}. Manager PIN required; the refund is audit-logged.</Text>
            <TextInput style={s.input} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder="Refund amount" placeholderTextColor={c.textMuted} />
            <TextInput style={s.input} value={reason} onChangeText={setReason} placeholder="Reason" placeholderTextColor={c.textMuted} />
            <TextInput style={s.input} value={pin} onChangeText={setPin} keyboardType="number-pad" secureTextEntry placeholder="Manager PIN" placeholderTextColor={c.textMuted} />
            <TouchableOpacity style={[s.btn, refund.isPending && s.disabled]} disabled={refund.isPending} onPress={onRefund}>
              <Text style={s.btnText}>{refund.isPending ? 'Processing…' : 'Process refund'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={s.cancel} onPress={() => setRefundFor(null)}><Text style={s.meta}>Cancel</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

function makeStyles(c) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: c.bg },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 10, backgroundColor: c.headerBg },
    back: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
    title: { fontSize: 22, fontWeight: '800', color: c.text, letterSpacing: -0.5 },
    sub: { fontSize: 13, color: c.textSecondary, marginTop: 2 },
    export: { flexDirection: 'row', gap: 5, alignItems: 'center', backgroundColor: c.accent, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
    exportText: { color: '#fff', fontWeight: '800', fontSize: 13 },
    disabled: { opacity: 0.5 },
    chipRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingVertical: 8 },
    methodScroll: { flexGrow: 0 },
    chip: { borderWidth: 1, borderColor: c.border, borderRadius: 999, paddingHorizontal: 13, paddingVertical: 7, backgroundColor: c.card },
    chipOn: { backgroundColor: c.accent, borderColor: c.accent },
    chipText: { color: c.textSecondary, fontWeight: '700', fontSize: 13, textTransform: 'capitalize' },
    chipTextOn: { color: '#fff' },
    search: { marginHorizontal: 16, marginBottom: 4, backgroundColor: c.card, borderWidth: 1, borderColor: c.border,
      borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: c.text, fontSize: 14 },
    body: { padding: 16, paddingBottom: 40, gap: 10 },
    card: { backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, padding: 15, gap: 5 },
    rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
    orderNo: { fontSize: 15, fontWeight: '800', color: c.text, flexShrink: 1 },
    total: { fontSize: 15, fontWeight: '800', color: c.accent },
    meta: { fontSize: 13, color: c.textSecondary, lineHeight: 18 },
    refundBtn: { flexDirection: 'row', gap: 5, alignItems: 'center', alignSelf: 'flex-start', marginTop: 4,
      borderWidth: 1, borderColor: c.error + '55', borderRadius: 9, paddingHorizontal: 11, paddingVertical: 6 },
    refundText: { color: c.error, fontWeight: '700', fontSize: 13 },
    overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
    sheet: { backgroundColor: c.card, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 20, gap: 11 },
    sheetTitle: { fontSize: 18, fontWeight: '800', color: c.text },
    input: { backgroundColor: c.bg, borderWidth: 1, borderColor: c.border, borderRadius: 12,
      paddingHorizontal: 14, paddingVertical: 12, color: c.text, fontSize: 15 },
    btn: { backgroundColor: c.error, borderRadius: 12, paddingVertical: 13, alignItems: 'center' },
    btnText: { color: '#fff', fontWeight: '800', fontSize: 15 },
    cancel: { alignItems: 'center', paddingVertical: 6 },
  });
}
