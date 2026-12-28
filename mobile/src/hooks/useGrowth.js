/**
 * useGrowth — Batch 8 Track C data layer: announcements inbox (owner read),
 * support tickets (owner create/list/reply), feature access (owner read).
 * Real APIs only; errors surface (never fake-empty).
 *   GET  /superadmin/announcements/for-chain/:headOfficeId (tenant-scoped)
 *   GET/POST /support/tickets, POST /support/tickets/:id/reply
 *   GET  /ho/my-subscription (plan + limits.features)
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { useOutlet } from '../context/OutletContext';
import { unwrapList, sortAnnouncements, sortTickets, resolveHeadOfficeId, buildFeatureAccess } from '../lib/growth';

export function useAnnouncements() {
  const { user } = useAuth();
  const { currentOutlet } = useOutlet();
  const headOfficeId = resolveHeadOfficeId(user, currentOutlet);
  const q = useQuery({
    queryKey: ['announcements', headOfficeId || 'none'],
    enabled: !!headOfficeId,
    staleTime: 60_000,
    queryFn: async () => {
      const res = await api.get(`/superadmin/announcements/for-chain/${headOfficeId}`);
      return sortAnnouncements(unwrapList(res));
    },
  });
  return {
    announcements: q.data || [],
    headOfficeId,
    hasChain: !!headOfficeId,
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
    isRefetching: q.isRefetching,
    refetch: q.refetch,
  };
}

export function useSupportTickets() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['support-tickets'],
    staleTime: 30_000,
    queryFn: async () => sortTickets(unwrapList(await api.get('/support/tickets'))),
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: ['support-tickets'] });
  const createMut = useMutation({
    mutationFn: (payload) => api.post('/support/tickets', payload),
    onSuccess: invalidate,
  });
  const replyMut = useMutation({
    mutationFn: ({ id, payload }) => api.post(`/support/tickets/${id}/reply`, payload),
    onSuccess: invalidate,
  });
  return {
    tickets: q.data || [],
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
    isRefetching: q.isRefetching,
    refetch: q.refetch,
    createTicket: (payload) => createMut.mutateAsync(payload),
    isCreating: createMut.isPending,
    replyTicket: (id, payload) => replyMut.mutateAsync({ id, payload }),
    isReplying: replyMut.isPending,
  };
}

export function useFeatureAccess() {
  const { user } = useAuth();
  const q = useQuery({
    queryKey: ['my-subscription'],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const res = await api.get('/ho/my-subscription');
      return res?.data ?? res ?? {};
    },
  });
  const sub = q.data || {};
  const planFeatures = sub.plan_limits?.features || sub.limits?.features || [];
  return {
    plan: sub.plan || null,
    isActive: sub.is_active,
    features: buildFeatureAccess(user?.features || {}, planFeatures),
    chainFlagsKnown: !!(user?.features && Object.keys(user.features).length),
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
    isRefetching: q.isRefetching,
    refetch: q.refetch,
  };
}
