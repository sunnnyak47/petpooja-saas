import {
  normalizeRole,
  landingRouteForRole,
  canAccessOwner,
  visibleTabNames,
  filterMoreSections,
  canAccessGuardedRoute,
} from '../src/lib/roles';

describe('role navigation (single staff login, role from server)', () => {
  test('normalises server role names', () => {
    expect(normalizeRole('kitchen_staff')).toBe('kitchen');
    expect(normalizeRole('chef')).toBe('kitchen');
    expect(normalizeRole('delivery_boy')).toBe('delivery');
    expect(normalizeRole('OWNER')).toBe('owner');
    expect(normalizeRole(undefined)).toBe('unknown'); // least-privilege, not cashier
    expect(normalizeRole('bogus_role')).toBe('unknown');
  });

  test('landing route per role — no mode picker', () => {
    expect(landingRouteForRole('owner')).toBe('/(owner)/home');
    expect(landingRouteForRole('super_admin')).toBe('/(owner)/home');
    expect(landingRouteForRole('manager')).toBe('/(tabs)/dashboard');
    expect(landingRouteForRole('cashier')).toBe('/(tabs)/dashboard');
    expect(landingRouteForRole('waiter')).toBe('/(tabs)/tables');
    expect(landingRouteForRole('kitchen_staff')).toBe('/(tabs)/kot');
    expect(landingRouteForRole('delivery_boy')).toBe('/(tabs)/delivery-orders');
  });

  test('owner surface only for owner/manager', () => {
    expect(canAccessOwner('owner')).toBe(true);
    expect(canAccessOwner('manager')).toBe(true);
    expect(canAccessOwner('cashier')).toBe(false);
    expect(canAccessOwner('kitchen_staff')).toBe(false);
    expect(canAccessOwner('waiter')).toBe(false);
  });

  test('visible tabs per role', () => {
    expect(visibleTabNames('kitchen_staff')).toEqual(['kot', 'orders', 'more']);
    expect(visibleTabNames('waiter')).toContain('tables');
    expect(visibleTabNames('waiter')).not.toContain('inventory');
    expect(visibleTabNames('cashier')).toContain('dashboard');
    expect(visibleTabNames('delivery_boy')[0]).toBe('delivery-orders');
  });

  test('unknown role gets no POS surface', () => {
    expect(landingRouteForRole('bogus')).toBe('/(tabs)/more');
    expect(visibleTabNames('bogus')).toEqual(['more']);
    expect(canAccessGuardedRoute('bogus', '/pos')).toBe(false);
  });

  test('Track A deep-link guard mirrors backend presets', () => {
    expect(canAccessGuardedRoute('kitchen_staff', '/billing')).toBe(false);
    expect(canAccessGuardedRoute('kitchen_staff', '/kot')).toBe(true);
    expect(canAccessGuardedRoute('waiter', '/pos')).toBe(true);
    expect(canAccessGuardedRoute('waiter', '/billing')).toBe(false); // no payments
    expect(canAccessGuardedRoute('cashier', '/billing')).toBe(true);
    expect(canAccessGuardedRoute('cashier', '/invoicing')).toBe(false); // MANAGE_INVENTORY
    expect(canAccessGuardedRoute('delivery_boy', '/delivery-orders')).toBe(true);
    expect(canAccessGuardedRoute('delivery_boy', '/pos')).toBe(false);
    expect(canAccessGuardedRoute('manager', '/invoicing')).toBe(true);
    expect(canAccessGuardedRoute('cashier', '/dashboard')).toBe(true); // unguarded here
  });

  test('more menu hides finance from floor roles', () => {
    const sections = [
      { title: 'Ops', data: [{ route: '/(tabs)/kot' }, { route: '/(tabs)/staff-chat' }] },
      { title: 'Finance', data: [{ route: '/(tabs)/accounting' }, { route: '/(owner)/home' }] },
    ];
    const kitchen = filterMoreSections('kitchen_staff', sections);
    expect(kitchen).toHaveLength(1);
    expect(kitchen[0].data).toHaveLength(2);
    const owner = filterMoreSections('owner', sections);
    expect(owner).toHaveLength(2);
  });
});
