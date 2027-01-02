import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  Modal,
  RefreshControl,
  Platform,
  Pressable,
  Alert,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { PressCard } from '../../src/components/PressCard';
import SkeletonBox from '../../src/components/SkeletonBox';
import { EmptyState } from '../../src/components/EmptyState';
import { useOfflineTables } from '../../src/hooks/useOfflineTables';
import { useOpenOrders } from '../../src/hooks/useBilling';
import { useOutlet } from '../../src/context/OutletContext';
import { useCurrency } from '../../src/hooks/useCurrency';
import QRScanner from '../../src/components/QRScanner';
import api from '../../src/lib/api';

// ─── Constants ────────────────────────────────────────────────────────────────

// Floor plan positions — (left, top) in px on a 360-wide canvas (height ~480)
const FLOOR_POSITIONS = {
  t1:  { left: 20,  top: 20  },
  t2:  { left: 115, top: 20  },
  t3:  { left: 210, top: 20  },
  t4:  { left: 305, top: 20  },  // partially offscreen → scroll
  t5:  { left: 20,  top: 130 },
  t6:  { left: 115, top: 130 },
  t7:  { left: 210, top: 130 },
  t8:  { left: 305, top: 130 },
  t9:  { left: 20,  top: 240 },
  t10: { left: 115, top: 240 },
  t11: { left: 210, top: 240 },
  t12: { left: 305, top: 240 },
};

// ─── Status Config ────────────────────────────────────────────────────────────

const STATUS = {
  empty:        { label: 'Empty',        color: '#16a34a', bg: '#f0fdf4', icon: 'checkmark-circle-outline' },
  occupied:     { label: 'Occupied',     color: '#2563eb', bg: '#eff6ff', icon: 'people'                   },
  reserved:     { label: 'Reserved',     color: '#d97706', bg: '#fffbeb', icon: 'calendar-outline'         },
  bill_pending: { label: 'Bill Pending', color: '#dc2626', bg: '#fef2f2', icon: 'receipt-outline'          },
  cleaning:     { label: 'Cleaning',     color: '#94a3b8', bg: '#f1f5f9', icon: 'construct-outline'        },
};

const ALL_STATUSES = ['empty', 'occupied', 'reserved', 'bill_pending', 'cleaning'];

const FILTER_PILLS = [
  { key: 'all',          label: 'All'          },
  { key: 'occupied',     label: 'Occupied'     },
  { key: 'bill_pending', label: 'Bill Pending' },
  { key: 'reserved',     label: 'Reserved'     },
  { key: 'empty',        label: 'Empty'        },
  { key: 'cleaning',     label: 'Cleaning'     },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

const formatAmount = (n, symbol = '') =>
  n >= 1000 ? `${symbol}${(n / 1000).toFixed(1)}k` : `${symbol}${n}`;

const elapsedMins = (sinceMs) => {
  if (!sinceMs) return 0;
  return Math.floor((Date.now() - sinceMs) / 60000);
};

const formatElapsed = (sinceMs) => {
  const m = elapsedMins(sinceMs);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h ${rem}m` : `${h}h`;
};

// ─── Skeleton ─────────────────────────────────────────────────────────────────

function TablesSkeleton() {
  return (
    <View style={{ padding: 20, gap: 16 }}>
      <SkeletonBox width="55%" height={26} borderRadius={6} color="#f1f5f9" />
      <View style={{ flexDirection: 'row', gap: 8, marginBottom: 8 }}>
        {[0, 1, 2, 3].map(i => (
          <SkeletonBox key={i} width={72} height={36} borderRadius={999} color="#f1f5f9" />
        ))}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
        {[0, 1, 2, 3, 4, 5].map(i => (
          <SkeletonBox key={i} width="47%" height={110} borderRadius={16} color="#f1f5f9" />
        ))}
      </View>
    </View>
  );
}

// ─── GridTableCard ────────────────────────────────────────────────────────────

function GridTableCard({ table, onPress, onLongPress, mergeMode, mergeSourceId }) {
  const { symbol } = useCurrency();
  const st = STATUS[table.status] || STATUS.empty;
  const isOccupied = table.status === 'occupied';
  const isBill = table.status === 'bill_pending';
  const isReserved = table.status === 'reserved';
  const isActive = isOccupied || isBill;
  const isMergeTarget = mergeMode && table.id !== mergeSourceId && table.status !== 'empty';
  const isMergeSource = mergeMode && table.id === mergeSourceId;

  return (
    <Pressable
      onPress={() => onPress(table)}
      onLongPress={() => onLongPress(table)}
      delayLongPress={400}
      style={({ pressed }) => [
        styles.card,
        { borderLeftColor: st.color },
        pressed && { opacity: 0.85, transform: [{ scale: 0.97 }] },
        isMergeTarget && styles.cardMergeTarget,
        isMergeSource && styles.cardMergeSource,
      ]}
    >
      {/* Top row */}
      <View style={styles.cardTopRow}>
        <Text style={styles.tableNum}>T-{table.number}</Text>
        <View style={[styles.statusBadge, { backgroundColor: st.bg }]}>
          <Ionicons name={st.icon} size={10} color={st.color} />
          <Text style={[styles.statusBadgeText, { color: st.color }]}>{st.label}</Text>
        </View>
      </View>

      {/* Capacity */}
      <View style={styles.capacityRow}>
        <Ionicons name="people-outline" size={12} color="#94a3b8" />
        <Text style={styles.capacityText}>{table.capacity} seats</Text>
      </View>

      {/* Occupied content */}
      {isActive && (
        <View style={styles.cardContent}>
          <View style={styles.cardRow}>
            <Ionicons name="time-outline" size={11} color="#94a3b8" />
            <Text style={styles.cardMeta}>{formatElapsed(table.sinceMs)}</Text>
            <Text style={styles.dot}>·</Text>
            <Text style={styles.cardMeta}>👥 {table.covers}</Text>
          </View>
          <Text style={styles.amountText}>{formatAmount(table.amount, symbol)}</Text>
        </View>
      )}

      {/* Cleaning timer + "ready to seat" reminder */}
      {table.status === 'cleaning' && (
        <View style={styles.cardContent}>
          <View style={styles.cardRow}>
            <Ionicons name="construct-outline" size={11} color="#94a3b8" />
            <Text style={styles.cardMeta}>Cleaning · {formatElapsed(table.cleaningSince)}</Text>
          </View>
          {elapsedMins(table.cleaningSince) >= 3 && (
            <View style={{ marginTop: 4, alignSelf: 'flex-start', backgroundColor: '#fef2f2', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3 }}>
              <Text style={{ color: '#dc2626', fontSize: 11, fontWeight: '700' }}>⏰ Ready to seat?</Text>
            </View>
          )}
        </View>
      )}

      {/* Reserved */}
      {isReserved && (
        <View style={styles.cardContent}>
          {!!table.guestName && <Text style={styles.guestName} numberOfLines={1}>{table.guestName}</Text>}
          {!!table.reservedAt && (
            <View style={styles.cardRow}>
              <Ionicons name="time-outline" size={11} color="#94a3b8" />
              <Text style={styles.cardMeta}>At {table.reservedAt}</Text>
            </View>
          )}
        </View>
      )}

      {/* Empty / Cleaning */}
      {!isActive && !isReserved && (
        <View style={styles.centerStatus}>
          <Text style={[styles.centerStatusText, { color: st.color }]}>{st.label}</Text>
        </View>
      )}

      {/* Merged indicator */}
      {table.mergedWith && table.mergedWith.length > 0 && (
        <View style={styles.mergedTag}>
          <Ionicons name="git-merge-outline" size={9} color="#2563eb" />
          <Text style={styles.mergedTagText}>+T{table.mergedWith.join(', T')}</Text>
        </View>
      )}
    </Pressable>
  );
}

// ─── FloorTableCard ───────────────────────────────────────────────────────────

function FloorTableCard({ table, onPress, onLongPress, mergeMode, mergeSourceId, position }) {
  const st = STATUS[table.status] || STATUS.empty;
  const isActive = table.status === 'occupied' || table.status === 'bill_pending';
  const isMergeSource = mergeMode && table.id === mergeSourceId;
  const isMergeTarget = mergeMode && table.id !== mergeSourceId && table.status !== 'empty';

  return (
    <Pressable
      onPress={() => onPress(table)}
      onLongPress={() => onLongPress(table)}
      delayLongPress={400}
      style={({ pressed }) => [
        styles.floorCard,
        {
          left: position.left,
          top: position.top,
          borderColor: st.color,
          backgroundColor: st.bg,
        },
        pressed && { opacity: 0.8 },
        isMergeSource && { borderWidth: 3, borderStyle: 'dashed' },
        isMergeTarget && { borderWidth: 3 },
      ]}
    >
      <Text style={[styles.floorNum, { color: st.color }]}>{table.number}</Text>
      {isActive && (
        <Text style={[styles.floorCovers, { color: st.color }]}>👥{table.covers}</Text>
      )}
      {table.status === 'reserved' && (
        <Text style={[styles.floorCovers, { color: st.color }]}>📅</Text>
      )}    </Pressable>
  );
}

// ─── QuickActionsSheet ────────────────────────────────────────────────────────

function QuickActionsSheet({ table, visible, onClose, onAction }) {
  if (!table) return null;
  const st = STATUS[table.status] || STATUS.empty;

  const actions = [
    { key: 'empty',    icon: 'checkmark-circle-outline', label: 'Mark Empty',    color: '#16a34a' },
    { key: 'cleaning', icon: 'construct-outline',        label: 'Mark Cleaning', color: '#94a3b8' },
    { key: 'assign',   icon: 'person-add-outline',       label: 'Assign Waiter', color: '#2563eb' },
    { key: 'bill',     icon: 'receipt-outline',          label: 'Generate Bill', color: '#dc2626' },
  ];

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={onClose} />
      <View style={styles.sheet}>
        <View style={styles.sheetHandle} />
        <View style={styles.sheetHeader}>
          <Text style={styles.sheetTitle}>Table {table.number} — Quick Actions</Text>
          <View style={[styles.statusBadge, { backgroundColor: st.bg }]}>
            <Text style={[styles.statusBadgeText, { color: st.color }]}>{st.label}</Text>
          </View>
        </View>
        <View style={styles.quickGrid}>
          {actions.map(a => (
            <TouchableOpacity
              key={a.key}
              style={styles.quickItem}
              onPress={() => { onAction(table, a.key); onClose(); }}
            >
              <View style={[styles.quickIcon, { backgroundColor: a.color + '18' }]}>
                <Ionicons name={a.icon} size={22} color={a.color} />
              </View>
              <Text style={styles.quickLabel}>{a.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>
    </Modal>
  );
}

// ─── TableDetailModal ─────────────────────────────────────────────────────────

function TableDetailModal({
  table, visible, onClose, onUpdateStatus, onUpdateCovers,
  onAssignWaiter, onMerge, tables, mergeMode, setMergeMode,
}) {
  const router = useRouter();
  const { symbol } = useCurrency();
  const [elapsed, setElapsed] = useState(0);
  const [staffList, setStaffList] = useState([]);
  useEffect(() => {
    if (!visible) return undefined;
    let cancelled = false;
    api.get('/staff').then((res) => {
      const raw = res?.data?.items ?? res?.data ?? res?.items ?? res;
      const list = Array.isArray(raw) ? raw : [];
      if (!cancelled) {
        setStaffList(list.map((w) => ({
          id: String(w.user_id ?? w.id ?? ''),
          name: w.name ?? w.full_name ?? 'Unnamed',
        })).filter((w) => w.id));
      }
    }).catch(() => { if (!cancelled) setStaffList([]); });
    return () => { cancelled = true; };
  }, [visible]);

  useEffect(() => {
    if (!table || !table.sinceMs) return;
    setElapsed(elapsedMins(table.sinceMs));
    const interval = setInterval(() => setElapsed(elapsedMins(table.sinceMs)), 30000);
    return () => clearInterval(interval);
  }, [table]);

  if (!table) return null;
  const st = STATUS[table.status] || STATUS.empty;
  const isActive = table.status === 'occupied' || table.status === 'bill_pending';

  const orderTotal = table.orders.reduce((s, o) => s + o.price * o.qty, 0);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={onClose} />
      <View style={[styles.sheet, { maxHeight: '90%' }]}>
        <View style={styles.sheetHandle} />

        {/* Header */}
        <View style={styles.sheetHeader}>
          <View>
            <Text style={styles.sheetTitle}>Table {table.number}</Text>
            {isActive && table.sinceMs && (
              <Text style={styles.sheetSubtitle}>
                <Ionicons name="time-outline" size={11} color="#94a3b8" /> Occupied {elapsed} min
              </Text>
            )}
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View style={[styles.statusBadge, { backgroundColor: st.bg }]}>
              <Ionicons name={st.icon} size={11} color={st.color} />
              <Text style={[styles.statusBadgeText, { color: st.color }]}>{st.label}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Ionicons name="close" size={18} color="#475569" />
            </TouchableOpacity>
          </View>
        </View>

        <ScrollView showsVerticalScrollIndicator={false}>
          {/* Waiter row — real staff list, assignment saved on the server. */}
          <View style={styles.detailGrid}>
            <View style={styles.detailRow}>
              <View style={styles.detailLeft}>
                <Ionicons name="person-outline" size={14} color="#94a3b8" />
                <Text style={styles.detailLabel}>Waiter</Text>
              </View>
              <Text style={styles.detailValue}>
                {staffList.find((w) => w.id === table.waiterId)?.name || 'Unassigned'}
              </Text>
            </View>

            {/* Covers stepper */}
            <View style={styles.detailRow}>
              <View style={styles.detailLeft}>
                <Ionicons name="people-outline" size={14} color="#94a3b8" />
                <Text style={styles.detailLabel}>Covers</Text>
              </View>
              <View style={styles.stepper}>
                <TouchableOpacity
                  style={styles.stepBtn}
                  onPress={() => onUpdateCovers(table.id, Math.max(0, table.covers - 1))}
                >
                  <Ionicons name="remove" size={14} color="#0f172a" />
                </TouchableOpacity>
                <Text style={styles.stepValue}>{table.covers}</Text>
                <TouchableOpacity
                  style={styles.stepBtn}
                  onPress={() => onUpdateCovers(table.id, Math.min(table.capacity, table.covers + 1))}
                >
                  <Ionicons name="add" size={14} color="#0f172a" />
                </TouchableOpacity>
              </View>
            </View>

            <View style={styles.detailRow}>
              <View style={styles.detailLeft}>
                <Ionicons name="people-circle-outline" size={14} color="#94a3b8" />
                <Text style={styles.detailLabel}>Capacity</Text>
              </View>
              <Text style={styles.detailValue}>{table.capacity} seats</Text>
            </View>

            {table.amount > 0 && (
              <View style={styles.detailRow}>
                <View style={styles.detailLeft}>
                  <Ionicons name="cash-outline" size={14} color="#94a3b8" />
                  <Text style={styles.detailLabel}>Amount</Text>
                </View>
                <Text style={[styles.detailValue, { color: '#2563eb', fontWeight: '700' }]}>
                  {symbol}{table.amount.toLocaleString()}
                </Text>
              </View>
            )}

            {table.reservedAt && (
              <View style={styles.detailRow}>
                <View style={styles.detailLeft}>
                  <Ionicons name="time-outline" size={14} color="#94a3b8" />
                  <Text style={styles.detailLabel}>
                    {table.status === 'reserved' ? 'Reserved at' : 'Seated since'}
                  </Text>
                </View>
                <Text style={styles.detailValue}>{table.reservedAt}</Text>
              </View>
            )}

            {table.guestName && (
              <View style={styles.detailRow}>
                <View style={styles.detailLeft}>
                  <Ionicons name="person-circle-outline" size={14} color="#94a3b8" />
                  <Text style={styles.detailLabel}>Guest</Text>
                </View>
                <Text style={styles.detailValue}>{table.guestName}</Text>
              </View>
            )}
          </View>

          {staffList.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 16 }}>
              <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 20 }}>
                {staffList.map((w) => {
                  const active = table.waiterId === w.id;
                  return (
                    <TouchableOpacity
                      key={w.id}
                      style={[styles.statusChip, active
                        ? { backgroundColor: '#2563eb', borderColor: '#2563eb' }
                        : { backgroundColor: '#eff6ff', borderColor: '#2563eb55' }]}
                      onPress={() => onAssignWaiter(table.id, active ? null : w.id)}
                    >
                      <Text style={[styles.statusChipText, { color: active ? '#fff' : '#2563eb' }]}>{w.name}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </ScrollView>
          )}

          {/* Status changer */}
          <Text style={styles.sectionLabel}>Change Status</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 16 }}>
            <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 20 }}>
              {ALL_STATUSES.map(s => {
                const cfg = STATUS[s];
                const active = table.status === s;
                return (
                  <TouchableOpacity
                    key={s}
                    style={[
                      styles.statusChip,
                      active
                        ? { backgroundColor: cfg.color, borderColor: cfg.color }
                        : { backgroundColor: cfg.bg, borderColor: cfg.color + '55' },
                    ]}
                    onPress={() => !active && onUpdateStatus(table.id, s)}
                  >
                    <Ionicons name={cfg.icon} size={12} color={active ? '#fff' : cfg.color} />
                    <Text style={[styles.statusChipText, { color: active ? '#fff' : cfg.color }]}>
                      {cfg.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </ScrollView>

          {/* Orders */}
          {table.orders.length > 0 && (
            <>
              <Text style={styles.sectionLabel}>Current Orders</Text>
              <View style={styles.ordersList}>
                {table.orders.map((o, i) => (
                  <View key={i} style={styles.orderItem}>
                    <Text style={styles.orderName} numberOfLines={1}>{o.name}</Text>
                    <Text style={styles.orderPrice}>{symbol}{(o.price * o.qty).toLocaleString()}</Text>
                  </View>
                ))}
                <View style={[styles.orderItem, styles.orderTotal]}>
                  <Text style={styles.orderTotalLabel}>Total</Text>
                  <Text style={styles.orderTotalValue}>{symbol}{orderTotal.toLocaleString()}</Text>
                </View>
              </View>
            </>
          )}

          {/* Action buttons */}
          {/* Take Order — shown for empty/reserved tables (start a fresh order) */}
          {(table.status === 'empty' || table.status === 'reserved') && (
            <TouchableOpacity
              style={[styles.btnSolid, { marginBottom: 8, backgroundColor: '#2563eb' }]}
              onPress={() => {
                onUpdateStatus(table.id, 'occupied');
                onClose();
                router.push({
                  pathname: '/pos',
                  params: {
                    table_id: table.id,
                    table_name: `T${table.number}`,
                    order_type: 'dine_in',
                  },
                });
              }}
            >
              <Ionicons name="add-circle-outline" size={15} color="#fff" />
              <Text style={styles.btnSolidText}>Take Order</Text>
            </TouchableOpacity>
          )}

          {/* Add More Items — shown for occupied tables */}
          {table.status === 'occupied' && (
            <TouchableOpacity
              style={[styles.btnOutline, { marginBottom: 8, borderColor: '#2563eb' }]}
              onPress={() => {
                onClose();
                router.push({
                  pathname: '/pos',
                  params: {
                    table_id: table.id,
                    table_name: `T${table.number}`,
                    order_type: 'dine_in',
                  },
                });
              }}
            >
              <Ionicons name="add-outline" size={15} color="#2563eb" />
              <Text style={[styles.btnOutlineText, { color: '#2563eb' }]}>Add More Items</Text>
            </TouchableOpacity>
          )}

          <View style={styles.actionRow}>
            <TouchableOpacity
              style={styles.btnOutline}
              onPress={() => { onClose(); router.push('/orders'); }}
            >
              <Ionicons name="list-outline" size={15} color="#0f172a" />
              <Text style={styles.btnOutlineText}>View Full Order</Text>
            </TouchableOpacity>

            {isActive && (
              <TouchableOpacity
                style={styles.btnSolid}
                onPress={() => {
                  onUpdateStatus(table.id, 'bill_pending');
                  onClose();
                  router.push('/billing');
                }}
              >
                <Ionicons name="receipt" size={15} color="#fff" />
                <Text style={styles.btnSolidText}>Generate Bill</Text>
              </TouchableOpacity>
            )}
          </View>

          <View style={styles.actionRow}>
            <TouchableOpacity
              style={[styles.btnOutline, { flex: 1, borderColor: '#2563eb' }]}
              onPress={() => {
                if (!isActive) {
                  Alert.alert('Nothing to merge', 'Only a table with a live order can be merged into another table.');
                  return;
                }
                onMerge?.(table);
                onClose();
              }}
            >
              <Ionicons name="git-merge-outline" size={15} color="#2563eb" />
              <Text style={[styles.btnOutlineText, { color: '#2563eb' }]}>Merge Table</Text>
            </TouchableOpacity>

            {(table.status === 'bill_pending' || table.status === 'cleaning') && (
              <TouchableOpacity
                style={[styles.btnOutline, { flex: 1, borderColor: '#94a3b8' }]}
                onPress={() => { onUpdateStatus(table.id, 'cleaning'); onClose(); }}
              >
                <Ionicons name="construct-outline" size={15} color="#94a3b8" />
                <Text style={[styles.btnOutlineText, { color: '#94a3b8' }]}>Mark Cleaning</Text>
              </TouchableOpacity>
            )}
          </View>

          {table.status === 'cleaning' && (
            <TouchableOpacity
              style={[styles.btnOutline, { borderColor: '#16a34a', marginHorizontal: 0, marginBottom: 10 }]}
              onPress={() => { onUpdateStatus(table.id, 'empty'); onClose(); }}
            >
              <Ionicons name="checkmark-circle-outline" size={15} color="#16a34a" />
              <Text style={[styles.btnOutlineText, { color: '#16a34a' }]}>Mark Cleaned</Text>
            </TouchableOpacity>
          )}

          <View style={{ height: 16 }} />
        </ScrollView>
      </View>
    </Modal>
  );
}

// ─── Main Screen ──────────────────────────────────────────────────────────────

// ─── Collect Payment sheet (desktop parity) ──────────────────────────────────
function CollectPaymentSheet({ visible, tables, onClose, onCollect }) {
  const { symbol } = useCurrency();
  const active = (tables || []).filter((t) => t.status === 'occupied' || t.status === 'bill_pending');
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' }} onPress={onClose} />
      <View style={{ backgroundColor: '#fff', borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingHorizontal: 20, paddingTop: 10, paddingBottom: 32 }}>
        <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: '#e2e8f0', alignSelf: 'center', marginBottom: 12 }} />
        <Text style={{ fontSize: 20, fontWeight: '800', color: '#0f172a' }}>Collect Payment</Text>
        <Text style={{ color: '#64748b', fontSize: 13, marginTop: 2, marginBottom: 14 }}>Pick a table with an open bill to settle.</Text>
        {active.length === 0 ? (
          <View style={{ alignItems: 'center', paddingVertical: 36 }}>
            <Ionicons name="receipt-outline" size={40} color="#cbd5e1" />
            <Text style={{ color: '#94a3b8', marginTop: 10, fontSize: 14 }}>No tables with open bills right now.</Text>
          </View>
        ) : (
          <ScrollView style={{ maxHeight: 400 }} showsVerticalScrollIndicator={false}>
            {active.map((t) => (
              <View key={t.id} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#eef2f7' }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: '#0f172a' }}>{t.name}</Text>
                  <Text style={{ fontSize: 12, color: '#64748b', marginTop: 1 }}>👥 {t.covers || 0} · {(STATUS[t.status] || STATUS.empty).label}</Text>
                </View>
                <Text style={{ fontSize: 15, fontWeight: '800', color: '#0f172a', marginRight: 12 }}>{formatAmount(t.amount, symbol)}</Text>
                <TouchableOpacity style={{ backgroundColor: '#2563eb', borderRadius: 10, paddingHorizontal: 16, paddingVertical: 9 }} onPress={() => onCollect(t)} activeOpacity={0.85}>
                  <Text style={{ color: '#fff', fontWeight: '700', fontSize: 13 }}>Collect</Text>
                </TouchableOpacity>
              </View>
            ))}
          </ScrollView>
        )}
      </View>
    </Modal>
  );
}

export default function TablesScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { outletId } = useOutlet();
  const { tables: offlineTables, isLoading: tablesLoading, refresh: refreshTables, updateStatus } = useOfflineTables(outletId);
  // Batch 7: table amount was hardcoded 0 everywhere (cards + collect sheet
  // showed ₹0 for occupied tables). Real balance due per table from orders.
  const { data: openOrders = [] } = useOpenOrders(outletId);
  const amountByTable = useMemo(() => {
    const m = {};
    for (const o of openOrders) {
      if (o.tableId) m[o.tableId] = Math.round(((m[o.tableId] || 0) + Math.max(o.balanceDue, 0)) * 100) / 100;
    }
    return m;
  }, [openOrders]);

  const [tables, setTables] = useState([]);
  const [filter, setFilter] = useState('all');
  const [viewMode, setViewMode] = useState('grid'); // 'grid' | 'floor'
  const [selectedTable, setSelectedTable] = useState(null);
  const [detailVisible, setDetailVisible] = useState(false);
  const [quickTable, setQuickTable] = useState(null);
  // Collect Payment sheet — opened by the dashboard "Collect Pay" action (?collect=1).
  const [collectVisible, setCollectVisible] = useState(false);
  const params = useLocalSearchParams();
  useEffect(() => {
    if (params?.collect === '1') setCollectVisible(true);
  }, [params?.collect]);
  const [quickVisible, setQuickVisible] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  // Table merge is wired to POST /orders/tables/:id/merge (Batch 2):
  // detail modal arms mergeMode with the source table, next tap picks target.
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeSourceId, setMergeSourceId] = useState(null);
  const [showQRScanner, setShowQRScanner] = useState(false);

  // Populate tables from the offline SQLite cache (real data only — no mock fallback).
  // When the cache is empty this clears the list so the empty state can show.
  useEffect(() => {
    setTables(
      (offlineTables || []).map((t, i) => {
        // Clean sequential number — a real table_number if present, else a
        // 1-based index. The cache stores UUID-based names for nameless tables,
        // so we NEVER show those; we show "Table 1", "Table 2", …
        const number = t.table_number ?? t.data?.table_number ?? (i + 1);
        const cap = Number(t.capacity);
        return {
          ...t, // raw cache FIRST — the normalized fields below must win
          id: t.id,
          name: `Table ${number}`,
          section: t.section || 'Main',
          capacity: Number.isFinite(cap) && cap > 0 ? cap : 4,
          status: t.status || 'available',
          waiter: null,
          waiterId: t.waiter_id || null,
          covers: Number(t.covers) || 0,
          order_id: t.current_order_id || null,
          time_seated: null,
          orders: [],
          mergedWith: [],
          number,
          amount: amountByTable[t.id] || 0,
        };
      }).map(row => ({
        ...row,
        // Guarantee arrays even if the cache spread above supplied a null.
        orders: Array.isArray(row.orders) ? row.orders : [],
        mergedWith: Array.isArray(row.mergedWith) ? row.mergedWith : [],
      }))
    );
  }, [offlineTables, amountByTable]);

  // Loading state: use tablesLoading from hook, with a minimum display time
  useEffect(() => {
    if (!tablesLoading) {
      const t = setTimeout(() => setLoading(false), 400);
      return () => clearTimeout(t);
    }
  }, [tablesLoading]);

  // ── Derived counts ──────────────────────────────────────────────────────────

  const counts = useMemo(() => {
    const c = { all: tables.length };
    ALL_STATUSES.forEach(s => { c[s] = tables.filter(t => t.status === s).length; });
    return c;
  }, [tables]);

  const occupiedCount = (counts.occupied || 0) + (counts.bill_pending || 0);

  const filteredTables = useMemo(() => {
    if (filter === 'all') return tables;
    return tables.filter(t => t.status === filter);
  }, [tables, filter]);

  // Pairs for grid layout
  const gridRows = useMemo(() => {
    const pairs = [];
    for (let i = 0; i < filteredTables.length; i += 2) {
      pairs.push([filteredTables[i], filteredTables[i + 1] || null]);
    }
    return pairs;
  }, [filteredTables]);

  // ── Handlers ────────────────────────────────────────────────────────────────

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    refreshTables().finally(() => {
      setTimeout(() => setRefreshing(false), 400);
    });
  }, [refreshTables]);

  const handleUpdateStatus = useCallback((id, newStatus) => {
    setTables(prev => prev.map(t =>
      t.id === id
        ? {
            ...t,
            status: newStatus,
            sinceMs: newStatus === 'occupied' ? Date.now() : t.sinceMs,
            // Start the cleaning timer when a table enters cleaning; clear on empty.
            cleaningSince: newStatus === 'cleaning' ? Date.now() : (newStatus === 'empty' ? null : t.cleaningSince),
            amount:  newStatus === 'empty' ? 0 : t.amount,
            covers:  newStatus === 'empty' ? 0 : t.covers,
            waiterId: newStatus === 'empty' ? null : t.waiterId,
            mergedWith: newStatus === 'empty' ? [] : t.mergedWith,
          }
        : t
    ));
    // Persist status change to SQLite (optimistic mirror) AND push to the
    // backend table-status endpoint. The hook rolls the local cache/state back
    // if the server rejects, which re-seeds this screen via offlineTables.
    Promise.resolve(updateStatus(id, newStatus))
      .then((res) => {
        if (res && res.ok === false && !res.offline) {
          Alert.alert(
            'Status not saved',
            'Could not update the table status on the server. The change was reverted.'
          );
        }
      })
      .catch(() => {});
  }, [updateStatus]);

  const handleUpdateCovers = useCallback((id, covers) => {
    let previous = 0;
    setTables(prev => prev.map(t => {
      if (t.id === id) { previous = t.covers; return { ...t, covers }; }
      return t;
    }));
    api.patch(`/orders/tables/${id}/covers`, { covers }).catch(() => {
      setTables(prev => prev.map(t => t.id === id ? { ...t, covers: previous } : t));
      Alert.alert('Covers not saved', 'Could not update covers on the server. The change was reverted.');
    });
  }, []);

  // Tick every 30s so cleaning timers + "ready to seat" reminders on cards stay live.
  const [, setTick] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(iv);
  }, []);

  const handleAssignWaiter = useCallback((id, waiterId) => {
    let previous = null;
    setTables(prev => prev.map(t => {
      if (t.id === id) { previous = t.waiterId; return { ...t, waiterId }; }
      return t;
    }));
    api.patch(`/orders/tables/${id}/waiter`, { waiter_id: waiterId }).catch(() => {
      setTables(prev => prev.map(t => t.id === id ? { ...t, waiterId: previous } : t));
      Alert.alert('Waiter not saved', 'Could not assign the waiter on the server. The change was reverted.');
    });
  }, []);

  const handleCardPress = useCallback((table) => {
    if (mergeMode) {
      // First tap sets source, second tap on a different table merges
      if (!mergeSourceId) {
        setMergeSourceId(table.id);
        return;
      }
      if (table.id === mergeSourceId) {
        setMergeMode(false);
        setMergeSourceId(null);
        return;
      }
      // Execute merge on the server (orders merge, covers add up, source
      // table freed). Local state refreshes from the server afterwards —
      // never pretend a merge happened locally.
      const sourceId = mergeSourceId;
      setMergeMode(false);
      setMergeSourceId(null);
      Alert.alert(
        'Merge tables?',
        `Merge this table into Table ${table.number}? Their orders and covers combine on Table ${table.number}.`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Merge',
            onPress: async () => {
              try {
                await api.post(`/orders/tables/${sourceId}/merge`, { target_table_id: table.id });
                await refreshTables();
                Alert.alert('Tables merged', `Orders combined on Table ${table.number}.`);
              } catch (err) {
                Alert.alert('Merge failed', err?.response?.data?.message || 'Could not merge tables on the server.');
                refreshTables();
              }
            },
          },
        ],
      );
      return;
    }
    setSelectedTable(table);
    setDetailVisible(true);
  }, [mergeMode, mergeSourceId, refreshTables]);

  const handleLongPress = useCallback((table) => {
    setQuickTable(table);
    setQuickVisible(true);
  }, []);

  const handleQuickAction = useCallback((table, action) => {
    if (action === 'empty')    handleUpdateStatus(table.id, 'empty');
    if (action === 'cleaning') handleUpdateStatus(table.id, 'cleaning');
    if (action === 'bill') {
      handleUpdateStatus(table.id, 'bill_pending');
      router.push('/billing');
    }
    if (action === 'assign') {
      setSelectedTable(table);
      setDetailVisible(true);
    }
  }, [handleUpdateStatus, router]);

  const handleQRScan = useCallback((tableId, scannedOutletId) => {
    // Find the table by ID and open its detail modal
    const found = tables.find(t => t.id === tableId);
    if (found) {
      setSelectedTable(found);
      setDetailVisible(true);
    } else {
      // Table not found locally — could be from a different outlet
      Alert.alert('Table Not Found', 'This table QR belongs to a different outlet or is not yet synced.');
    }
  }, [tables]);

  // ── Merge mode cancel bar ───────────────────────────────────────────────────

  const MergeBar = () => (
    <View style={styles.mergeBar}>
      <Ionicons name="git-merge-outline" size={16} color="#2563eb" />
      <Text style={styles.mergeBarText}>
        {mergeSourceId
          ? `T-${tables.find(t => t.id === mergeSourceId)?.number} selected — tap another table to merge`
          : 'Tap a table to start merge'}
      </Text>
      <TouchableOpacity onPress={() => { setMergeMode(false); setMergeSourceId(null); }}>
        <Text style={styles.mergeBarCancel}>Cancel</Text>
      </TouchableOpacity>
    </View>
  );

  // ── Summary bar ─────────────────────────────────────────────────────────────

  const SummaryBar = () => (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.summaryContainer}
      style={styles.summaryRow}
    >
      {ALL_STATUSES.map(s => {
        const cfg = STATUS[s];
        const n = counts[s] || 0;
        if (n === 0) return null;
        return (
          <View key={s} style={[styles.summaryPill, { backgroundColor: cfg.bg }]}>
            <View style={[styles.summaryDot, { backgroundColor: cfg.color }]} />
            <Text style={[styles.summaryPillText, { color: cfg.color }]}>
              {n} {cfg.label}
            </Text>
          </View>
        );
      })}
    </ScrollView>
  );

  // ── Floor plan view ─────────────────────────────────────────────────────────

  const FloorPlanView = () => (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      showsVerticalScrollIndicator={false}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#2563eb" />}
    >
      <ScrollView horizontal
        style={{ flexGrow: 0, flexShrink: 0 }} showsHorizontalScrollIndicator={false}>
        <View style={styles.floorCanvas}>
          {/* Legend */}
          <View style={styles.floorLegend}>
            {ALL_STATUSES.map(s => {
              const cfg = STATUS[s];
              return (
                <View key={s} style={styles.legendItem}>
                  <View style={[styles.legendDot, { backgroundColor: cfg.color }]} />
                  <Text style={styles.legendText}>{cfg.label}</Text>
                </View>
              );
            })}
          </View>

          {/* Table cards */}
          {tables.map(table => {
            const pos = FLOOR_POSITIONS[table.id];
            if (!pos) return null;
            return (
              <FloorTableCard
                key={table.id}
                table={table}
                position={pos}
                onPress={handleCardPress}
                onLongPress={handleLongPress}
                mergeMode={mergeMode}
                mergeSourceId={mergeSourceId}
              />
            );
          })}
        </View>
      </ScrollView>
    </ScrollView>
  );

  // ── Grid view ───────────────────────────────────────────────────────────────

  const GridView = () => (
    <ScrollView
      contentContainerStyle={[styles.grid, { paddingBottom: insets.bottom + 24 }]}
      showsVerticalScrollIndicator={false}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#2563eb" />}
    >
      {filteredTables.length === 0 ? (
        <EmptyState icon="🪑" title="No tables found" subtitle="Try a different filter" />
      ) : (
        gridRows.map((pair, idx) => (
          <View key={idx} style={styles.gridRow}>
            {pair[0] && (
              <View style={styles.cardWrap}>
                <GridTableCard
                  table={pair[0]}
                  onPress={handleCardPress}
                  onLongPress={handleLongPress}
                  mergeMode={mergeMode}
                  mergeSourceId={mergeSourceId}
                />
              </View>
            )}
            {pair[1] ? (
              <View style={styles.cardWrap}>
                <GridTableCard
                  table={pair[1]}
                  onPress={handleCardPress}
                  onLongPress={handleLongPress}
                  mergeMode={mergeMode}
                  mergeSourceId={mergeSourceId}
                />
              </View>
            ) : (
              <View style={styles.cardWrap} />
            )}
          </View>
        ))
      )}
    </ScrollView>
  );

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <StatusBar barStyle="dark-content" backgroundColor="#f8fafc" />

      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Tables</Text>
        <View style={styles.headerRight}>
          {/* View toggle */}
          <View style={styles.viewToggle}>
            <TouchableOpacity
              style={[styles.toggleBtn, viewMode === 'grid' && styles.toggleBtnActive]}
              onPress={() => setViewMode('grid')}
            >
              <Ionicons name="grid-outline" size={16} color={viewMode === 'grid' ? '#fff' : '#475569'} />
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.toggleBtn, viewMode === 'floor' && styles.toggleBtnActive]}
              onPress={() => setViewMode('floor')}
            >
              <Ionicons name="map-outline" size={16} color={viewMode === 'floor' ? '#fff' : '#475569'} />
            </TouchableOpacity>
          </View>

          <TouchableOpacity style={styles.iconBtn} onPress={onRefresh}>
            <Ionicons name="refresh-outline" size={20} color="#0f172a" />
          </TouchableOpacity>

          <View style={styles.occupiedBadge}>
            <Text style={styles.occupiedBadgeText}>{occupiedCount}/{tables.length}</Text>
          </View>
        </View>
      </View>

      {loading ? (
        <TablesSkeleton />
      ) : tables.length === 0 ? (
        <ScrollView
          contentContainerStyle={{ flexGrow: 1 }}
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#2563eb" />}
        >
          <EmptyState
            icon="🪑"
            title="No tables configured"
            subtitle="Pull to refresh to sync tables for this outlet."
          />
        </ScrollView>
      ) : (
        <>
          {/* Summary bar */}
          <SummaryBar />

          {/* Merge mode banner */}
          {mergeMode && <MergeBar />}

          {/* Filter pills — only in grid mode */}
          {viewMode === 'grid' && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.pillsContainer}
              style={styles.pillsRow}
            >
              {FILTER_PILLS.map((pill) => {
                const active = filter === pill.key;
                const count = pill.key === 'all' ? counts.all : (counts[pill.key] ?? 0);
                return (
                  <TouchableOpacity
                    key={pill.key}
                    style={[styles.pill, active ? styles.pillActive : styles.pillInactive]}
                    onPress={() => setFilter(pill.key)}
                  >
                    <Text style={[styles.pillText, active ? styles.pillTextActive : styles.pillTextInactive]}>
                      {pill.label}
                    </Text>
                    <View style={[styles.pillCount, active ? styles.pillCountActive : styles.pillCountInactive]}>
                      <Text style={[styles.pillCountText, active && { color: '#fff' }]}>{count}</Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          )}

          {viewMode === 'grid' ? <GridView /> : <FloorPlanView />}
        </>
      )}

      {/* Table Detail Modal */}
      <TableDetailModal
        table={selectedTable ? (tables.find((t) => t.id === selectedTable.id) || selectedTable) : null}
        visible={detailVisible}
        onClose={() => { setDetailVisible(false); setSelectedTable(null); }}
        onUpdateStatus={handleUpdateStatus}
        onUpdateCovers={handleUpdateCovers}
        onAssignWaiter={handleAssignWaiter}
        onMerge={(table) => { setMergeSourceId(table.id); setMergeMode(true); }}
        tables={tables}
        mergeMode={mergeMode}
        setMergeMode={(v) => { setMergeMode(v); if (v) setMergeSourceId(null); }}
      />

      {/* Collect Payment sheet */}
      <CollectPaymentSheet
        visible={collectVisible}
        tables={tables}
        onClose={() => setCollectVisible(false)}
        onCollect={() => { setCollectVisible(false); router.push('/billing'); }}
      />

      {/* Quick Actions Sheet */}
      <QuickActionsSheet
        table={quickTable}
        visible={quickVisible}
        onClose={() => setQuickVisible(false)}
        onAction={handleQuickAction}
      />

      {/* QR Scan FAB */}
      <TouchableOpacity
        style={styles.qrFab}
        onPress={() => setShowQRScanner(true)}
      >
        <Ionicons name="qr-code-outline" size={22} color="#fff" />
      </TouchableOpacity>

      <QRScanner
        visible={showQRScanner}
        onClose={() => setShowQRScanner(false)}
        onScan={handleQRScan}
      />
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },

  // ── Header ──────────────────────────────────────────────────────────────────
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  headerTitle: {
    fontSize: 26,
    fontWeight: '800',
    color: '#0f172a',
    letterSpacing: -0.5,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#f8fafc',
    alignItems: 'center',
    justifyContent: 'center',
  },
  occupiedBadge: {
    backgroundColor: '#eff6ff',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  occupiedBadgeText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#2563eb',
  },

  // ── View toggle ─────────────────────────────────────────────────────────────
  viewToggle: {
    flexDirection: 'row',
    backgroundColor: '#f1f5f9',
    borderRadius: 10,
    padding: 2,
  },
  toggleBtn: {
    width: 32,
    height: 28,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toggleBtnActive: {
    backgroundColor: '#2563eb',
  },

  // ── Summary bar ─────────────────────────────────────────────────────────────
  summaryRow: {
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
    flexGrow: 0,
    flexShrink: 0,
  },
  summaryContainer: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  summaryPill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
    gap: 5,
  },
  summaryDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  summaryPillText: {
    fontSize: 11,
    fontWeight: '600',
  },

  // ── Merge banner ─────────────────────────────────────────────────────────────
  mergeBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#eff6ff',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#dbeafe',
  },
  mergeBarText: {
    flex: 1,
    fontSize: 12,
    color: '#2563eb',
    fontWeight: '500',
  },
  mergeBarCancel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#dc2626',
  },

  // ── Filter pills ─────────────────────────────────────────────────────────────
  pillsRow: {
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
    flexGrow: 0,
    flexShrink: 0,
  },
  pillsContainer: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 5,
  },
  pillActive: {
    backgroundColor: '#2563eb',
  },
  pillInactive: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  pillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  pillTextActive: {
    color: '#FFFFFF',
  },
  pillTextInactive: {
    color: '#475569',
  },
  pillCount: {
    borderRadius: 999,
    minWidth: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  pillCountActive: {
    backgroundColor: '#1e293b',
  },
  pillCountInactive: {
    backgroundColor: '#f1f5f9',
  },
  pillCountText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#94a3b8',
  },

  // ── Grid ─────────────────────────────────────────────────────────────────────
  grid: {
    paddingHorizontal: 14,
    paddingTop: 14,
  },
  gridRow: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 12,
  },
  cardWrap: {
    flex: 1,
  },

  // ── Grid card ────────────────────────────────────────────────────────────────
  card: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    borderLeftWidth: 4,
    padding: 14,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
    minHeight: 120,
    flexDirection: 'column',
  },
  cardMergeTarget: {
    borderColor: '#2563eb',
    borderWidth: 2,
    borderLeftWidth: 4,
  },
  cardMergeSource: {
    borderColor: '#d97706',
    borderWidth: 2,
    borderStyle: 'dashed',
    borderLeftWidth: 4,
  },
  cardTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    marginBottom: 2,
  },
  tableNum: {
    fontSize: 18,
    fontWeight: '800',
    color: '#0f172a',
    letterSpacing: -0.5,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 3,
    gap: 3,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: '700',
  },
  capacityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginBottom: 6,
  },
  capacityText: {
    fontSize: 11,
    color: '#94a3b8',
  },
  cardContent: {
    gap: 3,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  cardMeta: {
    fontSize: 11,
    color: '#94a3b8',
  },
  dot: {
    fontSize: 10,
    color: '#cbd5e1',
    marginHorizontal: 1,
  },
  amountText: {
    fontSize: 16,
    fontWeight: '800',
    color: '#0f172a',
    letterSpacing: -0.4,
    marginTop: 2,
  },
  guestName: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0f172a',
  },
  centerStatus: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
  },
  centerStatusText: {
    fontSize: 12,
    fontWeight: '700',
  },
  waiterCorner: {
    position: 'absolute',
    bottom: 8,
    right: 8,
  },
  mergedTag: {
    position: 'absolute',
    bottom: 8,
    left: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    backgroundColor: '#eff6ff',
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 2,
  },
  mergedTagText: {
    fontSize: 9,
    fontWeight: '700',
    color: '#2563eb',
  },

  // ── Waiter badge ─────────────────────────────────────────────────────────────
  waiterBadge: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  waiterBadgeText: {
    color: '#FFFFFF',
    fontWeight: '800',
  },

  // ── Floor plan ───────────────────────────────────────────────────────────────
  floorCanvas: {
    width: 400,
    height: 360,
    backgroundColor: '#f1f5f9',
    margin: 20,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    position: 'relative',
  },
  floorLegend: {
    position: 'absolute',
    bottom: -44,
    left: 0,
    right: 0,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  legendText: {
    fontSize: 10,
    color: '#475569',
    fontWeight: '500',
  },
  floorCard: {
    position: 'absolute',
    width: 70,
    height: 70,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08,
    shadowRadius: 4,
    elevation: 2,
  },
  floorNum: {
    fontSize: 20,
    fontWeight: '900',
  },
  floorCovers: {
    fontSize: 10,
    fontWeight: '600',
    marginTop: 1,
  },
  floorWaiter: {
    position: 'absolute',
    bottom: 4,
    right: 4,
  },

  // ── Modal / Sheet ────────────────────────────────────────────────────────────
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingBottom: 32,
    paddingTop: 10,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    backgroundColor: '#cbd5e1',
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 14,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    marginBottom: 20,
  },
  sheetTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#0f172a',
    letterSpacing: -0.4,
  },
  sheetSubtitle: {
    fontSize: 11,
    color: '#94a3b8',
    marginTop: 2,
  },
  closeBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#f1f5f9',
    alignItems: 'center',
    justifyContent: 'center',
  },

  // ── Detail grid ──────────────────────────────────────────────────────────────
  detailGrid: {
    backgroundColor: '#f8fafc',
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 4,
    marginBottom: 20,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#f1f5f9',
  },
  detailLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  detailLabel: {
    fontSize: 12,
    color: '#94a3b8',
  },
  detailValue: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0f172a',
  },

  // ── Waiter picker ────────────────────────────────────────────────────────────
  waiterPickerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  waiterDropdown: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    marginBottom: 8,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
  },
  waiterOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: '#f1f5f9',
  },
  waiterOptionActive: {
    backgroundColor: '#eff6ff',
  },
  waiterOptionText: {
    fontSize: 13,
    fontWeight: '500',
    color: '#0f172a',
  },

  // ── Stepper ──────────────────────────────────────────────────────────────────
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 0,
    backgroundColor: '#f1f5f9',
    borderRadius: 10,
    overflow: 'hidden',
  },
  stepBtn: {
    width: 32,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepValue: {
    minWidth: 28,
    textAlign: 'center',
    fontSize: 14,
    fontWeight: '700',
    color: '#0f172a',
  },

  // ── Status chips ─────────────────────────────────────────────────────────────
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#94a3b8',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 10,
  },
  statusChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderWidth: 1,
  },
  statusChipText: {
    fontSize: 12,
    fontWeight: '700',
  },

  // ── Orders list ──────────────────────────────────────────────────────────────
  ordersList: {
    backgroundColor: '#f8fafc',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 4,
    marginBottom: 20,
  },
  orderItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: '#f1f5f9',
  },
  orderName: {
    flex: 1,
    fontSize: 13,
    color: '#475569',
    marginRight: 10,
  },
  orderPrice: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0f172a',
  },
  orderTotal: {
    borderBottomWidth: 0,
    paddingTop: 10,
  },
  orderTotalLabel: {
    fontSize: 13,
    fontWeight: '800',
    color: '#0f172a',
  },
  orderTotalValue: {
    fontSize: 15,
    fontWeight: '800',
    color: '#2563eb',
  },

  // ── Action buttons ───────────────────────────────────────────────────────────
  actionRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 10,
  },
  btnOutline: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: 1.5,
    borderColor: '#e2e8f0',
    borderRadius: 12,
    minHeight: 46,
    paddingVertical: 10,
  },
  btnOutlineText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0f172a',
  },
  btnSolid: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#2563eb',
    borderRadius: 12,
    minHeight: 46,
    paddingVertical: 10,
  },
  btnSolidText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FFFFFF',
  },

  // ── Quick actions sheet ───────────────────────────────────────────────────────
  quickGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    paddingBottom: 8,
  },
  quickItem: {
    width: '47%',
    alignItems: 'center',
    backgroundColor: '#f8fafc',
    borderRadius: 16,
    paddingVertical: 18,
    gap: 8,
  },
  quickIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0f172a',
    textAlign: 'center',
  },

  // ── QR Scan FAB ───────────────────────────────────────────────────────────────
  qrFab: {
    position: 'absolute',
    bottom: 24,
    right: 20,
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: '#2563eb',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
    elevation: 6,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 6,
  },
});
