/**
 * ChainDetailPage — Outlet-level dashboard for a specific chain
 * Route: /chain/:id
 */
import React, { useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import api from '../lib/api';
import {
  ArrowLeft, Store, TrendingUp, ShoppingCart, Activity,
  Clock, DollarSign, AlertCircle, CheckCircle2, Star,
  MapPin, Phone, BarChart2, Package
} from 'lucide-react';

const SCORE_COLOR = (s) => s >= 75 ? '#16a34a' : s >= 50 ? '#f59e0b' : s >= 25 ? '#f97316' : '#ef4444';
const SCORE_LABEL = (s) => s >= 75 ? 'Excellent' : s >= 50 ? 'Good' : s >= 25 ? 'Fair' : 'Poor';

function HealthBar({ score }) {
  const color = SCORE_COLOR(score);
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 h-1.5 rounded-full" style={{ background: 'var(--border)' }}>
        <div className="h-1.5 rounded-full transition-all" style={{ width: `${score}%`, background: color }} />
      </div>
      <span className="text-xs font-semibold" style={{ color }}>{score}</span>
    </div>
  );
}

function StatCard({ icon: Icon, label, value, sub, color = 'var(--accent)' }) {
  return (
    <div className="rounded-xl p-4 flex items-start gap-3" style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
      <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0" style={{ background: `color-mix(in srgb, ${color} 12%, transparent)` }}>
        <Icon className="w-4 h-4" style={{ color }} />
      </div>
      <div>
        <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>{label}</p>
        <p className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>{value}</p>
        {sub && <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>{sub}</p>}
      </div>
    </div>
  );
}

export default function ChainDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [sort, setSort] = useState('revenue_30d');
  const [reason, setReason] = useState('');
  const queryClient = useQueryClient();
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['chain-detail', id] });
    queryClient.invalidateQueries({ queryKey: ['admin-chains'] });
  };
  const statusMut = useMutation({
    mutationFn: (action) => api.patch(`/superadmin/chains/${id}/status`, { action, reason }),
    onSuccess: () => { toast.success('Chain status updated'); setReason(''); invalidate(); },
    onError: (e) => toast.error(e.response?.data?.message || 'Status update failed'),
  });
  const planMut = useMutation({
    mutationFn: (plan) => api.patch(`/superadmin/chains/${id}/plan`, { plan, reason }),
    onSuccess: () => { toast.success('Plan updated'); invalidate(); },
    onError: (e) => toast.error(e.response?.data?.message || 'Plan update failed'),
  });
  const featureMut = useMutation({
    mutationFn: ({ key, value }) => api.patch(`/superadmin/chains/${id}/features`, { features: { [key]: value } }),
    onSuccess: () => { toast.success('Feature flag updated'); invalidate(); },
    onError: (e) => toast.error(e.response?.data?.message || 'Feature update failed'),
  });
  const impersonateMut = useMutation({
    mutationFn: () => api.post('/superadmin/impersonate', { head_office_id: id, reason }),
    onSuccess: (res) => {
      const { token, user: impUser } = res.data;
      localStorage.setItem('impersonate_token', token);
      localStorage.setItem('admin_restore_token', localStorage.getItem('accessToken'));
      localStorage.setItem('admin_restore_user', localStorage.getItem('user') || '');
      localStorage.setItem('accessToken', token);
      localStorage.setItem('user', JSON.stringify({ ...(impUser || {}), role: 'owner', head_office_id: id, impersonated: true }));
      window.location.href = window.location.origin + window.location.pathname + '#/';
      window.location.reload();
    },
    onError: (e) => toast.error(e.response?.data?.message || 'Impersonation failed'),
  });

  const { data: chainData, isLoading: chainLoading, isError: chainError } = useQuery({
    queryKey: ['chain-detail', id],
    queryFn: () => api.get(`/superadmin/chains/${id}`).then(r => r.data),
    staleTime: 60_000,
  });

  const { data: outlets = [], isLoading: outletsLoading } = useQuery({
    queryKey: ['chain-outlets', id],
    queryFn: () => api.get(`/superadmin/chains/${id}/outlets`).then(r => r.data),
    staleTime: 30_000,
  });

  // Money rendering must wait for the chain's own region/currency so AU chains
  // never flash/persist ₹. Gate money + the table on the chain-detail query.
  const isLoading = chainLoading || outletsLoading;

  const sorted = [...outlets].sort((a, b) => b[sort] - a[sort]);

  const totalRevenue30d = outlets.reduce((s, o) => s + o.revenue_30d, 0);
  const totalOrders30d = outlets.reduce((s, o) => s + o.orders_30d, 0);
  const avgHealth = outlets.length > 0 ? Math.round(outlets.reduce((s, o) => s + o.health_score, 0) / outlets.length) : 0;
  const activeOutlets = outlets.filter(o => o.is_active).length;

  const isChainAU = chainData?.region === 'AU';
  const chainSym = isChainAU ? 'A$' : '₹';
  const fmt = (n) => {
    if (isChainAU) {
      if (n >= 1000000) return `A$${(n / 1000000).toFixed(1)}M`;
      if (n >= 1000) return `A$${(n / 1000).toFixed(1)}K`;
      return `A$${n}`;
    }
    return n >= 100000 ? `₹${(n / 100000).toFixed(1)}L` : n >= 1000 ? `₹${(n / 1000).toFixed(1)}K` : `₹${n}`;
  };
  const timeAgo = (dt) => {
    if (!dt) return 'Never';
    const diff = Date.now() - new Date(dt).getTime();
    const h = Math.floor(diff / 3600000);
    if (h < 1) return 'Just now';
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  };

  // Guard the failure path: never render AU money as ₹ (or stub TRIAL/Suspended
  // badges) when the chain-detail query fails. Show an explicit error + back button.
  if (chainError) {
    return (
      <div className="p-6 max-w-7xl mx-auto">
        <div className="flex flex-col items-center justify-center py-24 gap-3">
          <AlertCircle className="w-10 h-10" style={{ color: '#ef4444' }} />
          <p className="font-medium" style={{ color: 'var(--text-primary)' }}>Unable to load this chain</p>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>It may have been removed, or the request failed.</p>
          <button onClick={() => navigate('/super-admin')}
            className="mt-2 flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors hover:opacity-80"
            style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', color: 'var(--text-primary)' }}>
            <ArrowLeft className="w-4 h-4" /> Back to chains
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <button onClick={() => navigate('/super-admin')}
          className="p-2 rounded-lg transition-colors hover:opacity-80"
          style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', color: 'var(--text-primary)' }}>
          <ArrowLeft className="w-4 h-4" />
        </button>
        <div>
          <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
            {chainData?.name || 'Chain Detail'}
          </h1>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            Outlet performance dashboard • {outlets.length} outlets
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <span className="px-3 py-1 rounded-full text-xs font-semibold"
            style={{ background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--accent)' }}>
            {chainData?.plan || 'TRIAL'}
          </span>
          <span className="px-3 py-1 rounded-full text-xs font-semibold"
            style={{ background: chainData?.is_active ? 'color-mix(in srgb, #16a34a 12%, transparent)' : 'color-mix(in srgb, #ef4444 12%, transparent)', color: chainData?.is_active ? '#16a34a' : '#ef4444' }}>
            {chainData?.is_active ? 'Active' : 'Suspended'}
          </span>
        </div>
      </div>

      {/* Chain summary stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard icon={Store} label="Total Outlets" value={outlets.length} sub={`${activeOutlets} active`} color="var(--accent)" />
        <StatCard icon={DollarSign} label="Revenue (30d)" value={fmt(totalRevenue30d)} sub="Across all outlets" color="#16a34a" />
        <StatCard icon={ShoppingCart} label="Orders (30d)" value={totalOrders30d.toLocaleString()} sub={`Avg ${outlets.length ? Math.round(totalOrders30d / outlets.length) : 0}/outlet`} color="#f59e0b" />
        <StatCard icon={Activity} label="Avg Health Score" value={`${avgHealth}/100`} sub={SCORE_LABEL(avgHealth)} color={SCORE_COLOR(avgHealth)} />
      </div>


      {/* ── Tenant hub (Batch 5): subscription, users, features, audit, actions ── */}
      <div className="rounded-xl p-5 space-y-4" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
        <h2 className="font-semibold" style={{ color: 'var(--text-primary)' }}>Subscription &amp; usage</h2>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 text-sm" style={{ color: 'var(--text-primary)' }}>
          <div>Plan<br /><strong>{chainData?.plan || 'TRIAL'}</strong></div>
          <div>Status<br /><strong>{chainData?.subscription?.status || '—'}</strong></div>
          <div>Expires / trial ends<br /><strong>{(chainData?.subscription?.trial_ends_at || chainData?.subscription?.expires_at || '—')?.toString().slice(0, 10)}</strong></div>
          <div>Next billing<br /><strong>{chainData?.subscription?.next_billing_at?.slice(0, 10) || '—'}</strong></div>
          <div>Orders (30d)<br /><strong>{chainData?.usage?.orders_30d ?? '—'}</strong></div>
          <div>Active staff<br /><strong>{chainData?.usage?.active_staff ?? '—'}</strong></div>
          <div>Metered events (month)<br /><strong>{chainData?.usage?.metered_events_this_month ?? '—'}</strong></div>
          <div>Metered fees (month)<br /><strong>{chainData?.usage?.metered_fees_this_month ?? '—'}</strong></div>
        </div>
        {(chainData?.invoices || []).length > 0 && (
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead><tr>{['Invoice','Period','Total','Status','Paid'].map(h => <th key={h} className="text-left py-2 text-xs uppercase" style={{ color: 'var(--text-secondary)' }}>{h}</th>)}</tr></thead>
            <tbody>{chainData.invoices.map(inv => (
              <tr key={inv.id} style={{ borderTop: '1px solid var(--border)', color: 'var(--text-primary)' }}>
                <td className="py-2">{inv.invoice_number}</td><td>{inv.billing_period}</td>
                <td>{inv.currency} {inv.total}</td><td>{inv.status}</td><td>{inv.paid_at?.slice(0,10) || '—'}</td>
              </tr>))}</tbody>
          </table></div>
        )}
        <div className="flex flex-wrap gap-2 items-center">
          <input value={reason} onChange={e => setReason(e.target.value)}
            placeholder="Reason (required to suspend / impersonate — audit-logged)"
            className="flex-1 min-w-[240px] px-3 py-2 rounded-lg text-sm border outline-none"
            style={{ background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' }} />
          <select defaultValue={chainData?.plan || 'TRIAL'} aria-label="Assign plan"
            onChange={e => planMut.mutate(e.target.value)}
            className="px-3 py-2 rounded-lg text-sm border outline-none"
            style={{ background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}>
            {['TRIAL','STARTER','PRO','ENTERPRISE'].map(pl => <option key={pl} value={pl}>{pl}</option>)}
          </select>
          {chainData?.is_active
            ? <button disabled={reason.trim().length < 3 || statusMut.isPending} onClick={() => statusMut.mutate('suspend')}
                className="px-3 py-2 rounded-lg text-sm font-medium text-white disabled:opacity-50" style={{ background: '#ef4444' }}>Suspend</button>
            : <button disabled={statusMut.isPending} onClick={() => statusMut.mutate('activate')}
                className="px-3 py-2 rounded-lg text-sm font-medium text-white disabled:opacity-50" style={{ background: '#16a34a' }}>Activate</button>}
          <button disabled={reason.trim().length < 3 || impersonateMut.isPending} onClick={() => impersonateMut.mutate()}
            className="px-3 py-2 rounded-lg text-sm font-medium text-white disabled:opacity-50" style={{ background: 'var(--accent)' }}>
            Login as owner (15 min)
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl p-5" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
          <h2 className="font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>Users ({chainData?.users?.length || 0})</h2>
          {(chainData?.users || []).map(u => (
            <div key={u.id} className="flex justify-between py-2 text-sm" style={{ borderTop: '1px solid var(--border)', color: 'var(--text-primary)' }}>
              <span>{u.full_name}<span className="block text-xs" style={{ color: 'var(--text-secondary)' }}>{u.email}</span></span>
              <span className="text-xs">{u.user_roles?.find(r => r.is_primary)?.role?.name || u.user_roles?.[0]?.role?.name || '—'}{u.is_active ? '' : ' · inactive'}</span>
            </div>
          ))}
          {!(chainData?.users || []).length && <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>No users</p>}
        </div>
        <div className="rounded-xl p-5" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
          <h2 className="font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>Feature flags</h2>
          <div className="grid grid-cols-2 gap-2">
            {Object.entries(chainData?.features || {}).map(([key, value]) => (
              <label key={key} className="flex items-center justify-between gap-2 text-xs py-1" style={{ color: 'var(--text-primary)' }}>
                {key}
                <input type="checkbox" checked={!!value} disabled={featureMut.isPending}
                  onChange={e => featureMut.mutate({ key, value: e.target.checked })} />
              </label>
            ))}
          </div>
        </div>
      </div>

      <div className="rounded-xl p-5" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
        <h2 className="font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>Recent audit</h2>
        {(chainData?.audit_log || []).map(r => (
          <div key={r.id} className="flex justify-between py-2 text-sm" style={{ borderTop: '1px solid var(--border)', color: 'var(--text-primary)' }}>
            <span>{r.action}<span className="block text-xs" style={{ color: 'var(--text-secondary)' }}>{r.actor}</span></span>
            <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{r.created_at?.slice(0, 16).replace('T', ' ')}</span>
          </div>
        ))}
        {!(chainData?.audit_log || []).length && <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>No audit rows for this chain yet</p>}
      </div>

      {/* Sort + Table */}
      <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
        <div className="flex items-center justify-between px-5 py-4" style={{ borderBottom: '1px solid var(--border)' }}>
          <h2 className="font-semibold" style={{ color: 'var(--text-primary)' }}>Outlet Breakdown</h2>
          <select value={sort} onChange={e => setSort(e.target.value)}
            className="text-sm px-3 py-1.5 rounded-lg outline-none"
            style={{ background: 'var(--bg-primary)', border: '1px solid var(--border)', color: 'var(--text-primary)' }}>
            <option value="revenue_30d">Sort: Revenue</option>
            <option value="orders_30d">Sort: Orders</option>
            <option value="health_score">Sort: Health Score</option>
            <option value="orders_today">Sort: Today's Orders</option>
          </select>
        </div>

        {isLoading ? (
          <div className="flex items-center justify-center py-16">
            <div className="w-6 h-6 rounded-full border-2 animate-spin" style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }} />
          </div>
        ) : sorted.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 gap-2">
            <Store className="w-8 h-8" style={{ color: 'var(--text-secondary)' }} />
            <p style={{ color: 'var(--text-secondary)' }}>No outlets found for this chain</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border)' }}>
                  {['Outlet', 'Location', 'Orders Today', 'Revenue 30d', 'Orders 30d', 'Last Order', 'Menu Items', 'Health', 'Status'].map(h => (
                    <th key={h} className="text-left px-5 py-3 font-medium text-xs uppercase tracking-wide"
                      style={{ color: 'var(--text-secondary)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sorted.map((o, i) => (
                  <tr key={o.id} className="transition-colors hover:opacity-80"
                    style={{ borderBottom: i < sorted.length - 1 ? '1px solid var(--border)' : 'none' }}>
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-2">
                        <div className="w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold"
                          style={{ background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--accent)' }}>
                          {o.name.charAt(0)}
                        </div>
                        <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{o.name}</span>
                      </div>
                    </td>
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-1" style={{ color: 'var(--text-secondary)' }}>
                        <MapPin className="w-3 h-3 flex-shrink-0" />
                        <span className="text-xs">{o.city || '—'}</span>
                      </div>
                    </td>
                    <td className="px-5 py-3.5 font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {o.orders_today}
                      <span className="text-xs ml-1 font-normal" style={{ color: 'var(--text-secondary)' }}>
                        ({fmt(o.revenue_today)})
                      </span>
                    </td>
                    <td className="px-5 py-3.5 font-semibold" style={{ color: '#16a34a' }}>{fmt(o.revenue_30d)}</td>
                    <td className="px-5 py-3.5" style={{ color: 'var(--text-primary)' }}>{o.orders_30d}</td>
                    <td className="px-5 py-3.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                      <div className="flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        {timeAgo(o.last_order_at)}
                      </div>
                    </td>
                    <td className="px-5 py-3.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                      <div className="flex items-center gap-1">
                        <Package className="w-3 h-3" />
                        {o.menu_items_count}
                      </div>
                    </td>
                    <td className="px-5 py-3.5 w-32">
                      <HealthBar score={o.health_score} />
                    </td>
                    <td className="px-5 py-3.5">
                      {o.is_active ? (
                        <span className="flex items-center gap-1 text-xs font-medium" style={{ color: '#16a34a' }}>
                          <CheckCircle2 className="w-3.5 h-3.5" /> Active
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 text-xs font-medium" style={{ color: '#ef4444' }}>
                          <AlertCircle className="w-3.5 h-3.5" /> Inactive
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
