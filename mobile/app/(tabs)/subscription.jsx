/**
 * Subscription & Billing — MSRM plan status, usage, upgrade plans and
 * subscription invoices (web SubscriptionPage parity). Owner/manager only
 * (backend /billing/me/*); upgrade is owner-only. Payment completes via the
 * server-issued payment link in the browser; mock/unconfigured states are
 * shown honestly, never as a fake checkout.
 */
import React, { useMemo, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator,
  RefreshControl, Alert, Linking } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../src/context/ThemeContext';
import { useAuth } from '../../src/context/AuthContext';
import { useCurrency } from '../../src/hooks/useCurrency';
import { EmptyState } from '../../src/components/EmptyState';
import { canAccessOwner, normalizeRole } from '../../src/lib/roles';
import { useSubscription } from '../../src/hooks/useSubscription';
import { subscriptionStatus, summarizeInvoices, invoiceAmount, isInvoicePayable,
  isMockPaymentLink, planPrice, num } from '../../src/lib/finance';
import { downloadAndShare } from '../../src/lib/downloadShare';

const tone = (t, c) => t === 'success' ? c.success : t === 'error' ? c.error
  : t === 'warning' ? c.warning : t === 'accent' ? c.accent : c.textMuted;

export default function SubscriptionScreen() {
  const { colors: c } = useTheme();
  const router = useRouter();
  const { user } = useAuth();
  const { fmtFull } = useCurrency();
  const s = useMemo(() => makeStyles(c), [c]);
  const allowed = canAccessOwner(user?.role);
  const isOwner = normalizeRole(user?.role) === 'owner';
  const { subscription, plan, usage, invoices, plans, isLoading, isError, error,
    plansError, isRefetching, refetch, payInvoice, upgrade } = useSubscription(allowed);
  const [busy, setBusy] = useState(null);

  const status = subscriptionStatus(subscription);
  const invSummary = summarizeInvoices(invoices);

  async function openPaymentLink(invoiceId) {
    const res = await payInvoice.mutateAsync(invoiceId);
    if (isMockPaymentLink(res || {})) {
      Alert.alert('Online payment not configured',
        'This server returned a mock payment link, so no real payment page exists yet. Please contact support to pay this invoice.');
      return false;
    }
    if (res?.payment_link_url) { await Linking.openURL(res.payment_link_url); return true; }
    Alert.alert('No payment link', 'The server did not return a payment link. Please contact support.');
    return false;
  }

  async function onPay(inv) {
    setBusy(`pay-${inv.id}`);
    try { await openPaymentLink(inv.id); }
    catch (e) { Alert.alert('Could not start payment', e?.message || 'Please try again.'); }
    finally { setBusy(null); refetch(); }
  }

  function onUpgrade(p) {
    if (!isOwner) { Alert.alert('Owner only', 'Only the account owner can upgrade the plan.'); return; }
    Alert.alert(`Upgrade to ${p.name}?`,
      `Server-priced at ${fmtFull(planPrice(p))}/month incl. tax. An upgrade invoice is created, then payment opens in your browser. Your plan changes only after payment is confirmed.`,
      [{ text: 'Cancel', style: 'cancel' }, { text: 'Create invoice & pay', onPress: async () => {
        setBusy(`up-${p.code}`);
        try {
          const res = await upgrade.mutateAsync(p.code);
          const invoiceId = res?.invoice?.id;
          if (invoiceId) await openPaymentLink(invoiceId);
          else Alert.alert('Upgrade invoice created', 'Find it under Invoices below and tap Pay to complete payment.');
        } catch (e) {
          // 503 = Razorpay unconfigured; invoice was still created for manual payment.
          Alert.alert(e?.status === 503 ? 'Online payment not configured' : 'Could not start upgrade',
            e?.status === 503
              ? 'Your upgrade invoice was created for manual payment — see Invoices below. No checkout was faked and no money was taken.'
              : (e?.message || 'Please try again.'));
        } finally { setBusy(null); refetch(); }
      } }]);
  }

  async function onPdf(inv) {
    setBusy(`pdf-${inv.id}`);
    try {
      await downloadAndShare(`/billing/me/invoices/${inv.id}/invoice.pdf`,
        `${inv.invoice_number || 'subscription-invoice'}.pdf`);
    } catch (e) { Alert.alert('Could not download PDF', e?.message || 'Please try again.'); }
    finally { setBusy(null); }
  }

  const Header = (
    <View style={s.header}>
      <TouchableOpacity style={s.back} onPress={() => router.back()} hitSlop={10}>
        <Ionicons name="chevron-back" size={22} color={c.text} />
      </TouchableOpacity>
      <View style={{ flex: 1 }}>
        <Text style={s.title}>Subscription & Billing</Text>
        <Text style={s.sub}>Your MSRM plan, usage and invoices</Text>
      </View>
    </View>
  );

  if (!allowed) return (<SafeAreaView style={s.root} edges={['top']}>{Header}
    <EmptyState icon="🔒" title="Owner / manager only" subtitle="Subscription and billing are visible to the account owner and managers." /></SafeAreaView>);
  if (isLoading) return (<SafeAreaView style={s.root} edges={['top']}>{Header}
    <View style={s.center}><ActivityIndicator size="large" color={c.accent} /></View></SafeAreaView>);
  if (isError) return (<SafeAreaView style={s.root} edges={['top']}>{Header}
    <EmptyState icon="⚠️" title="Couldn't load subscription" subtitle={error?.message || 'Pull to retry.'}
      action={{ label: 'Retry', onPress: refetch }} /></SafeAreaView>);

  return (
    <SafeAreaView style={s.root} edges={['top']}>{Header}
      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={c.accent} />}>
        <View style={s.card}>
          <View style={s.rowBetween}>
            <Text style={s.planName}>{plan?.name || subscription?.plan_name || 'No plan'}</Text>
            <View style={[s.pill, { backgroundColor: tone(status.tone, c) + '1e' }]}>
              <Text style={[s.pillText, { color: tone(status.tone, c) }]}>{status.label}</Text>
            </View>
          </View>
          {status.detail ? <Text style={s.meta}>{status.detail}</Text> : null}
          {plan ? <Text style={s.meta}>{fmtFull(planPrice(plan))}/month incl. tax
            {plan.free_txns_monthly ? ` · ${plan.free_txns_monthly} free transactions/month` : ''}
            {plan.max_outlets ? ` · up to ${plan.max_outlets} outlets` : ''}</Text> : null}
          {invSummary.dueCount > 0 ? (
            <Text style={[s.meta, { color: c.warning, fontWeight: '700' }]}>
              {invSummary.dueCount} invoice{invSummary.dueCount === 1 ? '' : 's'} due · {fmtFull(invSummary.due)}
            </Text>) : null}
        </View>

        {usage ? (
          <View style={s.card}>
            <Text style={s.section}>Usage this month{usage.period ? ` · ${usage.period}` : ''}</Text>
            <View style={s.grid}>
              <Stat s={s} label="Transactions" value={String(num(usage.txn_count))} />
              <Stat s={s} label="Free left" value={String(num(usage.free_remaining))} />
              <Stat s={s} label="Estimated total" value={fmtFull(num(usage.estimated_total))} />
            </View>
            {(usage.by_channel || []).map((ch) => (
              <View key={ch.channel} style={s.rowBetween}>
                <Text style={s.meta}>{ch.channel} · {ch.count} txns</Text>
                <Text style={s.meta}>{fmtFull(num(ch.fee))} fee</Text>
              </View>))}
            <Text style={s.note}>Estimate only — the issued invoice is the final amount.</Text>
          </View>) : null}

        <Text style={s.sectionHead}>Upgrade plan</Text>
        {plansError ? <Text style={s.meta}>Couldn't load upgrade plans. Pull to retry.</Text>
          : plans.length === 0 ? <Text style={s.meta}>No paid plans available online yet. Contact support to upgrade.</Text>
          : plans.map((p) => {
            const current = plan && (p.id === plan.id || p.code === plan.code);
            return (
              <View key={p.code} style={s.card}>
                <View style={s.rowBetween}>
                  <Text style={s.planName}>{p.name}</Text>
                  <Text style={s.price}>{fmtFull(planPrice(p))}/mo</Text>
                </View>
                {p.description ? <Text style={s.meta}>{p.description}</Text> : null}
                <TouchableOpacity style={[s.btn, (current || busy) && s.btnDisabled]} disabled={!!current || !!busy}
                  onPress={() => onUpgrade(p)}>
                  <Text style={s.btnText}>{current ? 'Current plan'
                    : busy === `up-${p.code}` ? 'Creating invoice…' : isOwner ? 'Upgrade & pay' : 'Owner can upgrade'}</Text>
                </TouchableOpacity>
              </View>);
          })}

        <Text style={s.sectionHead}>Invoices</Text>
        {invoices.length === 0 ? <Text style={s.meta}>No subscription invoices yet.</Text>
          : invoices.map((inv) => (
            <View key={inv.id} style={s.card}>
              <View style={s.rowBetween}>
                <Text style={s.planName}>{inv.invoice_number || 'Invoice'}</Text>
                <Text style={s.price}>{fmtFull(invoiceAmount(inv))}</Text>
              </View>
              <Text style={s.meta}>{String(inv.status || '').replace(/_/g, ' ')}
                {inv.billing_period ? ` · ${inv.billing_period}` : ''}
                {inv.due_at ? ` · due ${String(inv.due_at).slice(0, 10)}` : ''}</Text>
              <View style={s.actions}>
                {isInvoicePayable(inv) ? (
                  <TouchableOpacity style={[s.btn, s.btnSmall, busy && s.btnDisabled]} disabled={!!busy} onPress={() => onPay(inv)}>
                    <Text style={s.btnText}>{busy === `pay-${inv.id}` ? 'Opening…' : 'Pay'}</Text>
                  </TouchableOpacity>) : null}
                <TouchableOpacity style={[s.btnGhost, busy && s.btnDisabled]} disabled={!!busy} onPress={() => onPdf(inv)}>
                  <Text style={s.btnGhostText}>{busy === `pdf-${inv.id}` ? 'Downloading…' : 'PDF'}</Text>
                </TouchableOpacity>
              </View>
            </View>))}
        <Text style={s.note}>Payments open on the payment provider's page in your browser. This app never collects card details.</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

function Stat({ s, label, value }) {
  return (<View style={s.stat}><Text style={s.statLabel}>{label}</Text><Text style={s.statValue}>{value}</Text></View>);
}

function makeStyles(c) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: c.bg },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 12, backgroundColor: c.headerBg },
    back: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
    title: { fontSize: 22, fontWeight: '800', color: c.text, letterSpacing: -0.5 },
    sub: { fontSize: 13, color: c.textSecondary, marginTop: 2 },
    body: { padding: 16, paddingBottom: 40, gap: 12 },
    card: { backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, padding: 16, gap: 6 },
    rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
    planName: { fontSize: 16, fontWeight: '800', color: c.text, flexShrink: 1 },
    price: { fontSize: 15, fontWeight: '800', color: c.accent },
    meta: { fontSize: 13, color: c.textSecondary, lineHeight: 18 },
    note: { fontSize: 12, color: c.textMuted, lineHeight: 17 },
    pill: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
    pillText: { fontSize: 11.5, fontWeight: '800', textTransform: 'capitalize' },
    section: { fontSize: 15, fontWeight: '800', color: c.text },
    sectionHead: { fontSize: 16, fontWeight: '800', color: c.text, marginTop: 8 },
    grid: { flexDirection: 'row', gap: 8 },
    stat: { flex: 1, backgroundColor: c.bg, borderRadius: 12, padding: 10 },
    statLabel: { fontSize: 11, color: c.textMuted, fontWeight: '700' },
    statValue: { fontSize: 15, color: c.text, fontWeight: '800', marginTop: 2 },
    actions: { flexDirection: 'row', gap: 8, marginTop: 6 },
    btn: { backgroundColor: c.accent, borderRadius: 12, paddingVertical: 12, alignItems: 'center', marginTop: 6 },
    btnSmall: { flex: 1, marginTop: 0, paddingVertical: 10 },
    btnDisabled: { opacity: 0.5 },
    btnText: { color: '#fff', fontWeight: '800', fontSize: 14 },
    btnGhost: { borderWidth: 1, borderColor: c.border, borderRadius: 12, paddingVertical: 10, paddingHorizontal: 18, alignItems: 'center' },
    btnGhostText: { color: c.text, fontWeight: '700', fontSize: 14 },
  });
}
