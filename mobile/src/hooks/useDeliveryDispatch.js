/**
 * useDeliveryDispatch — own-delivery courier dispatch (mobile).
 *
 * Backend: modules/delivery/dispatch.* mounted at /api/delivery.
 *   GET  /delivery?outlet_id=&limit=   list (any authenticated staff)
 *   POST /delivery/quote               { provider, dropoff_address, outlet_id }
 *                                      (authenticate-only; NOT persisted)
 *   POST /delivery                     create/book (MANAGE_PAYMENTS:
 *                                      owner/manager/cashier presets)
 *   POST /delivery/:id/cancel          { outlet_id } (MANAGE_PAYMENTS;
 *                                      backend blocks delivered/canceled)
 *
 * Simulation honesty: without provider credentials the backend returns a
 * simulated quote (simulated:true, simq_ id) and a simulated booking
 * (raw.simulated:true, sim_ external id, track.example URL). The UI labels
 * both — a simulated courier is never presented as a real booking.
 *
 * Pure helpers are unit-tested.
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useOutlet } from '../context/OutletContext';
import { normalizeRole } from '../lib/roles';
import api from '../lib/api';

export const DISPATCH_PROVIDERS = [
  { id: 'uber_direct', label: 'Uber Direct' },
  { id: 'doordash_drive', label: 'DoorDash Drive' },
];

const STATUS_LABELS = {
  created: 'Booked',
  pickup: 'Courier to pickup',
  pickup_complete: 'Picked up',
  dropoff: 'Out for delivery',
  delivered: 'Delivered',
  canceled: 'Cancelled',
  cancelled: 'Cancelled',
  failed: 'Failed',
  returned: 'Returned',
};

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────

export function providerLabel(provider) {
  return DISPATCH_PROVIDERS.find((p) => p.id === provider)?.label
    || (provider ? String(provider).replace(/_/g, ' ') : 'Courier');
}

export function dispatchStatusLabel(status) {
  return STATUS_LABELS[String(status || '').toLowerCase()]
    || (status ? String(status).replace(/_/g, ' ') : 'Unknown');
}

/** Backend cancel() only blocks delivered/canceled. */
export function canCancelDispatch(dispatch = {}) {
  return !['delivered', 'canceled', 'cancelled'].includes(String(dispatch.status || '').toLowerCase());
}

export function isSimulatedDispatch(dispatch = {}) {
  return dispatch.raw?.simulated === true
    || String(dispatch.external_id || '').startsWith('sim_')
    || String(dispatch.tracking_url || '').includes('track.example');
}

export function isSimulatedQuote(quote = {}) {
  return quote.simulated === true || String(quote.quote_id || '').startsWith('simq_');
}

/** MANAGE_PAYMENTS preset: owner/manager/cashier (+ super_admin). */
export function canManageDispatch(role) {
  return ['super_admin', 'owner', 'manager', 'cashier'].includes(normalizeRole(role));
}

const clean = (v, max) => String(v || '').trim().slice(0, max);

/** Validate + build the quote body (Joi: provider + dropoff_address ≥3). */
export function buildQuotePayload({ outletId, provider, dropoffAddress } = {}) {
  const errors = [];
  if (!DISPATCH_PROVIDERS.some((p) => p.id === provider)) errors.push('Choose a courier provider.');
  if (clean(dropoffAddress, 500).length < 3) errors.push('Enter the drop-off address.');
  if (errors.length) return { errors, payload: null };
  return {
    errors,
    payload: { outlet_id: outletId, provider, dropoff_address: clean(dropoffAddress, 500) },
  };
}

/**
 * Validate + build the create body. Joi requires dropoff_name, dropoff_phone
 * (≥5 chars) and dropoff_address (≥3). Fee/currency/quote_id are passed
 * through from the quote when present so the booked fee matches the quote.
 */
export function buildCreatePayload(form = {}, quote = null) {
  const errors = [];
  if (!DISPATCH_PROVIDERS.some((p) => p.id === form.provider)) errors.push('Choose a courier provider.');
  if (!clean(form.dropoffName, 150)) errors.push('Enter the customer name.');
  if (clean(form.dropoffPhone, 30).length < 5) errors.push('Enter a valid customer phone.');
  if (clean(form.dropoffAddress, 500).length < 3) errors.push('Enter the drop-off address.');
  if (errors.length) return { errors, payload: null };
  const payload = {
    outlet_id: form.outletId,
    provider: form.provider,
    dropoff_name: clean(form.dropoffName, 150),
    dropoff_phone: clean(form.dropoffPhone, 30),
    dropoff_address: clean(form.dropoffAddress, 500),
  };
  if (clean(form.pickupAddress, 500)) payload.pickup_address = clean(form.pickupAddress, 500);
  if (quote?.quote_id) payload.quote_id = String(quote.quote_id).slice(0, 100);
  if (quote?.fee != null && Number.isFinite(Number(quote.fee))) payload.fee = Number(quote.fee);
  if (quote?.currency) payload.currency = String(quote.currency).slice(0, 5);
  return { errors, payload };
}

export function summarizeDispatches(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const by = (sts) => list.filter((d) => sts.includes(String(d.status || '').toLowerCase())).length;
  return {
    total: list.length,
    active: list.filter((d) => canCancelDispatch(d) && String(d.status).toLowerCase() !== 'failed').length,
    delivered: by(['delivered']),
    cancelled: by(['canceled', 'cancelled']),
    failed: by(['failed']),
  };
}

// ─── Hook ───────────────────────────────────────────────────────────────────

export function useDeliveryDispatch() {
  const { outletId } = useOutlet();
  const qc = useQueryClient();

  const query = useQuery({
    queryKey: ['delivery-dispatch', outletId],
    enabled: !!outletId,
    refetchInterval: 20_000,
    queryFn: async () => {
      const res = await api.get('/delivery', { params: { outlet_id: outletId, limit: 100 } });
      return Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    },
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ['delivery-dispatch'] });

  const quoteMut = useMutation({
    mutationFn: (payload) => api.post('/delivery/quote', payload),
  });
  const createMut = useMutation({
    mutationFn: (payload) => api.post('/delivery', payload),
    onSuccess: invalidate,
  });
  const cancelMut = useMutation({
    mutationFn: (id) => api.post(`/delivery/${id}/cancel`, { outlet_id: outletId }),
    onSuccess: invalidate,
  });

  return {
    outletId,
    hasOutlet: !!outletId,
    dispatches: query.data || [],
    isLoading: query.isLoading,
    isError: query.isError,
    isRefetching: query.isRefetching,
    refetch: query.refetch,
    getQuote: async (payload) => {
      const res = await quoteMut.mutateAsync(payload);
      return res?.data || res;
    },
    isQuoting: quoteMut.isPending,
    createDispatch: (payload) => createMut.mutateAsync(payload),
    isCreating: createMut.isPending,
    cancelDispatch: (id) => cancelMut.mutateAsync(id),
    isCancelling: cancelMut.isPending,
  };
}
