import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  RefreshControl,
  TouchableOpacity,
  TextInput,
  Modal,
  KeyboardAvoidingView,
  Platform,
  StatusBar,
  Pressable,
  Alert,
} from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSpring,
  interpolate,
  Extrapolation,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { PressCard } from '../../src/components/PressCard';
import { EmptyState } from '../../src/components/EmptyState';
import api from '../../src/lib/api';
import { useCurrency } from '../../src/hooks/useCurrency';
import { useAuth } from '../../src/context/AuthContext';
import { useOutlet } from '../../src/context/OutletContext';
import { normalizeStaff, mergeAttendance, staffRoleValue } from '../../src/lib/staff';

// ─── Constants ────────────────────────────────────────────────────────────────
const C = {
  bg: '#f8fafc',
  surface: '#ffffff',
  border: '#e2e8f0',
  text1: '#0f172a',
  text2: '#475569',
  text3: '#94a3b8',
  gold: '#d97706',
  indigo: '#2563eb',
  success: '#16a34a',
  error: '#dc2626',
};

const ROLE_COLORS = {
  Manager:  { bg: '#eff6ff', text: '#2563eb' },
  Chef:     { bg: '#fffbeb', text: '#b45309' },
  Waiter:   { bg: '#f0f9ff', text: '#0369a1' },
  Cashier:  { bg: '#f0fdf4', text: '#15803d' },
  Delivery: { bg: '#fdf4ff', text: '#a21caf' },
  Owner:    { bg: '#eff6ff', text: '#2563eb' },
};

const SHIFT_FILTERS = ['All', 'On Shift', 'Off Shift', 'Managers'];

const ROLES = ['Manager', 'Chef', 'Waiter', 'Cashier', 'Delivery'];

const EMPTY_FORM = {
  name: '',
  phone: '',
  role: 'Waiter',
  shift_start: '09:00',
  shift_end: '18:00',
  salary: '',
};

// ─── Hooks ────────────────────────────────────────────────────────────────────
// Real APIs only: GET /staff (profiles + nested user), GET /staff/attendance
// (today), POST /staff/clock-in|clock-out (self only — the server clocks the
// signed-in user), POST /staff (create), PATCH /staff/:id/profile (salary /
// designation). Nothing here mutates local state as if it saved.
function useStaff() {
  const { user } = useAuth();
  const { outletId } = useOutlet();
  const [staff, setStaff] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      const params = outletId ? { outlet_id: outletId, limit: 100 } : { limit: 100 };
      const res = await api.get('/staff', { params });
      const raw = res?.data?.items ?? res?.data ?? res?.items ?? res;
      const list = (Array.isArray(raw) ? raw : []).map(normalizeStaff);

      // Today's attendance overlays shift status. Needs MANAGE_ATTENDANCE;
      // without it status stays honestly 'unknown' rather than invented.
      let merged = list;
      try {
        const start = new Date(); start.setHours(0, 0, 0, 0);
        const end = new Date(); end.setHours(23, 59, 59, 999);
        const att = await api.get('/staff/attendance', {
          params: { ...params, from: start.toISOString(), to: end.toISOString() },
        });
        const logs = att?.data?.items ?? att?.data ?? att?.items ?? att;
        merged = mergeAttendance(list, Array.isArray(logs) ? logs : [], true);
      } catch (_) {
        merged = mergeAttendance(list, [], false);
      }
      setStaff(merged);
    } catch (err) {
      setError(err);
      setStaff([]);
    } finally {
      setLoading(false);
    }
  }, [outletId]);

  useEffect(() => { load(); }, [load]);

  // Clock in/out applies to the signed-in user only (server-side rule).
  const clockToggle = useCallback(async (member) => {
    if (!outletId) { Alert.alert('No outlet selected', 'Select an outlet first, then clock in.'); return; }
    setBusyId(member.id);
    try {
      if (member.status === 'on_shift') {
        await api.post('/staff/clock-out', { outlet_id: outletId });
      } else {
        await api.post('/staff/clock-in', { outlet_id: outletId });
      }
      await load();
    } catch (err) {
      Alert.alert('Clock failed', err?.response?.data?.message || err?.message || 'Please try again.');
    } finally {
      setBusyId(null);
    }
  }, [outletId, load]);

  // Shift start/end persist as weekly availability slots (PUT /staff/:id/availability).
  const saveShiftAvailability = useCallback(async (userId, form) => {
    if (!userId || !form.shift_start || !form.shift_end) return;
    await api.put(`/staff/${userId}/availability`, {
      slots: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
        day_of_week: day,
        available: true,
        start_time: form.shift_start,
        end_time: form.shift_end,
      })),
      ...(outletId ? { outlet_id: outletId } : {}),
    });
  }, [outletId]);

  const addStaff = useCallback(async (form) => {
    if (!outletId) throw new Error('No outlet selected');
    const res = await api.post('/staff', {
      full_name: form.name.trim(),
      phone: form.phone.trim(),
      role: staffRoleValue(form.role),
      designation: form.role,
      monthly_salary: parseFloat(form.salary) || undefined,
      outlet_id: outletId,
    });
    const created = res?.data?.data ?? res?.data;
    const newUserId = created?.user_id || created?.user?.id || created?.id;
    try {
      await saveShiftAvailability(newUserId, form);
    } catch (e) {
      Alert.alert('Staff added, shift not saved', e?.response?.data?.message || 'Set shift times again from Edit.');
    }
    await load();
  }, [outletId, load, saveShiftAvailability]);

  // Name/phone/role are account fields with no update endpoint; only
  // designation + salary persist here, and the UI says so.
  const updateStaff = useCallback(async (member, form) => {
    await api.patch(`/staff/${member.id}/profile`, {
      designation: form.role,
      monthly_salary: parseFloat(form.salary) || 0,
      ...(outletId ? { outlet_id: outletId } : {}),
    });
    await saveShiftAvailability(member.id, form);
    await load();
  }, [outletId, load, saveShiftAvailability]);

  // Deactivate = soft-delete profile (backend updateStaff honours is_deleted).
  const deactivateStaff = useCallback(async (member) => {
    await api.patch(`/staff/${member.id}/profile`, {
      is_deleted: true,
      ...(outletId ? { outlet_id: outletId } : {}),
    });
    await load();
  }, [outletId, load]);

  return { staff, loading, error, clockToggle, addStaff, updateStaff, deactivateStaff, reload: load, busyId, currentUserId: user?.id ? String(user.id) : null };
}

// ─── Avatar ───────────────────────────────────────────────────────────────────
function Avatar({ name, role, size = 44 }) {
  const initials = name
    .split(' ')
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
  const rc = ROLE_COLORS[role] || { bg: '#f1f5f9', text: C.text3 };
  return (
    <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 2, backgroundColor: rc.bg }]}>
      <Text style={[styles.avatarText, { color: rc.text, fontSize: size * 0.36 }]}>{initials}</Text>
    </View>
  );
}

// ─── Status badge ─────────────────────────────────────────────────────────────
function StatusBadge({ status }) {
  const map = {
    on_shift:  { label: 'On Shift',  bg: '#f0fdf4', color: C.success },
    off_shift: { label: 'Off Shift', bg: '#f1f5f9', color: C.text3   },
    on_leave:  { label: 'On Leave',  bg: '#fffbeb', color: C.gold    },
    unknown:   { label: '—',         bg: '#f1f5f9', color: C.text3   },
  };
  const s = map[status] || map.unknown;
  return (
    <View style={[styles.statusBadge, { backgroundColor: s.bg }]}>
      <Text style={[styles.statusBadgeText, { color: s.color }]}>{s.label}</Text>
    </View>
  );
}

// ─── Staff Card ───────────────────────────────────────────────────────────────
function StaffCard({ member, onClockToggle, onLongPress, isSelf, busy }) {
  // Server clocks only the signed-in user; other members are read-only here.
  const canToggle = isSelf && member.status !== 'on_leave';
  const rc = ROLE_COLORS[member.role] || { bg: '#f1f5f9', text: C.text3 };

  return (
    <PressCard
      style={styles.staffCard}
      onPress={() => onLongPress(member)}
      onLongPress={() => onLongPress(member)}
      scaleDown={0.98}
    >
      <View style={styles.staffCardInner}>
        <Avatar name={member.name} role={member.role} />
        <View style={styles.staffInfo}>
          <View style={styles.staffNameRow}>
            <Text style={styles.staffName}>{member.name}</Text>
            <StatusBadge status={member.status} />
          </View>
          <View style={styles.staffMetaRow}>
            <View style={[styles.rolePill, { backgroundColor: rc.bg }]}>
              <Text style={[styles.rolePillText, { color: rc.text }]}>{member.role}</Text>
            </View>
            {member.status === 'on_shift' && member.clock_in && (
              <Text style={styles.clockInText}>
                <Ionicons name="log-in-outline" size={11} color={C.text3} /> In {member.clock_in}
              </Text>
            )}
            {member.hours_today > 0 && (
              <Text style={styles.hoursText}>{member.hours_today}h today</Text>
            )}
          </View>
          {/* Performance mini-stats */}
        </View>
        {canToggle && (
          <TouchableOpacity
            style={[
              styles.clockBtn,
              { backgroundColor: member.status === 'on_shift' ? '#fef2f2' : '#f0fdf4' },
            ]}
            onPress={() => onClockToggle(member)}
            disabled={busy}
            activeOpacity={0.75}
          >
            <Ionicons
              name={member.status === 'on_shift' ? 'log-out-outline' : 'log-in-outline'}
              size={16}
              color={member.status === 'on_shift' ? C.error : C.success}
            />
            <Text
              style={[
                styles.clockBtnText,
                { color: member.status === 'on_shift' ? C.error : C.success },
              ]}
            >
              {busy ? '…' : member.status === 'on_shift' ? 'Out' : 'In'}
            </Text>
          </TouchableOpacity>
        )}
      </View>
    </PressCard>
  );
}

// ─── Add/Edit Modal ───────────────────────────────────────────────────────────
function StaffModal({ visible, editingMember, onClose, onSave, onDeactivate }) {
  const { symbol } = useCurrency();
  const [form, setForm] = useState(EMPTY_FORM);

  React.useEffect(() => {
    if (editingMember) {
      setForm({
        name: editingMember.name,
        phone: editingMember.phone,
        role: editingMember.role,
        shift_start: editingMember.shift_start,
        shift_end: editingMember.shift_end,
        salary: String(editingMember.salary),
      });
    } else {
      setForm(EMPTY_FORM);
    }
  }, [editingMember, visible]);

  const slideY = useSharedValue(300);
  const opacity = useSharedValue(0);

  React.useEffect(() => {
    if (visible) {
      opacity.value = withTiming(1, { duration: 220 });
      slideY.value = withSpring(0, { damping: 22, stiffness: 260 });
    } else {
      opacity.value = withTiming(0, { duration: 180 });
      slideY.value = withTiming(300, { duration: 200 });
    }
  }, [visible]);

  const backdropStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const sheetStyle = useAnimatedStyle(() => ({ transform: [{ translateY: slideY.value }] }));

  const [saving, setSaving] = useState(false);
  async function handleSave() {
    if (!form.name.trim() || saving) return;
    if (!editingMember && form.phone.trim().length < 10) {
      Alert.alert('Phone required', 'Enter the staff member\'s 10-digit phone number — it is their login ID.');
      return;
    }
    const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
    if ((form.shift_start && !hhmm.test(form.shift_start)) || (form.shift_end && !hhmm.test(form.shift_end))) {
      Alert.alert('Shift time format', 'Use 24-hour HH:MM, e.g. 09:00 to 18:00.');
      return;
    }
    setSaving(true);
    try {
      await onSave(form);
      onClose();
    } catch (err) {
      Alert.alert('Could not save', err?.response?.data?.message || err?.message || 'Please try again.');
    } finally {
      setSaving(false);
    }
  }

  const setField = (key) => (val) => setForm((f) => ({ ...f, [key]: val }));

  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.modalRoot}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <Animated.View style={[styles.modalBackdrop, backdropStyle]}>
          <Pressable style={{ flex: 1 }} onPress={onClose} />
        </Animated.View>
        <Animated.View style={[styles.sheet, sheetStyle]}>
          {/* Handle */}
          <View style={styles.sheetHandle} />
          <Text style={styles.sheetTitle}>{editingMember ? 'Edit Staff' : 'Add Staff'}</Text>

          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <Text style={styles.fieldLabel}>Name{editingMember ? ' (account field)' : ''}</Text>
            <TextInput
              style={[styles.textInput, editingMember && { opacity: 0.55 }]}
              value={form.name}
              onChangeText={setField('name')}
              placeholder="Full name"
              placeholderTextColor={C.text3}
              editable={!editingMember}
            />

            <Text style={styles.fieldLabel}>Phone{editingMember ? ' (login ID)' : ''}</Text>
            <TextInput
              style={[styles.textInput, editingMember && { opacity: 0.55 }]}
              value={form.phone}
              onChangeText={setField('phone')}
              placeholder="10-digit number"
              placeholderTextColor={C.text3}
              keyboardType="number-pad"
              maxLength={10}
              editable={!editingMember}
            />

            <Text style={styles.fieldLabel}>Role</Text>
            <View style={styles.roleSelector}>
              {ROLES.map((r) => {
                const active = form.role === r;
                const rc = ROLE_COLORS[r];
                return (
                  <TouchableOpacity
                    key={r}
                    style={[
                      styles.roleSelectorPill,
                      { backgroundColor: active ? rc.bg : C.bg, borderColor: active ? rc.text : C.border },
                    ]}
                    onPress={() => setField('role')(r)}
                    activeOpacity={0.75}
                  >
                    <Text style={[styles.roleSelectorText, { color: active ? rc.text : C.text3 }]}>{r}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={styles.timeRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.fieldLabel}>Shift Start</Text>
                <TextInput
                  style={styles.textInput}
                  value={form.shift_start}
                  onChangeText={setField('shift_start')}
                  placeholder="09:00"
                  placeholderTextColor={C.text3}
                />
              </View>
              <View style={{ width: 12 }} />
              <View style={{ flex: 1 }}>
                <Text style={styles.fieldLabel}>Shift End</Text>
                <TextInput
                  style={styles.textInput}
                  value={form.shift_end}
                  onChangeText={setField('shift_end')}
                  placeholder="18:00"
                  placeholderTextColor={C.text3}
                />
              </View>
            </View>

            <Text style={styles.fieldLabel}>Monthly Salary ({symbol})</Text>
            <TextInput
              style={styles.textInput}
              value={form.salary}
              onChangeText={setField('salary')}
              placeholder="e.g. 20000"
              placeholderTextColor={C.text3}
              keyboardType="number-pad"
            />

            {editingMember && (
              <Text style={{ color: C.text3, fontSize: 12, marginBottom: 10 }}>
                Name, phone and login role are account fields — change them from the web dashboard. Role label, salary and shift times (weekly availability) save here.
              </Text>
            )}
            <TouchableOpacity style={styles.saveButton} onPress={handleSave} activeOpacity={0.85} disabled={saving}>
              <Text style={styles.saveButtonText}>{saving ? 'Saving…' : editingMember ? 'Save Changes' : 'Add Staff Member'}</Text>
            </TouchableOpacity>
            {editingMember && onDeactivate && (
              <TouchableOpacity
                style={[styles.saveButton, { backgroundColor: '#fef2f2', marginTop: 10 }]}
                activeOpacity={0.85}
                onPress={() => Alert.alert('Deactivate Staff', `Remove ${editingMember.name} from the staff list? Their account/login is not deleted.`, [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: 'Deactivate',
                    style: 'destructive',
                    onPress: async () => {
                      try { await onDeactivate(editingMember); onClose(); }
                      catch (err) { Alert.alert('Could not deactivate', err?.response?.data?.message || err?.message || 'Please retry.'); }
                    },
                  },
                ])}
              >
                <Text style={[styles.saveButtonText, { color: C.error }]}>Deactivate Staff</Text>
              </TouchableOpacity>
            )}
            <View style={{ height: 32 }} />
          </ScrollView>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

// ─── Attendance Timeline ──────────────────────────────────────────────────────
function AttendanceTimeline({ staff }) {
  const onShiftToday = staff.filter((s) => s.clock_in);
  if (onShiftToday.length === 0) return null;

  return (
    <View style={styles.timelineSection}>
      <Text style={styles.sectionTitle}>Today's Clock-ins</Text>
      <View style={styles.timelineCard}>
        {onShiftToday.map((s, idx) => {
          const rc = ROLE_COLORS[s.role] || { bg: '#f1f5f9', text: C.text3 };
          return (
            <View key={s.id} style={[styles.timelineRow, idx < onShiftToday.length - 1 && styles.timelineRowBorder]}>
              <View style={[styles.timelineDot, { backgroundColor: rc.bg }]}>
                <Text style={[styles.timelineDotText, { color: rc.text }]}>
                  {s.name.split(' ')[0][0]}{s.name.split(' ')[1]?.[0] ?? ''}
                </Text>
              </View>
              <View style={styles.timelineInfo}>
                <Text style={styles.timelineName}>{s.name}</Text>
                <Text style={styles.timelineRole}>{s.role}</Text>
              </View>
              <Text style={styles.timelineTime}>{s.clock_in}</Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}

// ─── Main Screen ──────────────────────────────────────────────────────────────
export default function StaffScreen() {
  const insets = useSafeAreaInsets();
  const { staff, loading, error, clockToggle, addStaff, updateStaff, deactivateStaff, reload, busyId, currentUserId } = useStaff();
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [activeFilter, setActiveFilter] = useState('All');
  const [modalVisible, setModalVisible] = useState(false);
  const [editingMember, setEditingMember] = useState(null);

  const today = new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short' });

  const totalStaff = staff.length;
  const onShiftCount = staff.filter((s) => s.status === 'on_shift').length;
  const attendancePct = totalStaff > 0 ? Math.round((onShiftCount / totalStaff) * 100) : 0;

  const filtered = staff.filter((s) => {
    if (activeFilter === 'On Shift' && s.status !== 'on_shift') return false;
    if (activeFilter === 'Off Shift' && !(s.status === 'off_shift' || s.status === 'on_leave')) return false;
    if (activeFilter === 'Managers' && s.role !== 'Manager') return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return s.name.toLowerCase().includes(q) || (s.phone || '').includes(q) || s.role.toLowerCase().includes(q);
    }
    return true;
  });

  function handleLongPress(member) {
    setEditingMember(member);
    setModalVisible(true);
  }

  async function handleSave(form) {
    if (editingMember) {
      await updateStaff(editingMember, form);
    } else {
      await addStaff(form);
    }
  }

  function openAdd() {
    setEditingMember(null);
    setModalVisible(true);
  }

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <StatusBar barStyle="dark-content" backgroundColor={C.bg} />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => { setRefreshing(true); try { await reload(); } finally { setRefreshing(false); } }}
            tintColor={C.text3}
          />
        }
      >
        {/* Header */}
        <View style={styles.header}>
          <View>
            <Text style={styles.headerTitle}>Staff</Text>
            <Text style={styles.headerSub}>{today}</Text>
          </View>
        </View>

        {/* Summary cards */}
        <View style={styles.summaryRow}>
          <View style={[styles.summaryCard, { flex: 1 }]}>
            <Text style={styles.summaryNum}>{totalStaff}</Text>
            <Text style={styles.summaryLabel}>Total Staff</Text>
          </View>
          <View style={[styles.summaryCard, { flex: 1 }]}>
            <Text style={[styles.summaryNum, { color: C.success }]}>{onShiftCount}</Text>
            <Text style={styles.summaryLabel}>On Shift</Text>
          </View>
          <View style={[styles.summaryCard, { flex: 1 }]}>
            <Text style={[styles.summaryNum, { color: C.indigo }]}>{attendancePct}%</Text>
            <Text style={styles.summaryLabel}>On Shift Now</Text>
          </View>
        </View>

        {/* Search */}
        <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: C.surface, borderWidth: 1, borderColor: C.border, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9, marginBottom: 12 }}>
          <Ionicons name="search-outline" size={16} color={C.text3} />
          <TextInput
            style={{ flex: 1, marginLeft: 8, color: C.text1 }}
            placeholder="Search name, phone or role…"
            placeholderTextColor={C.text3}
            value={search}
            onChangeText={setSearch}
            returnKeyType="search"
          />
          {search.length > 0 && (
            <TouchableOpacity onPress={() => setSearch('')} hitSlop={6}>
              <Ionicons name="close-circle" size={16} color={C.text3} />
            </TouchableOpacity>
          )}
        </View>
        {totalStaff >= 100 && (
          <Text style={{ color: C.text3, fontSize: 12, marginBottom: 8 }}>Showing first 100 staff.</Text>
        )}

        {/* Filter pills */}
        <ScrollView
          horizontal
        style={{ flexGrow: 0, flexShrink: 0 }}
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterRow}
        >
          {SHIFT_FILTERS.map((f) => {
            const active = activeFilter === f;
            return (
              <TouchableOpacity
                key={f}
                style={[styles.filterPill, active && styles.filterPillActive]}
                onPress={() => setActiveFilter(f)}
                activeOpacity={0.75}
              >
                <Text style={[styles.filterPillText, active && styles.filterPillTextActive]}>{f}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>

        {/* Staff list */}
        {error ? (
          <EmptyState
            icon="cloud-offline-outline"
            title="Couldn't load staff"
            subtitle={error.message || 'Please check your connection and try again.'}
          />
        ) : loading ? (
          <EmptyState icon="hourglass-outline" title="Loading staff…" subtitle="Fetching your team" />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon="people-outline"
            title={staff.length === 0 ? 'No staff yet' : 'No staff found'}
            subtitle={
              staff.length === 0
                ? 'Add your first team member with the + button'
                : 'Try a different filter'
            }
          />
        ) : (
          filtered.map((member) => (
            <StaffCard
              key={member.id}
              member={member}
              onClockToggle={clockToggle}
              onLongPress={handleLongPress}
              isSelf={currentUserId != null && String(member.id) === currentUserId}
              busy={busyId === member.id}
            />
          ))
        )}

        {/* Attendance timeline */}
        <AttendanceTimeline staff={staff} />

        <View style={{ height: 100 }} />
      </ScrollView>

      {/* FAB */}
      <TouchableOpacity style={[styles.fab, { bottom: insets.bottom + 24 }]} onPress={openAdd} activeOpacity={0.85}>
        <Ionicons name="add" size={28} color="#FFF" />
      </TouchableOpacity>

      {/* Modal */}
      <StaffModal
        visible={modalVisible}
        editingMember={editingMember}
        onClose={() => setModalVisible(false)}
        onSave={handleSave}
        onDeactivate={deactivateStaff}
      />
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: C.bg,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 20,
    paddingBottom: 32,
  },
  header: {
    paddingTop: 16,
    paddingBottom: 14,
  },
  headerTitle: {
    fontSize: 26,
    fontWeight: '700',
    color: C.text1,
    letterSpacing: -0.5,
  },
  headerSub: {
    fontSize: 13,
    color: C.text3,
    marginTop: 2,
  },
  summaryRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 16,
  },
  summaryCard: {
    backgroundColor: C.surface,
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: C.border,
    alignItems: 'center',
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
  },
  summaryNum: {
    fontSize: 22,
    fontWeight: '800',
    color: C.text1,
  },
  summaryLabel: {
    fontSize: 11,
    color: C.text3,
    marginTop: 2,
    fontWeight: '500',
  },
  filterRow: {
    gap: 8,
    marginBottom: 16,
    paddingBottom: 2,
  },
  filterPill: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.border,
  },
  filterPillActive: {
    backgroundColor: C.indigo,
    borderColor: C.indigo,
  },
  filterPillText: {
    fontSize: 13,
    fontWeight: '600',
    color: C.text2,
  },
  filterPillTextActive: {
    color: '#FFF',
  },
  staffCard: {
    backgroundColor: C.surface,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.border,
    marginBottom: 10,
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
    overflow: 'hidden',
  },
  staffCardInner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    gap: 12,
  },
  avatar: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    fontWeight: '700',
  },
  staffInfo: {
    flex: 1,
    gap: 4,
  },
  staffNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  staffName: {
    fontSize: 15,
    fontWeight: '700',
    color: C.text1,
  },
  statusBadge: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  staffMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  rolePill: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  rolePillText: {
    fontSize: 11,
    fontWeight: '600',
  },
  clockInText: {
    fontSize: 11,
    color: C.text3,
  },
  hoursText: {
    fontSize: 11,
    color: C.text3,
  },
  perfText: {
    fontSize: 11,
    color: C.text3,
    marginTop: 1,
  },
  clockBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  clockBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: C.text1,
    marginBottom: 10,
  },
  timelineSection: {
    marginTop: 24,
  },
  timelineCard: {
    backgroundColor: C.surface,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.border,
    overflow: 'hidden',
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
  },
  timelineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  timelineRowBorder: {
    borderBottomWidth: 1,
    borderBottomColor: C.border,
  },
  timelineDot: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  timelineDotText: {
    fontSize: 12,
    fontWeight: '700',
  },
  timelineInfo: {
    flex: 1,
  },
  timelineName: {
    fontSize: 14,
    fontWeight: '600',
    color: C.text1,
  },
  timelineRole: {
    fontSize: 12,
    color: C.text3,
    marginTop: 1,
  },
  timelineTime: {
    fontSize: 14,
    fontWeight: '700',
    color: C.indigo,
    fontVariant: ['tabular-nums'],
  },
  fab: {
    position: 'absolute',
    right: 20,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: C.indigo,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: C.indigo,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    elevation: 8,
  },
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  modalBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  sheet: {
    backgroundColor: C.surface,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 12,
    maxHeight: '90%',
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: C.border,
    alignSelf: 'center',
    marginBottom: 16,
  },
  sheetTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: C.text1,
    marginBottom: 20,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: C.text2,
    marginBottom: 6,
    marginTop: 12,
  },
  textInput: {
    backgroundColor: C.bg,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: C.border,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    color: C.text1,
  },
  roleSelector: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  roleSelectorPill: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1.5,
  },
  roleSelectorText: {
    fontSize: 13,
    fontWeight: '600',
  },
  timeRow: {
    flexDirection: 'row',
    marginTop: 0,
  },
  saveButton: {
    backgroundColor: C.indigo,
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 24,
  },
  saveButtonText: {
    fontSize: 16,
    fontWeight: '700',
    color: '#FFF',
  },
});
