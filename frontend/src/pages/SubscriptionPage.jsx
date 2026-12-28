/**
 * SubscriptionPage — Owner's plan info, usage, upgrade options, invoice history
 * Route: /subscription
 */
import React, { useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { useSelector } from 'react-redux';
import api from '../lib/api';
import toast from 'react-hot-toast';
import { useCurrency } from '../hooks/useCurrency';
import {
  CreditCard, CheckCircle2, ArrowUp,
  Store, Users, Zap, Star, Crown, Building2,
  TrendingUp, Package, FileText, Activity, ExternalLink, Gauge, AlertTriangle
} from 'lucide-react';

const INVOICE_STATUS_STYLE = {
  paid:    { bg: 'rgba(34,197,94,0.12)',  color: '#4ade80', label: 'Paid' },
  issued:  { bg: 'rgba(245,158,11,0.12)', color: '#f59e0b', label: 'Due' },
  overdue: { bg: 'rgba(239,68,68,0.14)',  color: '#f87171', label: 'Overdue' },
  draft:   { bg: 'rgba(148,163,184,0.14)',color: '#94a3b8', label: 'Draft' },
  void:    { bg: 'rgba(148,163,184,0.14)',color: '#94a3b8', label: 'Void' },
};

const PLAN_ICONS = { TRIAL: Zap, STARTER: Star, PRO: Crown, ENTERPRISE: Building2 };
const PLAN_COLORS = { TRIAL: '#64748b', STARTER: '#3b82f6', PRO: '#8b5cf6', ENTERPRISE: '#16a34a' };

function timeAgo(dt) {
  if (!dt) return '—';
  const diff = Date.now() - new Date(dt).getTime();
  const d = Math.floor(diff / 86400000);
  if (d < 1) return 'Today';
  if (d < 30) return `${d} days ago`;
  return `${Math.floor(d / 30)} months ago`;
}

export default function SubscriptionPage() {
  const { user } = useSelector(s => s.auth);
  const { format, symbol, locale } = useCurrency();
  const headOfficeId = user?.head_office_id;

  const { data: sub, isLoading } = useQuery({
    queryKey: ['subscription', headOfficeId],
    queryFn: () => api.get('/ho/my-subscription').then(r => r.data),
    enabled: true,
    staleTime: 60_000,
  });

  // Usage-based billing (Phase 4): current-period meter + real invoices.
  const { data: usage } = useQuery({
    queryKey: ['billing-usage', headOfficeId],
    queryFn: () => api.get('/billing/me/usage').then(r => r.data?.data),
    staleTime: 60_000,
  });

  const { data: billingInvoices, refetch: refetchInvoices } = useQuery({
    queryKey: ['billing-invoices', headOfficeId],
    queryFn: () => api.get('/billing/me/invoices').then(r => r.data?.data || []),
    staleTime: 60_000,
  });

  const payMutation = useMutation({
    mutationFn: (invoiceId) => api.post(`/billing/me/invoices/${invoiceId}/pay`).then(r => r.data?.data),
    onSuccess: (res) => {
      const url = res?.payment_link_url || '';
      // Backend issues a mock link (rzp.io/i/mock/...) when Razorpay keys are
      // not configured — never present that as a real payment page.
      if (res?.mock || /\/mock\//.test(url) || String(res?.razorpay_order_id || '').includes('mock')) {
        toast.error('Online payment is not configured yet (mock payment link). Please contact support to pay this invoice.', { duration: 6000 });
      } else if (url) {
        window.open(url, '_blank', 'noopener');
        toast.success('Payment link opened in a new tab');
      } else {
        toast.error('No payment link was returned. Please contact support to pay this invoice.');
      }
      refetchInvoices();
    },
    onError: (err) => toast.error(err?.response?.data?.message || 'Could not start payment'),
  });

  const PlanIcon = PLAN_ICONS[sub?.plan] || Zap;
  const planColor = PLAN_COLORS[sub?.plan] || '#64748b';

  const outletPct = sub ? Math.min(100, (sub.outlets_used / (sub.plan_limits?.outlets || 1)) * 100) : 0;
  const staffPct  = sub ? Math.min(100, (sub.staff_used  / (sub.plan_limits?.staff  || 1)) * 100) : 0;

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>Subscription & Billing</h1>
        <p className="text-sm mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          Manage your MS-RM plan and billing history
        </p>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-24">
          <div className="w-8 h-8 rounded-full border-2 border-t-transparent animate-spin" style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }} />
        </div>
      ) : !sub ? (
        <div className="flex flex-col items-center py-16 gap-3">
          <Package className="w-10 h-10" style={{ color: 'var(--text-secondary)' }} />
          <p style={{ color: 'var(--text-primary)' }}>Unable to load subscription data</p>
        </div>
      ) : (
        <>
          {/* Current Plan Card */}
          <div className="rounded-2xl p-6 flex items-start justify-between gap-4"
            style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
            <div className="flex items-start gap-4 min-w-0">
              <div className="w-12 h-12 rounded-xl flex items-center justify-center shrink-0"
                style={{ background: `${planColor}1A` }}>
                <PlanIcon className="w-6 h-6" style={{ color: planColor }} />
              </div>
              <div className="min-w-0">
                <span className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                  Current Plan
                </span>
                <h2 className="text-2xl font-bold mt-0.5" style={{ color: 'var(--text-primary)' }}>{sub.plan}</h2>
                <p className="text-sm mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  {sub.plan_price === 0 ? 'Free' : `${format(sub.plan_price)}/month`}
                </p>
              </div>
            </div>
            <div className="text-right shrink-0">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
                style={{
                  background: sub.is_active ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.12)',
                  color: sub.is_active ? '#16a34a' : '#ef4444',
                }}>
                {sub.is_active ? <CheckCircle2 className="w-3 h-3" /> : null}
                {sub.is_active ? 'Active' : 'Inactive'}
              </span>
              <p className="text-xs mt-2" style={{ color: 'var(--text-secondary)' }}>
                Member since {new Date(sub.member_since).toLocaleDateString(locale, { month: 'short', year: 'numeric' })}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-6">
            {/* Usage */}
            <div className="rounded-xl p-5 space-y-4"
              style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
              <h3 className="font-semibold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
                <TrendingUp className="w-4 h-4" style={{ color: 'var(--accent)' }} /> Usage
              </h3>
              {[
                { label: 'Outlets',     used: sub.outlets_used, max: sub.plan_limits?.outlets, pct: outletPct, icon: Store, color: 'var(--accent)' },
                { label: 'Staff Users', used: sub.staff_used,   max: sub.plan_limits?.staff,   pct: staffPct,  icon: Users, color: 'var(--accent)' },
              ].map(u => (
                <div key={u.label}>
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-1.5">
                      <u.icon className="w-3.5 h-3.5" style={{ color: u.color }} />
                      <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>{u.label}</span>
                    </div>
                    <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{u.used} / {u.max}</span>
                  </div>
                  <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--bg-primary)' }}>
                    <div className="h-full rounded-full transition-all"
                      style={{ width: `${u.pct}%`, background: u.pct > 90 ? '#ef4444' : u.color }} />
                  </div>
                  {u.pct > 80 && (
                    <p className="text-xs mt-1 flex items-center gap-1" style={{ color: '#f59e0b' }}>
                      <AlertTriangle className="w-3 h-3" /> Approaching limit — consider upgrading
                    </p>
                  )}
                </div>
              ))}

              <div>
                <p className="text-xs font-medium mb-2" style={{ color: 'var(--text-secondary)' }}>Included Features</p>
                <div className="flex flex-wrap gap-1.5">
                  {(sub.plan_limits?.features || []).map(f => (
                    <span key={f} className="text-xs px-2 py-0.5 rounded-full"
                      style={{ background: `${planColor}15`, color: planColor }}>
                      {f === 'all' ? 'All Features' : f.replace(/_/g, ' ')}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Upgrade Options */}
            <div className="space-y-3">
              <h3 className="font-semibold" style={{ color: 'var(--text-primary)' }}>Upgrade Plan</h3>
              {(sub.next_plans || []).map(np => {
                const NPIcon = PLAN_ICONS[np.plan] || Star;
                return (
                  <div key={np.plan} className="rounded-xl p-4 cursor-pointer transition-colors hover:bg-white/[0.03]"
                    onClick={() => toast('Contact support@madsundigital.com to upgrade your plan')}
                    style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-lg flex items-center justify-center"
                          style={{ background: 'color-mix(in srgb, var(--accent) 12%, transparent)' }}>
                          <NPIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                        </div>
                        <div>
                          <p className="font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>{np.plan}</p>
                          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                            {np.limits?.outlets} outlets · {np.limits?.staff} staff
                          </p>
                        </div>
                      </div>
                      <div className="text-right">
                        <p className="font-bold text-sm" style={{ color: 'var(--text-primary)' }}>{format(np.price)}/mo</p>
                        <div className="flex items-center gap-1 mt-1">
                          <ArrowUp className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                          <span className="text-xs" style={{ color: 'var(--accent)' }}>Upgrade</span>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
              {(!sub.next_plans || sub.next_plans.length === 0) && (
                <div className="rounded-xl p-4 text-center" style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
                  <Crown className="w-8 h-8 mx-auto mb-2" style={{ color: 'var(--accent)' }} />
                  <p className="font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>You're on the highest plan!</p>
                  <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>Enterprise — all features unlocked</p>
                </div>
              )}
              <p className="text-xs text-center" style={{ color: 'var(--text-secondary)' }}>
                Contact support@madsundigital.com to upgrade
              </p>
            </div>
          </div>

          {/* Metered Usage — current billing period (Phase 4 usage-based billing) */}
          {usage && (
            <div className="rounded-xl p-5 space-y-4"
              style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
              <div className="flex items-center justify-between">
                <h3 className="font-semibold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
                  <Gauge className="w-4 h-4" style={{ color: 'var(--accent)' }} /> Usage This Month
                  <span className="text-xs font-normal" style={{ color: 'var(--text-secondary)' }}>({usage.period})</span>
                </h3>
                {usage.plan && (
                  <span className="text-xs px-2 py-0.5 rounded-full"
                    style={{ background: 'rgba(99,102,241,0.12)', color: '#a5b4fc' }}>
                    {usage.plan.name}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {[
                  { label: 'Transactions', value: usage.txn_count, icon: Activity, color: '#6366f1' },
                  { label: 'Free Left', value: usage.free_remaining, icon: CheckCircle2, color: '#22c55e' },
                  { label: 'Gross Volume', value: `${usage.currency === 'AUD' ? 'A$' : '₹'}${Number(usage.gross_volume).toLocaleString()}`, icon: TrendingUp, color: '#a78bfa' },
                  { label: 'Est. Bill (incl. tax)', value: `${usage.currency === 'AUD' ? 'A$' : '₹'}${Number(usage.estimated_total).toLocaleString()}`, icon: CreditCard, color: '#f59e0b' },
                ].map(m => (
                  <div key={m.label} className="rounded-lg p-3" style={{ background: 'var(--bg-primary)' }}>
                    <div className="flex items-center gap-1.5 mb-1">
                      <m.icon className="w-3.5 h-3.5" style={{ color: m.color }} />
                      <span className="text-[11px] uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>{m.label}</span>
                    </div>
                    <p className="text-xl font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>{m.value}</p>
                  </div>
                ))}
              </div>

              {usage.by_channel?.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>By channel</p>
                  {usage.by_channel.map(c => (
                    <div key={c.channel} className="flex items-center justify-between text-sm px-3 py-2 rounded-lg"
                      style={{ background: 'var(--bg-primary)' }}>
                      <span className="capitalize" style={{ color: 'var(--text-primary)' }}>{c.channel.replace(/_/g, ' ')}</span>
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {c.count} txns · {usage.currency === 'AUD' ? 'A$' : '₹'}{Number(c.fee).toLocaleString()} fee
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                Estimate only — the final invoice is issued at month end and may include the monthly minimum.
              </p>
            </div>
          )}

          {/* Invoice History — real usage-based invoices when available */}
          {billingInvoices && billingInvoices.length > 0 ? (
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
              <div className="px-5 py-4 flex items-center justify-between" style={{ borderBottom: '1px solid var(--border)' }}>
                <h3 className="font-semibold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
                  <FileText className="w-4 h-4" style={{ color: 'var(--accent)' }} /> Invoices
                </h3>
              </div>
              <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {billingInvoices.map(inv => {
                  const st = INVOICE_STATUS_STYLE[inv.status] || INVOICE_STATUS_STYLE.draft;
                  const cur = inv.currency === 'AUD' ? 'A$' : '₹';
                  const payable = ['issued', 'overdue', 'draft'].includes(inv.status);
                  return (
                    <div key={inv.id} className="px-5 py-3.5 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                          style={{ background: 'rgba(99,102,241,0.1)' }}>
                          <FileText className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                            {inv.invoice_number}
                          </p>
                          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                            {inv.billing_period} · {inv.txn_count} txns
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-xs font-semibold px-2 py-0.5 rounded-full"
                          style={{ background: st.bg, color: st.color }}>{st.label}</span>
                        <p className="font-semibold text-sm tabular-nums" style={{ color: 'var(--text-primary)' }}>
                          {cur}{Number(inv.total).toLocaleString()}
                        </p>
                        {payable && (
                          <button
                            onClick={() => payMutation.mutate(inv.id)}
                            disabled={payMutation.isPending}
                            className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg transition-colors disabled:opacity-50"
                            style={{ background: 'var(--accent)', color: '#fff' }}>
                            <ExternalLink className="w-3 h-3" /> Pay
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
          <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--border)', background: 'var(--bg-secondary)' }}>
            <div className="px-5 py-4 flex items-center justify-between" style={{ borderBottom: '1px solid var(--border)' }}>
              <h3 className="font-semibold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
                <FileText className="w-4 h-4" style={{ color: 'var(--accent)' }} /> Invoice History
              </h3>
            </div>
            {!sub.invoices || sub.invoices.length === 0 ? (
              <div className="flex flex-col items-center py-10 gap-2">
                <FileText className="w-8 h-8" style={{ color: 'var(--text-secondary)' }} />
                <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>No invoices yet</p>
              </div>
            ) : (
              <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {sub.invoices.map(inv => (
                  <div key={inv.id} className="px-5 py-3.5 flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-lg flex items-center justify-center"
                        style={{ background: 'rgba(99,102,241,0.1)' }}>
                        <FileText className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                      </div>
                      <div>
                        <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                          {inv.invoice_number || inv.id?.slice(0, 8).toUpperCase()}
                        </p>
                        <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                          {new Date(inv.created_at || inv.invoice_date).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-4">
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full"
                        style={{
                          background: inv.status === 'PAID' ? 'rgba(34,197,94,0.12)' : 'rgba(245,158,11,0.12)',
                          color: inv.status === 'PAID' ? '#4ade80' : '#f59e0b',
                        }}>
                        {inv.status}
                      </span>
                      <p className="font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>
                        {format(inv.amount || inv.total_amount || 0)}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          )}
        </>
      )}
    </div>
  );
}
