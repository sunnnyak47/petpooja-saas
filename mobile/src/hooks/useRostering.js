/**
 * useRostering — data layer for the Rostering (staff shift roster) screen.
 *
 * VIEW-focused, outlet-scoped. Lists this outlet's rosters (each already carries
 * its `assignments` with staff), plus who is available today, and exposes the one
 * safe write: publishing a draft roster. The backend enforces outlet scope and an
 * owner's user.outlet_id is often null, so outlet_id is ALWAYS passed explicitly
 * (query for reads, body for the publish) and is part of every query key.
 *
 * Endpoints (backend/src/modules/staff/rostering.routes.js, mounted /api/rostering):
 *   GET  /rostering?outlet_id=                       → data: Roster[] (with assignments)
 *   GET  /rostering/available-staff?outlet_id=&date= → data: Staff[]  (availability-filtered)
 *   POST /rostering/:id/publish   { outlet_id }       → draft → published
 *
 * Pure shaping/formatting lives in src/lib/rostering.js and is unit-tested.
 */
import { useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useOutlet } from '../context/OutletContext';
import api from '../lib/api';
import { extractRosters, extractAvailableStaff, todayKey } from '../lib/rostering';

const KEYS = {
  rosters: (outletId) => ['rostering', outletId],
  available: (outletId, date) => ['rostering-available', outletId, date],
  certs: (outletId) => ['rostering-certs-expiring', outletId],
};

export function useRostering() {
  const { outletId } = useOutlet();
  const qc = useQueryClient();
  const date = useMemo(() => todayKey(), []);

  const rostersQuery = useQuery({
    queryKey: KEYS.rosters(outletId),
    enabled: !!outletId,
    staleTime: 30_000,
    queryFn: async () => {
      const res = await api.get('/rostering', { params: { outlet_id: outletId } });
      return extractRosters(res);
    },
  });

  const availableQuery = useQuery({
    queryKey: KEYS.available(outletId, date),
    enabled: !!outletId,
    staleTime: 30_000,
    queryFn: async () => {
      const res = await api.get('/rostering/available-staff', {
        params: { outlet_id: outletId, date },
      });
      return extractAvailableStaff(res);
    },
  });

  const certsQuery = useQuery({
    queryKey: KEYS.certs(outletId),
    enabled: !!outletId,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const res = await api.get('/rostering/certifications/expiring', {
        params: { outlet_id: outletId, within_days: 30 },
      });
      const d = res?.data ?? res;
      return Array.isArray(d) ? d : [];
    },
  });

  const invalidateRosters = () => qc.invalidateQueries({ queryKey: KEYS.rosters(outletId) });
  const createMut = useMutation({
    mutationFn: (payload) => api.post('/rostering', { ...payload, outlet_id: outletId }),
    onSuccess: invalidateRosters,
  });
  const addAssignmentMut = useMutation({
    mutationFn: ({ rosterId, payload }) => api.post(`/rostering/${rosterId}/assignments`, payload),
    onSuccess: invalidateRosters,
  });
  const deleteAssignmentMut = useMutation({
    mutationFn: (assignmentId) => api.delete(`/rostering/assignments/${assignmentId}`),
    onSuccess: invalidateRosters,
  });
  const publishMut = useMutation({
    mutationFn: (rosterId) => api.post(`/rostering/${rosterId}/publish`, { outlet_id: outletId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEYS.rosters(outletId) }),
  });

  return {
    outletId,
    hasOutlet: !!outletId,
    rosters: rostersQuery.data || [],
    availableStaff: availableQuery.data || [],
    isLoading: rostersQuery.isLoading,
    isError: rostersQuery.isError,
    availableError: availableQuery.isError,
    isRefetching: rostersQuery.isRefetching || availableQuery.isRefetching,
    refetch: () => {
      rostersQuery.refetch();
      availableQuery.refetch();
      certsQuery.refetch();
    },
    publishRoster: (rosterId) => publishMut.mutateAsync(rosterId),
    isPublishing: publishMut.isPending,
    createRoster: (payload) => createMut.mutateAsync(payload),
    isCreating: createMut.isPending,
    addAssignment: (rosterId, payload) => addAssignmentMut.mutateAsync({ rosterId, payload }),
    isAddingAssignment: addAssignmentMut.isPending,
    deleteAssignment: (assignmentId) => deleteAssignmentMut.mutateAsync(assignmentId),
    expiringCerts: certsQuery.data || [],
    certsError: certsQuery.isError,
  };
}
