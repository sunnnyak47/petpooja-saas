/**
 * Support — Owner App
 * FAQ, contact, system diagnostics
 */
import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Linking,
  TextInput,
  Alert,
  ActivityIndicator,
  RefreshControl,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Constants from 'expo-constants';
import api from '../../src/lib/api';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { TYPE } from '../../src/constants/typography';
import { useTheme } from '../../src/context/ThemeContext';
import { PressCard } from '../../src/components/PressCard';
import { useSupportTickets } from '../../src/hooks/useGrowth';
import { TICKET_PRIORITIES, ticketStatusMeta, buildTicketPayload, buildReplyPayload } from '../../src/lib/growth';

const FAQ = [
  { q: 'How do I void an order?', a: 'On the POS terminal, open the order → tap "..." → select "Void". This requires manager/owner approval.' },
  { q: 'How do I process a refund?', a: 'Go to Orders → find the order → tap "Refund". You can do partial or full refund. The amount is returned to the original payment method.' },
  { q: 'How do alerts work?', a: 'The system monitors for voids, refunds above thresholds, low stock, late clock-ins, and cash variances. You receive push notifications and can review them in the Alerts tab.' },
  { q: 'Can I change menu prices from the app?', a: 'Yes — open Menu Items in the app to edit items, prices and availability. Changes sync to POS and online channels.' },
  { q: 'How is EOD reconciliation done?', a: 'At end of day, the cashier counts cash and enters the actual amount. The system compares with expected cash and flags any variance.' },
  { q: 'What does the cost percentage mean?', a: 'Labour cost percentage = (total staff wages / total revenue) × 100. Industry standard is 25-35% for restaurants.' },
];


function SupportTickets({ colors }) {
  const { tickets, isLoading, isError, refetch, createTicket, isCreating, replyTicket, isReplying } = useSupportTickets();
  const [showForm, setShowForm] = useState(false);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState('MEDIUM');
  const [openId, setOpenId] = useState(null);
  const [reply, setReply] = useState('');

  const submit = useCallback(async () => {
    const built = buildTicketPayload({ subject, body, priority });
    if (!built.ok) { Alert.alert('Check ticket', built.error); return; }
    try {
      await createTicket(built.payload);
      setSubject(''); setBody(''); setPriority('MEDIUM'); setShowForm(false);
      Alert.alert('Ticket raised', 'Our support team will reply here. You will see the status update on this screen.');
    } catch (e) {
      Alert.alert('Could not raise ticket', e?.response?.data?.message || e?.message || 'Please retry.');
    }
  }, [subject, body, priority, createTicket]);

  const submitReply = useCallback(async (id) => {
    const built = buildReplyPayload(reply);
    if (!built.ok) { Alert.alert('Check reply', built.error); return; }
    try { await replyTicket(id, built.payload); setReply(''); }
    catch (e) { Alert.alert('Could not reply', e?.response?.data?.message || e?.message || 'Please retry.'); }
  }, [reply, replyTicket]);

  const input = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, color: colors.text, marginBottom: 10 };
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
        <Text style={[s.sectionTitle, { color: colors.text, marginTop: 0 }]}>My Support Tickets</Text>
        <TouchableOpacity onPress={() => setShowForm((v) => !v)} hitSlop={8}>
          <Text style={{ color: colors.accent, fontWeight: '700' }}>{showForm ? 'Cancel' : '+ New ticket'}</Text>
        </TouchableOpacity>
      </View>
      {showForm ? (
        <View style={[s.infoCard, { backgroundColor: colors.card, borderColor: colors.border, marginTop: 10 }]}>
          <TextInput style={input} value={subject} onChangeText={setSubject} placeholder="Subject (e.g. Billing not printing)" placeholderTextColor={colors.textMuted} maxLength={150} />
          <TextInput style={[input, { minHeight: 84, textAlignVertical: 'top' }]} value={body} onChangeText={setBody} placeholder="Describe the problem…" placeholderTextColor={colors.textMuted} multiline maxLength={4000} />
          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
            {TICKET_PRIORITIES.map((p) => (
              <TouchableOpacity key={p} onPress={() => setPriority(p)}
                style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: priority === p ? colors.accent : colors.border, backgroundColor: priority === p ? colors.accent : 'transparent' }}>
                <Text style={{ color: priority === p ? '#fff' : colors.text, fontWeight: '700', fontSize: 12 }}>{p}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <TouchableOpacity onPress={submit} disabled={isCreating}
            style={{ backgroundColor: colors.accent, borderRadius: 10, paddingVertical: 12, alignItems: 'center', opacity: isCreating ? 0.6 : 1 }}>
            <Text style={{ color: '#fff', fontWeight: '700' }}>{isCreating ? 'Sending…' : 'Raise ticket'}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {isLoading ? (
        <ActivityIndicator color={colors.accent} style={{ marginVertical: 16 }} />
      ) : isError ? (
        <View style={[s.infoCard, { backgroundColor: colors.card, borderColor: colors.border, marginTop: 10 }]}>
          <Text style={{ color: colors.textSecondary }}>Could not load your tickets.</Text>
          <TouchableOpacity onPress={refetch} style={{ marginTop: 8 }}><Text style={{ color: colors.accent, fontWeight: '700' }}>Retry</Text></TouchableOpacity>
        </View>
      ) : tickets.length === 0 ? (
        <Text style={{ color: colors.textMuted, marginTop: 8 }}>No tickets yet. Raise one above and replies will appear here.</Text>
      ) : tickets.map((ticket) => {
        const meta = ticketStatusMeta(ticket.status);
        const open = openId === ticket.id;
        return (
          <View key={ticket.id} style={[s.infoCard, { backgroundColor: colors.card, borderColor: colors.border, marginTop: 10 }]}>
            <TouchableOpacity onPress={() => setOpenId(open ? null : ticket.id)} activeOpacity={0.8}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Text style={{ color: colors.text, fontWeight: '700', flex: 1 }}>{ticket.subject}</Text>
                <Text style={{ color: meta.color, fontWeight: '800', fontSize: 12 }}>{meta.label}</Text>
              </View>
              <Text style={{ color: colors.textMuted, fontSize: 12, marginTop: 3 }}>
                {ticket.id} · {ticket.priority} · {ticket.created_at ? new Date(ticket.created_at).toLocaleDateString() : ''}
              </Text>
            </TouchableOpacity>
            {open ? (
              <View style={{ marginTop: 10, gap: 8 }}>
                <Text style={{ color: colors.textSecondary, lineHeight: 20 }}>{ticket.body}</Text>
                {(ticket.replies || []).map((r) => (
                  <View key={r.id} style={{ borderLeftWidth: 3, borderLeftColor: r.from === 'admin' ? colors.accent : colors.border, paddingLeft: 10 }}>
                    <Text style={{ color: colors.textMuted, fontSize: 12, fontWeight: '700' }}>{r.from === 'admin' ? 'Support team' : 'You'} · {r.created_at ? new Date(r.created_at).toLocaleString() : ''}</Text>
                    <Text style={{ color: colors.textSecondary, lineHeight: 20 }}>{r.body}</Text>
                  </View>
                ))}
                <TextInput style={input} value={reply} onChangeText={setReply} placeholder="Add a reply…" placeholderTextColor={colors.textMuted} multiline maxLength={4000} />
                <TouchableOpacity onPress={() => submitReply(ticket.id)} disabled={isReplying}
                  style={{ backgroundColor: colors.accent, borderRadius: 10, paddingVertical: 11, alignItems: 'center', opacity: isReplying ? 0.6 : 1 }}>
                  <Text style={{ color: '#fff', fontWeight: '700' }}>{isReplying ? 'Sending…' : 'Send reply'}</Text>
                </TouchableOpacity>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export default function SupportScreen() {
  const [expandedIdx, setExpandedIdx] = useState(null);
  const { colors } = useTheme();
  // Support contacts come from platform config (GET /superadmin/config/public).
  // Empty = not configured by the platform owner; show that honestly instead
  // of a hardcoded number that rings a stranger.
  const [contact, setContact] = useState({ whatsapp: '', email: '' });
  useEffect(() => {
    let alive = true;
    api.get('/superadmin/config/public')
      .then((res) => {
        const cfg = res?.data ?? res ?? {};
        if (alive) setContact({ whatsapp: cfg.support_whatsapp || '', email: cfg.support_email || '' });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  return (
    <SafeAreaView style={[s.safe, { backgroundColor: colors.bg }]}>
      <View style={[s.header, { backgroundColor: colors.headerBg, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={12}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={[s.headerTitle, { color: colors.text }]}>Help & Support</Text>
        <View style={{ width: 24 }} />
      </View>

      <ScrollView contentContainerStyle={s.scroll}>
        {/* Contact Cards */}
        <View style={s.contactGrid}>
          <PressCard
            style={[s.contactCard, { backgroundColor: colors.card, borderColor: colors.border, opacity: contact.whatsapp ? 1 : 0.55 }]}
            onPress={() => {
              if (contact.whatsapp) Linking.openURL(`tel:${contact.whatsapp.replace(/[^+0-9]/g, '')}`);
            }}
          >
            <View style={[s.contactIcon, { backgroundColor: '#dcfce7' }]}>
              <Ionicons name="call" size={22} color="#16a34a" />
            </View>
            <Text style={[s.contactLabel, { color: colors.text }]}>Call Support</Text>
            <Text style={[s.contactSub, { color: colors.textMuted }]}>{contact.whatsapp || 'Not configured yet'}</Text>
          </PressCard>

          <PressCard
            style={[s.contactCard, { backgroundColor: colors.card, borderColor: colors.border, opacity: contact.email ? 1 : 0.55 }]}
            onPress={() => {
              if (contact.email) Linking.openURL(`mailto:${contact.email}`);
            }}
          >
            <View style={[s.contactIcon, { backgroundColor: '#eff6ff' }]}>
              <Ionicons name="mail" size={22} color="#2563eb" />
            </View>
            <Text style={[s.contactLabel, { color: colors.text }]}>Email Us</Text>
            <Text style={[s.contactSub, { color: colors.textMuted }]}>{contact.email || 'Not configured yet'}</Text>
          </PressCard>
        </View>

        <SupportTickets colors={colors} />

        {/* FAQ */}
        <Text style={[s.sectionTitle, { color: colors.text }]}>Frequently Asked Questions</Text>
        {FAQ.map((item, i) => (
          <TouchableOpacity
            key={i}
            style={[s.faqCard, { backgroundColor: colors.card, borderColor: colors.border }]}
            activeOpacity={0.7}
            onPress={() => setExpandedIdx(expandedIdx === i ? null : i)}
          >
            <View style={s.faqHeader}>
              <Text style={[s.faqQ, { color: colors.text }]}>{item.q}</Text>
              <Ionicons
                name={expandedIdx === i ? 'chevron-up' : 'chevron-down'}
                size={18}
                color={colors.textMuted}
              />
            </View>
            {expandedIdx === i && (
              <Text style={[s.faqA, { color: colors.textSecondary }]}>{item.a}</Text>
            )}
          </TouchableOpacity>
        ))}

        {/* System Info */}
        <Text style={[s.sectionTitle, { color: colors.text }]}>System Info</Text>
        <View style={[s.infoCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {[
            { label: 'App Version', value: Constants.expoConfig?.version || '—' },
            { label: 'Expo SDK', value: Constants.expoConfig?.sdkVersion?.split('.')[0] || '54' },
            { label: 'Backend', value: (api.defaults.baseURL || '').replace(/^https?:\/\//, '').replace(/\/api\/?$/, '') || '—' },
          ].map(row => (
            <View key={row.label} style={[s.infoRow, { borderBottomColor: colors.borderLight }]}>
              <Text style={[s.infoLabel, { color: colors.textMuted }]}>{row.label}</Text>
              <Text style={[s.infoValue, { color: colors.text }, row.color && { color: row.color }]}>{row.value}</Text>
            </View>
          ))}
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>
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
  scroll: { padding: 16, gap: 14 },
  contactGrid: { flexDirection: 'row', gap: 12 },
  contactCard: {
    flex: 1,
    backgroundColor: '#FFF',
    borderRadius: 14,
    padding: 18,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  contactIcon: {
    width: 48,
    height: 48,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  contactLabel: { ...TYPE.bodyMed, color: '#0f172a' },
  contactSub: { ...TYPE.caption, color: '#94a3b8', marginTop: 2 },
  sectionTitle: { ...TYPE.bodyMed, color: '#0f172a', marginTop: 8 },
  faqCard: {
    backgroundColor: '#FFF',
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  faqHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  faqQ: { ...TYPE.bodyMed, color: '#0f172a', flex: 1, marginRight: 10 },
  faqA: { ...TYPE.small, color: '#475569', marginTop: 10, lineHeight: 20 },
  infoCard: {
    backgroundColor: '#FFF',
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#f8fafc',
  },
  infoLabel: { ...TYPE.small, color: '#94a3b8' },
  infoValue: { ...TYPE.smallMed, color: '#0f172a' },
});
