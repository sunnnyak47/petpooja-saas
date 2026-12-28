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

export const KNOWN_ROLES = ['super_admin', 'owner', 'manager', 'cashier', 'waiter', 'kitchen', 'delivery'];

export function normalizeRole(role) {
  const r = String(role || '').trim().toLowerCase();
  const normalized = ROLE_ALIASES[r] || r;
  // Least-privilege default (Batch 7 Track A): an unknown/empty role must NOT
  // silently become 'cashier' — that granted payment/billing UI to any account
  // whose role string the client did not recognise. Backend hasRole likewise
  // 403s invalid roles. Unknown lands on More (logout) only.
  return KNOWN_ROLES.includes(normalized) ? normalized : 'unknown';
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
      return '/(tabs)/dashboard';
    default:
      return '/(tabs)/more';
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
      // Cashier keeps the inventory tab: backend preset grants VIEW_INVENTORY
      // (tenant-rbac.js) — view-only there, writes need MANAGE_INVENTORY.
      return ['dashboard', 'tables', 'orders', 'menu-items', 'inventory', 'more'];
    default:
      return ['more'];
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
const PAYMENT_ROLES = ['super_admin', 'owner', 'manager', 'cashier']; // MANAGE_PAYMENTS preset

export const MORE_ROUTE_ROLES = {
  // Track A POS routes (Batch 7): previously absent, so they fell through to
  // the manager-up default in the More menu yet were reachable by deep link
  // for every role. Mirrors backend presets: waiter CREATE_ORDER/MANAGE_POS
  // but no payments; kitchen/delivery VIEW_ORDERS only; invoicing writes need
  // MANAGE_INVENTORY (manager-up).
  '/(tabs)/pos': FLOOR,
  '/(tabs)/tables': FLOOR,
  '/(tabs)/orders': ALL_STAFF,
  '/(tabs)/kot': [...FLOOR, 'kitchen'],
  '/(tabs)/billing': PAYMENT_ROLES,
  '/(tabs)/invoicing': MANAGER_UP,
  '/(tabs)/delivery-orders': [...FLOOR, 'delivery'],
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
  '/(tabs)/payments': PAYMENT_ROLES,
  '/(tabs)/subscription': MANAGER_UP,
  '/(tabs)/announcements': MANAGER_UP,
  '/(tabs)/feature-access': MANAGER_UP,
  '/(tabs)/online-orders': FLOOR,
  '/(tabs)/delivery-dispatch': PAYMENT_ROLES,
};

/** Track A routes guarded against deep links in app/(tabs)/_layout.jsx. */
export const GUARDED_ROUTES = [
  '/pos', '/tables', '/orders', '/kot', '/billing', '/invoicing', '/delivery-orders',
];

/** True if role may open a guarded Track A pathname (e.g. '/billing'). */
export function canAccessGuardedRoute(role, pathname) {
  if (!GUARDED_ROUTES.includes(pathname)) return true;
  return canSeeMoreRoute(role, `/(tabs)${pathname}`);
}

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
