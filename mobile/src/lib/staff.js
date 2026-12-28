/**
 * Staff list normalisation — pure functions, unit-tested.
 *
 * GET /staff returns StaffProfile rows with a nested `user`
 * ({ id, full_name, email, phone, user_roles: [{ role: { name } }] })
 * plus profile fields (designation, monthly_salary, …). The screen used to
 * read flat `name`/`role`/`status` fields that the API never sends, so every
 * real staff member rendered as "Unnamed / Waiter / Off Shift".
 *
 * Attendance status is NOT on the staff row: it comes from
 * GET /staff/attendance (today's logs). mergeAttendance overlays it.
 */

const DESIGNATION_LABELS = {
  manager: 'Manager',
  cashier: 'Cashier',
  waiter: 'Waiter',
  chef: 'Chef',
  kitchen_staff: 'Chef',
  kitchen: 'Chef',
  delivery: 'Delivery',
  delivery_boy: 'Delivery',
  owner: 'Owner',
  super_admin: 'Owner',
};

export function staffRoleLabel(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return DESIGNATION_LABELS[key] || (key ? key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'Waiter');
}

/** Server role value for POST /staff from a display label. */
export function staffRoleValue(label) {
  const map = { Manager: 'manager', Cashier: 'cashier', Waiter: 'waiter', Chef: 'chef', Delivery: 'delivery' };
  return map[label] || 'waiter';
}

export function normalizeStaff(s) {
  const user = s?.user || {};
  const roleName =
    user.user_roles?.[0]?.role?.name || s?.role || s?.designation || null;
  return {
    // Clock-in/out and profile updates key on the USER id, not profile id.
    id: String(s?.user_id || user.id || s?.id || ''),
    profileId: s?.id ? String(s.id) : null,
    name: user.full_name || s?.name || s?.full_name || 'Unnamed',
    phone: user.phone || s?.phone || '',
    email: user.email || s?.email || '',
    role: staffRoleLabel(roleName),
    // Unknown until attendance is merged — never invent a shift state.
    status: 'unknown',
    clock_in: null,
    hours_today: 0,
    shift_start: s?.shift_start || '',
    shift_end: s?.shift_end || '',
    salary: Number(s?.monthly_salary ?? s?.salary ?? 0) || 0,
    orders_today: 0,
    dishes_today: 0,
  };
}

function hhmm(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Overlay today's attendance logs ({ user_id, clock_in, clock_out,
 * hours_worked }) onto the staff list. A member with an open log
 * (clock_out null) is on shift; with only closed logs, off shift with
 * hours summed. Members with no log today stay 'unknown' unless the
 * attendance fetch succeeded, in which case no log = not clocked in.
 */
export function mergeAttendance(staff, logs, attendanceLoaded) {
  const byUser = new Map();
  for (const log of logs || []) {
    const key = String(log?.user_id || '');
    if (!key) continue;
    if (!byUser.has(key)) byUser.set(key, []);
    byUser.get(key).push(log);
  }
  return (staff || []).map((member) => {
    const mine = byUser.get(String(member.id)) || [];
    if (mine.length === 0) {
      return attendanceLoaded ? { ...member, status: 'off_shift' } : member;
    }
    const open = mine.find((l) => !l.clock_out);
    const hours = mine.reduce((sum, l) => sum + (Number(l.hours_worked) || 0), 0);
    if (open) {
      return { ...member, status: 'on_shift', clock_in: hhmm(open.clock_in), hours_today: Math.round(hours * 10) / 10 };
    }
    const last = mine[mine.length - 1];
    return { ...member, status: 'off_shift', clock_in: hhmm(last.clock_in), hours_today: Math.round(hours * 10) / 10 };
  });
}
