/**
 * useSubscription — MSRM plan/billing for the account (web SubscriptionPage).
 * Backend /api/billing/me/* (owner/manager reads; upgrade is owner-only).
 * Upgrade: POST /me/upgrade creates server-priced invoice + Razorpay order;
 * mobile has no Razorpay SDK, so payment completes via the invoice payment
 * link (POST /me/invoices/:id/pay) opened in the browser — webhook marks it
 * paid and switches the plan. Mock links / 503 are surfaced honestly.
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { extractSubscription } from '../lib/finance';

const data = (res) => res?.data ?? res ?? null;

export function useSubscription(enabled = true) {
  const qc = useQueryClient();
  const subQ = useQuery({ queryKey: ['billing-subscription'], enabled, staleTime: 60_000,
    queryFn: async () => extractSubscription(await api.get('/billing/me/subscription')) });
  const usageQ = useQuery({ queryKey: ['billing-usage'], enabled, staleTime: 60_000,
    queryFn: async () => data(await api.get('/billing/me/usage')) });
  const invoicesQ = useQuery({ queryKey: ['billing-invoices'], enabled, staleTime: 60_000,
    queryFn: async () => { const d = data(await api.get('/billing/me/invoices')); return Array.isArray(d) ? d : []; } });
  const plansQ = useQuery({ queryKey: ['billing-plans'], enabled, staleTime: 60_000,
    queryFn: async () => { const d = data(await api.get('/billing/me/plans')); return Array.isArray(d) ? d : []; } });

  const invalidate = () => ['billing-subscription', 'billing-usage', 'billing-invoices', 'billing-plans']
    .forEach((k) => qc.invalidateQueries({ queryKey: [k] }));

  const payInvoice = useMutation({
    mutationFn: async (invoiceId) => data(await api.post(`/billing/me/invoices/${invoiceId}/pay`)),
    onSettled: invalidate,
  });
  const upgrade = useMutation({
    mutationFn: async (planCode) => data(await api.post('/billing/me/upgrade', { plan_code: planCode })),
    onSettled: invalidate,
  });

  return {
    subscription: subQ.data?.subscription || null,
    plan: subQ.data?.plan || null,
    usage: usageQ.data || null,
    invoices: invoicesQ.data || [],
    plans: plansQ.data || [],
    isLoading: subQ.isLoading,
    isError: subQ.isError,
    error: subQ.error,
    plansError: plansQ.isError,
    isRefetching: subQ.isRefetching || invoicesQ.isRefetching,
    refetch: () => { subQ.refetch(); usageQ.refetch(); invoicesQ.refetch(); plansQ.refetch(); },
    payInvoice, upgrade,
  };
}
export default useSubscription;
