/**
 * useOnlineOrders — data layer for the "Online & QR Orders" inbox (mobile).
 *
 * Two inboxes that previously existed only on web:
 *   • Aggregator — GET /aggregators/orders/active (order_type=online,
 *     created/confirmed/preparing/ready). Accept/reject/ready are
 *     POST /aggregators/orders/:id/{accept,reject,ready}, gated server-side by
 *     MANAGE_ORDERS (owner/manager/cashier/waiter presets). NOTE: the backend
 *     accept/reject/ready services do NOT guard the current status, so the
 *     client must only offer accept/reject on a new ('created') order and
 *     ready on confirmed/preparing — see aggregatorActions().
 *     Simulation honesty: platform status push-back is log-only in the
 *     backend today and simulated test orders carry a `sim_` external id;
 *     both are labelled in the UI, never presented as live platform sync.
 *   • Table QR — pending guest orders: GET /orders?status=pending filtered
 *     to order_type=qr_order or source=qr (same rule as web TableQROrders).
 *     Accept/reject are PUT /online-orders/:id/{accept,reject}, gated
 *     server-side by hasRole(owner, manager, cashier); reject REQUIRES a
 *     reason (Joi) — web omits it and 400s, mobile always sends one.
 *     Accept also requires the staff session to carry an outlet_id
 *     server-side; an owner session without one gets an honest error.
 *
 * Pure helpers are unit-tested; no React needed for them.
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useOutlet } from '../context/OutletContext';
import { normalizeRole } from '../lib/roles';
import api from '../lib/api';

export const PREP_TIME_OPTIONS = [10, 15, 20, 25, 30, 40, 45, 60];
export const REJECT_REASONS = [
  'Kitchen is closed / at capacity',
  'Item unavailable',
  'Too busy right now',
  'Order details unclear',
];

const PLATFORM_LABELS = {
  swiggy: 'Swiggy',
  zomato: 'Zomato',
  doordash: 'DoorDash',
  menulog: 'Menulog',
  uber_eats: 'Uber Eats',
  ondc: 'ONDC',
};

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────

export function platformLabel(platform) {
  if (!platform) return 'Online';
  return PLATFORM_LABELS[String(platform).toLowerCase()]
    || String(platform).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function statusLabel(status) {
  switch (String(status || '').toLowerCase()) {
    case 'pending': return 'New';
    case 'created': return 'New';
    case 'confirmed': return 'Accepted';
    case 'preparing': return 'Preparing';
    case 'ready': return 'Ready for pickup';
    default: return status ? String(status).replace(/_/g, ' ') : '';
  }
}

/** Actions the UI may offer for an aggregator order (backend has no guard). */
export function aggregatorActions(order = {}) {
  const st = String(order.status || '').toLowerCase();
  if (st === 'created' || st === 'pending') return ['accept', 'reject'];
  if (st === 'confirmed' || st === 'preparing') return ['ready'];
  return [];
}

/** Simulated test orders are created with a `sim_<platform>_<ts>` external id. */
export function isSimulatedOrder(order = {}) {
  const ext = String(order.aggregator_order_id || '');
  return ext.startsWith('sim_') || order.simulated === true || order.raw?.simulated === true;
}

export function isQrOrder(order = {}) {
  return order.order_type === 'qr_order' || order.source === 'qr';
}

export function pendingQrOrders(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .filter((o) => String(o.status || '').toLowerCase() === 'pending' && isQrOrder(o))
    .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
}

export function elapsedMinutes(createdAt, now = Date.now()) {
  const t = new Date(createdAt || now).getTime();
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.floor((now - t) / 60000));
}

/** QR urgency: a guest is sitting at the table waiting for acceptance. */
export function urgencyLevel(minutes) {
  if (minutes >= 10) return 'urgent';
  if (minutes >= 5) return 'warning';
  return 'normal';
}

export function orderItemCount(order = {}) {
  const items = Array.isArray(order.order_items) ? order.order_items
    : Array.isArray(order.items) ? order.items : [];
  return items.reduce((n, i) => n + (Number(i?.quantity) || 1), 0);
}

export function orderItems(order = {}) {
  return Array.isArray(order.order_items) ? order.order_items
    : Array.isArray(order.items) ? order.items : [];
}

/** prep_time Joi: integer 1..120, optional. Clamp instead of sending junk. */
export function acceptPayload(prepMinutes) {
  const n = Math.round(Number(prepMinutes));
  if (!Number.isFinite(n) || n <= 0) return {};
  return { prep_time: Math.min(120, Math.max(1, n)) };
}

/** Reject reason is required (QR) / optional (aggregator); always send one. */
export function rejectPayload(reason) {
  const r = String(reason || '').trim().slice(0, 500);
  return { reason: r || 'Rejected by restaurant' };
}

/** MANAGE_ORDERS preset: owner/manager/cashier/waiter (+ super_admin). */
export function canActOnAggregator(role) {
  return ['super_admin', 'owner', 'manager', 'cashier', 'waiter'].includes(normalizeRole(role));
}

/** QR accept/reject hasRole(owner, manager, cashier) — waiter excluded. */
export function canActOnQr(role) {
  return ['super_admin', 'owner', 'manager', 'cashier'].includes(normalizeRole(role));
}

export function summarizeInbox(aggregatorRows = [], qrRows = []) {
  const agg = Array.isArray(aggregatorRows) ? aggregatorRows : [];
  return {
    aggregatorNew: agg.filter((o) => aggregatorActions(o).includes('accept')).length,
    aggregatorPreparing: agg.filter((o) => aggregatorActions(o).includes('ready')).length,
    aggregatorReady: agg.filter((o) => String(o.status).toLowerCase() === 'ready').length,
    qrPending: (Array.isArray(qrRows) ? qrRows : []).length,
  };
}

// ─── Hook ───────────────────────────────────────────────────────────────────

const rowsOf = (res) => (Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : []);

export function useOnlineOrders() {
  const { outletId } = useOutlet();
  const qc = useQueryClient();

  const aggQuery = useQuery({
    queryKey: ['online-orders', 'aggregator', outletId],
    enabled: !!outletId,
    refetchInterval: 15_000,
    queryFn: async () => rowsOf(await api.get('/aggregators/orders/active', { params: { outlet_id: outletId } })),
  });

  const qrQuery = useQuery({
    queryKey: ['online-orders', 'qr', outletId],
    enabled: !!outletId,
    refetchInterval: 10_000,
    queryFn: async () => {
      const res = await api.get('/orders', {
        params: { outlet_id: outletId, status: 'pending', sort: 'created_at', order: 'asc', limit: 100 },
      });
      return pendingQrOrders(rowsOf(res));
    },
  });

  const invalidateAgg = () => qc.invalidateQueries({ queryKey: ['online-orders', 'aggregator'] });
  const invalidateQr = () => {
    qc.invalidateQueries({ queryKey: ['online-orders', 'qr'] });
    qc.invalidateQueries({ queryKey: ['orders'] });
  };

  const aggAccept = useMutation({
    mutationFn: ({ id, prepMinutes }) => api.post(`/aggregators/orders/${id}/accept`, acceptPayload(prepMinutes)),
    onSuccess: invalidateAgg,
  });
  const aggReject = useMutation({
    mutationFn: ({ id, reason }) => api.post(`/aggregators/orders/${id}/reject`, rejectPayload(reason)),
    onSuccess: invalidateAgg,
  });
  const aggReady = useMutation({
    mutationFn: (id) => api.post(`/aggregators/orders/${id}/ready`, {}),
    onSuccess: invalidateAgg,
  });
  const qrAccept = useMutation({
    mutationFn: ({ id, prepMinutes }) => api.put(`/online-orders/${id}/accept`, acceptPayload(prepMinutes)),
    onSuccess: invalidateQr,
  });
  const qrReject = useMutation({
    mutationFn: ({ id, reason }) => api.put(`/online-orders/${id}/reject`, rejectPayload(reason)),
    onSuccess: invalidateQr,
  });

  return {
    outletId,
    hasOutlet: !!outletId,
    aggregatorOrders: aggQuery.data || [],
    qrOrders: qrQuery.data || [],
    isLoading: aggQuery.isLoading || qrQuery.isLoading,
    aggError: aggQuery.isError,
    qrError: qrQuery.isError,
    isRefetching: aggQuery.isRefetching || qrQuery.isRefetching,
    refetch: () => { aggQuery.refetch(); qrQuery.refetch(); },
    acceptAggregator: (id, prepMinutes) => aggAccept.mutateAsync({ id, prepMinutes }),
    rejectAggregator: (id, reason) => aggReject.mutateAsync({ id, reason }),
    markAggregatorReady: (id) => aggReady.mutateAsync(id),
    acceptQr: (id, prepMinutes) => qrAccept.mutateAsync({ id, prepMinutes }),
    rejectQr: (id, reason) => qrReject.mutateAsync({ id, reason }),
    isActing: aggAccept.isPending || aggReject.isPending || aggReady.isPending
      || qrAccept.isPending || qrReject.isPending,
  };
}
