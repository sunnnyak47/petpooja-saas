/**
 * Role-based navigation for the single staff app.
 *
 * There is ONE login (email or phone + password, POST /auth/login). The
 * server decides the role; the client never asks the user to pick a mode
 * and there is no customer login in this app — customers only ever use the
 * QR guest ordering page in the web frontend (`/order`).
 *
 * Server login roles (backend rbac VALID_ROLES):
 *   super_admin, owner, manager, cashier, kitchen_staff, delivery_boy
 * Staff designations waiter/chef are normalised defensively in case an
 * account ever carries them as its primary role.
 */

const ROLE_ALIASES = {
  kitchen_staff: 'kitchen',
  chef: 'kitchen',
  delivery_boy: 'delivery',
  delivery: 'delivery',
  admin: 'super_admin',
};

export function normalizeRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return ROLE_ALIASES[r] || r || 'cashier';
}

export const ROLE_LABELS = {
  super_admin: 'Super Admin',
  owner: 'Owner',
  manager: 'Manager',
  cashier: 'Cashier',
  waiter: 'Waiter',
  kitchen: 'Kitchen',
  delivery: 'Delivery',
};

export function roleLabel(role) {
  const r = normalizeRole(role);
  return ROLE_LABELS[r] || r.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Owner-surface (reports/alerts/approvals) access. Server RBAC is final. */
export function canAccessOwner(role) {
  return ['super_admin', 'owner', 'manager'].includes(normalizeRole(role));
}

/** Where a freshly signed-in user lands — derived from role, never chosen. */
export function landingRouteForRole(role) {
  switch (normalizeRole(role)) {
    case 'super_admin':
    case 'owner':
      return '/(owner)/home';
    case 'kitchen':
      return '/(tabs)/kot';
    case 'waiter':
      return '/(tabs)/tables';
    case 'delivery':
      return '/(tabs)/delivery-orders';
    case 'manager':
    case 'cashier':
    default:
      return '/(tabs)/dashboard';
  }
}

/** Visible bottom tabs per role (other screens stay registered, href:null). */
export function visibleTabNames(role) {
  switch (normalizeRole(role)) {
    case 'kitchen':
      return ['kot', 'orders', 'more'];
    case 'waiter':
      return ['tables', 'orders', 'menu-items', 'more'];
    case 'delivery':
      return ['delivery-orders', 'orders', 'more'];
    case 'super_admin':
    case 'owner':
    case 'manager':
    case 'cashier':
    default:
      return ['dashboard', 'tables', 'orders', 'menu-items', 'inventory', 'more'];
  }
}

const MANAGER_UP = ['super_admin', 'owner', 'manager'];
const FLOOR = ['super_admin', 'owner', 'manager', 'cashier', 'waiter'];
const ALL_STAFF = ['super_admin', 'owner', 'manager', 'cashier', 'waiter', 'kitchen', 'delivery'];

/**
 * Access map for the POS "More" menu. Routes not listed default to
 * manager-and-above (back-office/finance), so a new screen is never
 * accidentally exposed to floor roles. This is navigation shaping only —
 * the backend enforces permissions on every API call.
 */
export const MORE_ROUTE_ROLES = {
  '/(owner)/home': MANAGER_UP,
  '/(tabs)/assistant': MANAGER_UP,
  '/(tabs)/reports': MANAGER_UP,
  '/(tabs)/eod': ['super_admin', 'owner', 'manager', 'cashier'],
  '/(tabs)/expenses': MANAGER_UP,
  '/(tabs)/kot': [...FLOOR, 'kitchen'],
  '/(tabs)/staff': MANAGER_UP,
  '/(tabs)/reservations': FLOOR,
  '/(tabs)/purchase-orders': MANAGER_UP,
  '/(tabs)/customers': FLOOR,
  '/(tabs)/offers': MANAGER_UP,
  '/(tabs)/delivery-orders': [...FLOOR, 'delivery'],
  '/(tabs)/qr-codes': MANAGER_UP,
  '/(tabs)/staff-chat': ALL_STAFF,
  '/(tabs)/auto-86': [...MANAGER_UP, 'kitchen'],
  '/(tabs)/waste-log': [...MANAGER_UP, 'kitchen'],
};

export function canSeeMoreRoute(role, route) {
  const allowed = MORE_ROUTE_ROLES[route] || MANAGER_UP;
  return allowed.includes(normalizeRole(role));
}

/** Filter More-menu sections for a role; empty sections are dropped. */
export function filterMoreSections(role, sections) {
  return (sections || [])
    .map((section) => ({
      ...section,
      data: (section.data || []).filter((item) => canSeeMoreRoute(role, item.route)),
    }))
    .filter((section) => section.data.length > 0);
}
