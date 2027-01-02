/**
 * useCentralKitchen — data layer for the "Indents & supply" screen (mobile).
 *
 * Central-kitchen indents move stock between a branch and its commissary:
 *   pending → approved → dispatched → received   (or → rejected)
 *
 * The mobile screen monitors, creates and FULFILS indents. Two views:
 *   • mine     — indents this outlet REQUESTED (branch confirms receipt)
 *   • incoming — indents directed TO this outlet as the CK (approve/dispatch/reject)
 *
 * Endpoints (backend central-kitchen/ck.*), all auth'd:
 *   GET   /ck/indents?outlet_id=&status=&role=ck   → indents[] (items included)
 *   POST  /ck/indents  { requesting_outlet_id, ck_outlet_id, notes?,
 *                        items:[{inventory_item_id, requested_quantity, unit?}] }
 *   GET   /ck/outlets                              → outlets[] (chain-scoped)
 *   GET   /ck/inventory/:ck_outlet_id              → CK outlet inventory items
 *   PATCH /ck/indents/:id/approve   { items:[{id, approved_quantity}] }
 *   PATCH /ck/indents/:id/dispatch  { items:[{id, dispatched_quantity}] }
 *   PATCH /ck/indents/:id/receive   (no body)
 *   PATCH /ck/indents/:id/reject    { reason }
 *
 * Pure helpers (status/action logic, payload builders) are unit-tested.
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useOutlet } from '../context/OutletContext';
import api from '../lib/api';
import { normalizeRole } from '../lib/roles';

export const CK_STATUS = {
  PENDING: 'pending',
  APPROVED: 'approved',
  DISPATCHED: 'dispatched',
  RECEIVED: 'received',
  REJECTED: 'rejected',
};

const num = (v) => Number(v) || 0;

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────

export function indentNumber(indent = {}) {
  return String(indent.indent_number ?? indent.number ?? (indent.id ? `#${String(indent.id).slice(0, 8)}` : ''));
}

export function itemCount(indent = {}) {
  return Array.isArray(indent.items) ? indent.items.length : 0;
}

export function itemName(line = {}) {
  return line.inventory_item?.name || line.name || 'Item';
}

export function itemUnit(line = {}) {
  return line.unit || line.inventory_item?.unit || '';
}

/**
 * The actions available for an indent, given the current view/role.
 * incoming (I am the CK): pending → approve/reject · approved → dispatch
 * mine (I am the branch): dispatched → receive
 */
export function nextActions(status, view) {
  if (view === 'incoming') {
    if (status === CK_STATUS.PENDING) return ['approve', 'reject'];
    if (status === CK_STATUS.APPROVED) return ['dispatch'];
    return [];
  }
  if (status === CK_STATUS.DISPATCHED) return ['receive'];
  return [];
}

/** Approve every line at the requested quantity. */
export function approveItemsPayload(indent = {}) {
  const items = (indent.items || []).map((i) => ({ id: i.id, approved_quantity: num(i.requested_quantity) }));
  return { items };
}

/** Dispatch every line at its approved quantity (falls back to requested). */
export function dispatchItemsPayload(indent = {}) {
  const items = (indent.items || []).map((i) => ({
    id: i.id,
    dispatched_quantity: num(i.approved_quantity != null ? i.approved_quantity : i.requested_quantity),
  }));
  return { items };
}

export function filterIndents(rows = [], status = 'all') {
  const list = Array.isArray(rows) ? rows : [];
  return status === 'all' ? list : list.filter((i) => i.status === status);
}

export function summarizeIndents(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const by = (st) => list.filter((i) => i.status === st).length;
  return {
    total: list.length,
    pending: by(CK_STATUS.PENDING),
    inTransit: by(CK_STATUS.APPROVED) + by(CK_STATUS.DISPATCHED),
    received: by(CK_STATUS.RECEIVED),
    rejected: by(CK_STATUS.REJECTED),
  };
}


/** Who may create an indent from mobile (backend route is authenticate-only
 *  with chain-scope checks; UI stays with stock-responsible roles). */
export function canCreateIndent(role) {
  return ['super_admin', 'owner', 'manager', 'cashier'].includes(normalizeRole(role));
}

/**
 * Validate a create-indent draft. Mirrors createIndentSchema: both outlets
 * required (uuid), ≥1 item, each requested_quantity ≥1, notes ≤500. The CK
 * outlet must differ from the requesting outlet (indenting to yourself is a
 * no-op the web form also prevents).
 * draft: { requestingOutletId, ckOutletId, notes, lines:[{inventory_item_id, quantity, unit}] }
 */
export function validateCreateIndent(draft = {}) {
  const errors = [];
  if (!draft.requestingOutletId) errors.push('No requesting outlet selected.');
  if (!draft.ckOutletId) errors.push('Choose the central kitchen outlet.');
  if (draft.requestingOutletId && draft.ckOutletId && draft.requestingOutletId === draft.ckOutletId) {
    errors.push('Central kitchen must be a different outlet.');
  }
  const lines = (Array.isArray(draft.lines) ? draft.lines : [])
    .filter((l) => l && l.inventory_item_id && Number(l.quantity) > 0);
  if (!lines.length) errors.push('Add at least one item with a quantity.');
  if (lines.some((l) => Number(l.quantity) < 1)) errors.push('Each quantity must be at least 1.');
  if (String(draft.notes || '').length > 500) errors.push('Notes must be 500 characters or less.');
  return errors;
}

export function buildCreateIndentPayload(draft = {}) {
  const lines = (Array.isArray(draft.lines) ? draft.lines : [])
    .filter((l) => l && l.inventory_item_id && Number(l.quantity) >= 1);
  const payload = {
    requesting_outlet_id: draft.requestingOutletId,
    ck_outlet_id: draft.ckOutletId,
    items: lines.map((l) => ({
      inventory_item_id: l.inventory_item_id,
      requested_quantity: Number(l.quantity),
      ...(l.unit ? { unit: String(l.unit).slice(0, 20) } : {}),
    })),
  };
  const notes = String(draft.notes || '').trim();
  if (notes) payload.notes = notes.slice(0, 500);
  return payload;
}

/** Outlets the branch can indent FROM the CK list: all except itself. */
export function ckOutletOptions(outlets = [], requestingOutletId = null) {
  return (Array.isArray(outlets) ? outlets : []).filter((o) => o?.id && o.id !== requestingOutletId);
}

// ─── Hook ───────────────────────────────────────────────────────────────────

const CK_KEY = (outletId, view) => ['ck-indents', outletId, view];

export function useCentralKitchen(view = 'mine') {
  const { outletId } = useOutlet();
  const qc = useQueryClient();

  const query = useQuery({
    queryKey: CK_KEY(outletId, view),
    enabled: !!outletId,
    staleTime: 20_000,
    queryFn: async () => {
      const res = await api.get('/ck/indents', {
        params: { outlet_id: outletId, ...(view === 'incoming' ? { role: 'ck' } : {}) },
      });
      return Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []);
    },
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ['ck-indents'] });

  const approveMut = useMutation({ mutationFn: (indent) => api.patch(`/ck/indents/${indent.id}/approve`, approveItemsPayload(indent)), onSuccess: invalidate });
  const dispatchMut = useMutation({ mutationFn: (indent) => api.patch(`/ck/indents/${indent.id}/dispatch`, dispatchItemsPayload(indent)), onSuccess: invalidate });
  const receiveMut = useMutation({ mutationFn: (indent) => api.patch(`/ck/indents/${indent.id}/receive`, {}), onSuccess: invalidate });
  const rejectMut = useMutation({ mutationFn: ({ indent, reason }) => api.patch(`/ck/indents/${indent.id}/reject`, { reason }), onSuccess: invalidate });

  return {
    outletId,
    indents: query.data || [],
    isLoading: query.isLoading,
    isError: query.isError,
    isRefetching: query.isRefetching,
    refetch: query.refetch,
    approve: (indent) => approveMut.mutateAsync(indent),
    dispatch: (indent) => dispatchMut.mutateAsync(indent),
    receive: (indent) => receiveMut.mutateAsync(indent),
    reject: (indent, reason) => rejectMut.mutateAsync({ indent, reason }),
    isActing: approveMut.isPending || dispatchMut.isPending || receiveMut.isPending || rejectMut.isPending,
    hasOutlet: !!outletId,
  };
}

/**
 * Create-indent data: chain outlets + the chosen CK outlet's inventory
 * (indent lines reference CK-outlet inventory items, matching web), and the
 * POST /ck/indents mutation. Queries stay disabled until the sheet opens.
 */
export function useCreateIndent(enabled = false, ckOutletId = null) {
  const { outletId } = useOutlet();
  const qc = useQueryClient();

  const outletsQuery = useQuery({
    queryKey: ['ck-outlets'],
    enabled: !!enabled,
    staleTime: 60_000,
    queryFn: async () => {
      const res = await api.get('/ck/outlets');
      return Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    },
  });

  const inventoryQuery = useQuery({
    queryKey: ['ck-inventory', ckOutletId],
    enabled: !!enabled && !!ckOutletId,
    staleTime: 30_000,
    queryFn: async () => {
      const res = await api.get(`/ck/inventory/${ckOutletId}`);
      return Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    },
  });

  const createMut = useMutation({
    mutationFn: (payload) => api.post('/ck/indents', payload),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ck-indents'] }),
  });

  return {
    requestingOutletId: outletId,
    outlets: outletsQuery.data || [],
    outletsLoading: outletsQuery.isLoading,
    outletsError: outletsQuery.isError,
    inventory: inventoryQuery.data || [],
    inventoryLoading: inventoryQuery.isLoading,
    inventoryError: inventoryQuery.isError,
    createIndent: (payload) => createMut.mutateAsync(payload),
    isCreating: createMut.isPending,
  };
}
