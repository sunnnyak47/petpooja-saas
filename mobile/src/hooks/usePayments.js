/**
 * usePayments — payment transactions for the selected outlet (web PaymentsPage
 * contract): paid orders in a date range, refund via POST /orders/:id/refund
 * (MANAGE_PAYMENTS + manager PIN enforced by backend).
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { useOutlet } from '../context/OutletContext';
import { paymentRange } from '../lib/finance';

export function usePayments(range = 'today') {
  const { outletId } = useOutlet();
  const { from, to } = paymentRange(range);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['payments', outletId, range, from, to],
    enabled: !!outletId, staleTime: 30_000,
    queryFn: async () => {
      const res = await api.get('/orders', { params: { outlet_id: outletId, status: 'paid', limit: 200, from, to } });
      const d = res?.data ?? res;
      return Array.isArray(d) ? d : (Array.isArray(d?.items) ? d.items : []);
    },
  });
  const refund = useMutation({
    mutationFn: ({ orderId, reason, pin, amount }) =>
      api.post(`/orders/${orderId}/refund`, { reason, manager_pin: pin, refund_amount: Number(amount) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['payments', outletId] }),
  });
  return { outletId, rows: q.data || [], isLoading: q.isLoading, isError: q.isError,
    error: q.error, isRefetching: q.isRefetching, refetch: q.refetch, refund, from, to };
}
export default usePayments;
