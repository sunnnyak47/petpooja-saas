import { normalizeStaff, mergeAttendance, staffRoleValue } from '../src/lib/staff';

describe('staff normalisation (GET /staff shape)', () => {
  const profile = {
    id: 'profile-1',
    user_id: 'user-1',
    designation: 'Waiter',
    monthly_salary: 18000,
    user: {
      id: 'user-1',
      full_name: 'Ravi Kumar',
      phone: '9876543210',
      email: null,
      user_roles: [{ role: { name: 'cashier' } }],
    },
  };

  test('reads nested user, not flat fields', () => {
    const m = normalizeStaff(profile);
    expect(m.id).toBe('user-1');
    expect(m.name).toBe('Ravi Kumar');
    expect(m.phone).toBe('9876543210');
    expect(m.role).toBe('Cashier');
    expect(m.salary).toBe(18000);
    expect(m.status).toBe('unknown');
  });

  test('attendance overlay: open log = on shift', () => {
    const [m] = mergeAttendance([normalizeStaff(profile)], [
      { user_id: 'user-1', clock_in: '2026-12-28T09:05:00', clock_out: null, hours_worked: null },
    ], true);
    expect(m.status).toBe('on_shift');
    expect(m.clock_in).toBe('09:05');
  });

  test('attendance overlay: no log + loaded = off shift; not loaded = unknown', () => {
    const base = [normalizeStaff(profile)];
    expect(mergeAttendance(base, [], true)[0].status).toBe('off_shift');
    expect(mergeAttendance(base, [], false)[0].status).toBe('unknown');
  });

  test('role label to server value', () => {
    expect(staffRoleValue('Chef')).toBe('chef');
    expect(staffRoleValue('Delivery')).toBe('delivery');
    expect(staffRoleValue('Manager')).toBe('manager');
  });
});
