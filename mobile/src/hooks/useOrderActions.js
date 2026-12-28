/**
 * useOrderActions — running-order manager actions (mobile): transfer table
 * and assign staff/waiter, previously web-only (RunningOrdersPage).
 *
 * Backend (modules/orders/order.routes.js, both MANAGE_ORDERS — owner /
 * manager / cashier / waiter presets):
 *   POST  /orders/:id/transfer-table  { target_table_id }
 *         Service frees the old table, moves the order, and only seizes the
 *         target if it is not already occupied (never evicts a live order);
 *         cross-outlet targets 404.
 *   PATCH /orders/:id/assign-staff    { staff_id }  (uuid or null to clear)
 * Pickers:
 *   GET /orders/tables?outlet_id=     table list (authenticate-only)
 *   GET /staff                        staff list (VIEW_STAFF — waiter/cashier
 *                                     presets may 403; UI surfaces that
 *                                     honestly instead of faking a list)
 *
 * Pure helpers are unit-tested.
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useOutlet } from '../context/OutletContext';
import { normalizeRole } from '../lib/roles';
import api from '../lib/api';

const RUNNING_STATUSES = ['pending', 'created', 'confirmed', 'preparing', 'ready', 'served'];

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────

/** MANAGE_ORDERS preset. */
export function canManageRunningOrder(role) {
  return ['super_admin', 'owner', 'manager', 'cashier', 'waiter'].includes(normalizeRole(role));
}

export function isRunningOrder(order = {}) {
  return RUNNING_STATUSES.includes(String(order.status || '').toLowerCase());
}

/** Transfer only makes sense for a running order seated at a table. */
export function canTransferOrder(order = {}) {
  return isRunningOrder(order) && !!(order.table_id || order.table?.id);
}

export function canAssignOrder(order = {}) {
  return isRunningOrder(order);
}

/**
 * Tables the order can move TO: same list minus its current table, and only
 * tables the backend would seize (status available/free/empty — the seize
 * updateMany skips 'occupied', so offering an occupied table would move the
 * order without occupying the table; exclude those up front).
 */
export function availableTables(tables = [], currentTableId = null) {
  return (Array.isArray(tables) ? tables : []).filter((t) => {
    if (!t?.id || t.id === currentTableId) return false;
    return ['available', 'free', 'empty', ''].includes(String(t.status || '').toLowerCase());
  });
}

export function tableLabel(table = {}) {
  const n = table.table_number ?? table.number ?? table.name;
  return n != null && n !== '' ? `Table ${n}` : 'Table';
}

/** Normalise /staff rows (user_id|id, name|full_name) for the picker. */
export function normalizeStaff(rows = []) {
  const raw = Array.isArray(rows) ? rows : rows?.items || rows?.data || [];
  return (Array.isArray(raw) ? raw : [])
    .map((w) => ({
      id: String(w.user_id ?? w.id ?? ''),
      name: w.name ?? w.full_name ?? 'Unnamed',
      role: w.role ?? w.designation ?? '',
    }))
    .filter((w) => w.id);
}

// ─── Hook (pickers load lazily when a sheet opens) ──────────────────────────

export function useOrderActions(enabled = false) {
  const { outletId } = useOutlet();
  const qc = useQueryClient();

  const tablesQuery = useQuery({
    queryKey: ['order-actions', 'tables', outletId],
    enabled: enabled && !!outletId,
    staleTime: 15_000,
    queryFn: async () => {
      const res = await api.get('/orders/tables', { params: { outlet_id: outletId } });
      return Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    },
  });

  const staffQuery = useQuery({
    queryKey: ['order-actions', 'staff', outletId],
    enabled: enabled && !!outletId,
    staleTime: 60_000,
    retry: false, // a VIEW_STAFF 403 will not heal on retry
    queryFn: async () => {
      const res = await api.get('/staff', { params: { outlet_id: outletId } });
      return normalizeStaff(res?.data ?? res);
    },
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['orders'] });
    qc.invalidateQueries({ queryKey: ['order-actions', 'tables'] });
  };

  const transferMut = useMutation({
    mutationFn: ({ orderId, targetTableId }) =>
      api.post(`/orders/${orderId}/transfer-table`, { target_table_id: targetTableId }),
    onSuccess: invalidate,
  });
  const assignMut = useMutation({
    mutationFn: ({ orderId, staffId }) =>
      api.patch(`/orders/${orderId}/assign-staff`, { staff_id: staffId || null }),
    onSuccess: invalidate,
  });

  return {
    tables: tablesQuery.data || [],
    tablesLoading: tablesQuery.isLoading,
    tablesError: tablesQuery.isError,
    staff: staffQuery.data || [],
    staffLoading: staffQuery.isLoading,
    staffError: staffQuery.isError,
    transferTable: (orderId, targetTableId) => transferMut.mutateAsync({ orderId, targetTableId }),
    assignStaff: (orderId, staffId) => assignMut.mutateAsync({ orderId, staffId }),
    isActing: transferMut.isPending || assignMut.isPending,
  };
}
