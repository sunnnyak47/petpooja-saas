import {
  normalizeRole,
  landingRouteForRole,
  canAccessOwner,
  visibleTabNames,
  filterMoreSections,
} from '../src/lib/roles';

describe('role navigation (single staff login, role from server)', () => {
  test('normalises server role names', () => {
    expect(normalizeRole('kitchen_staff')).toBe('kitchen');
    expect(normalizeRole('chef')).toBe('kitchen');
    expect(normalizeRole('delivery_boy')).toBe('delivery');
    expect(normalizeRole('OWNER')).toBe('owner');
    expect(normalizeRole(undefined)).toBe('cashier');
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
