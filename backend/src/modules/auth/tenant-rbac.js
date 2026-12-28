/**
 * @fileoverview Single source of truth for tenant (restaurant) RBAC.
 *
 * Batch 6 operator-day finding: a fresh install seeded only the role rows
 * (super_admin/owner/manager/cashier) with NO tenant permission grants, so a
 * newly created manager/cashier logged in with `permissions: []` and every
 * hasPermission() route (orders, payments, menu, staff…) returned 403 — the
 * operator could not run the restaurant at all. Waiter/chef staff were also
 * silently mapped to 'cashier', which gave a waiter cashier payment rights
 * and the 10% cashier discount cap instead of the 5% waiter cap.
 *
 * This module is pure data + an idempotent ensure() used by both the seed
 * script and app bootstrap (so existing databases heal on deploy without a
 * manual seed run). Grants are additive-only in ensure(): a preset grant is
 * created/reactivated, but grants an owner added manually are never revoked.
 *
 * @module modules/auth/tenant-rbac
 */

/** Tenant permission catalog — seeded into `permissions` (module='tenant'). */
const TENANT_PERMISSIONS = [
  'CREATE_ORDER', 'VIEW_ORDERS', 'MANAGE_ORDERS', 'MANAGE_PAYMENTS', 'VOID_ORDER',
  'MANAGE_POS', 'MANAGE_MENU', 'MANAGE_CATEGORIES',
  'VIEW_CUSTOMERS', 'MANAGE_CUSTOMERS', 'MANAGE_CAMPAIGNS',
  'VIEW_STAFF', 'MANAGE_STAFF', 'MANAGE_ATTENDANCE',
  'VIEW_INVENTORY', 'MANAGE_INVENTORY',
  'VIEW_DASHBOARD', 'VIEW_REPORTS', 'VIEW_SETTINGS', 'MANAGE_SETTINGS',
  'MANAGE_INTEGRATIONS',
].map((key) => ({
  key,
  display_name: key.toLowerCase().replace(/_/g, ' '),
  description: `Tenant permission ${key}`,
}));

const ALL_TENANT_KEYS = TENANT_PERMISSIONS.map((p) => p.key);

/**
 * Tenant role presets. Owner/super_admin bypass permission checks in
 * middleware; their grants are seeded anyway so UIs can render them.
 * - manager: everything except integrations/settings ownership stays owner-ish
 *   (manager still gets settings view/manage for day-to-day outlet ops).
 * - cashier: POS billing — orders + payments, no void (manager PIN), no menu/staff.
 * - waiter: take orders + view, NO payments (cannot settle/refund a bill).
 * - kitchen_staff: view orders only (KDS status routes are authenticate-only).
 * - delivery_boy: view orders only.
 */
const TENANT_ROLE_DEFS = [
  { name: 'owner', display_name: 'Restaurant Owner', description: 'Owner of one or more outlets', permissions: ALL_TENANT_KEYS },
  {
    name: 'manager', display_name: 'Outlet Manager', description: 'Manages a specific restaurant outlet',
    permissions: ALL_TENANT_KEYS.filter((k) => k !== 'MANAGE_INTEGRATIONS'),
  },
  {
    name: 'cashier', display_name: 'Cashier', description: 'Handles POS billing',
    permissions: [
      'CREATE_ORDER', 'VIEW_ORDERS', 'MANAGE_ORDERS', 'MANAGE_PAYMENTS', 'MANAGE_POS',
      'VIEW_CUSTOMERS', 'MANAGE_CUSTOMERS', 'VIEW_DASHBOARD', 'VIEW_INVENTORY',
    ],
  },
  {
    name: 'waiter', display_name: 'Waiter', description: 'Takes table orders; cannot take payment',
    permissions: ['CREATE_ORDER', 'VIEW_ORDERS', 'MANAGE_ORDERS', 'MANAGE_POS', 'VIEW_CUSTOMERS'],
  },
  {
    name: 'kitchen_staff', display_name: 'Kitchen Staff', description: 'Kitchen display only',
    permissions: ['VIEW_ORDERS'],
  },
  {
    name: 'delivery_boy', display_name: 'Delivery', description: 'Delivery orders only',
    permissions: ['VIEW_ORDERS'],
  },
];

/** Spoken staff role -> seeded tenant role (staff create / onboarding / assistant). */
const STAFF_ROLE_MAP = {
  manager: 'manager',
  cashier: 'cashier',
  waiter: 'waiter',
  captain: 'waiter',
  chef: 'kitchen_staff',
  kitchen_staff: 'kitchen_staff',
  delivery: 'delivery_boy',
  delivery_boy: 'delivery_boy',
};

/**
 * Idempotently ensures tenant roles, permissions and preset grants exist.
 * Additive only — never revokes a grant. Safe to run on every boot.
 * @param {object} prisma - Prisma client
 * @returns {Promise<{roles:number, permissions:number, grants:number}>}
 */
async function ensureTenantRbac(prisma) {
  let grants = 0;
  const permByKey = {};
  for (const perm of TENANT_PERMISSIONS) {
    const row = await prisma.permission.upsert({
      where: { key: perm.key },
      update: { display_name: perm.display_name, module: 'tenant', description: perm.description, is_deleted: false },
      create: { key: perm.key, display_name: perm.display_name, module: 'tenant', description: perm.description },
    });
    permByKey[perm.key] = row.id;
  }
  for (const def of TENANT_ROLE_DEFS) {
    const roleRow = await prisma.role.upsert({
      where: { name: def.name },
      update: { display_name: def.display_name, description: def.description, is_system: true, is_deleted: false },
      create: { name: def.name, display_name: def.display_name, description: def.description, is_system: true },
    });
    for (const key of def.permissions) {
      await prisma.rolePermission.upsert({
        where: { role_id_permission_id: { role_id: roleRow.id, permission_id: permByKey[key] } },
        update: { is_deleted: false },
        create: { role_id: roleRow.id, permission_id: permByKey[key] },
      });
      grants += 1;
    }
  }
  return { roles: TENANT_ROLE_DEFS.length, permissions: TENANT_PERMISSIONS.length, grants };
}

module.exports = { TENANT_PERMISSIONS, TENANT_ROLE_DEFS, STAFF_ROLE_MAP, ensureTenantRbac };
