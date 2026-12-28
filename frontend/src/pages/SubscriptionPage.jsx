/**
 * SubscriptionPage — Owner's plan info, usage, upgrade options, invoice history
 * Route: /subscription
 */
import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useSelector } from 'react-redux';
import api from '../lib/api';
import { errorMessage } from '../lib/errorMessage';
import { openRazorpayCheckout } from '../lib/razorpayCheckout';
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

  const queryClient = useQueryClient();
  const [upgradingPlan, setUpgradingPlan] = useState(null);
  const [notConfiguredInvoice, setNotConfiguredInvoice] = useState(null);
  const isOwner = user?.role === 'owner';

  // Real SaaS subscription (status/trial/dunning) + purchasable plans (Batch 2 APIs).
  const { data: billingSub } = useQuery({
    queryKey: ['billing-subscription', headOfficeId],
    queryFn: () => api.get('/billing/me/subscription').then(r => r.data?.data),
    staleTime: 60_000,
  });
  const { data: upgradePlans, isLoading: plansLoading, isError: plansError } = useQuery({
    queryKey: ['billing-plans', headOfficeId],
    queryFn: () => api.get('/billing/me/plans').then(r => r.data?.data || []),
    staleTime: 60_000,
  });

  const refreshBilling = () => {
    queryClient.invalidateQueries({ queryKey: ['subscription'] });
    queryClient.invalidateQueries({ queryKey: ['billing-subscription'] });
    queryClient.invalidateQueries({ queryKey: ['billing-plans'] });
    queryClient.invalidateQueries({ queryKey: ['billing-invoices'] });
    queryClient.invalidateQueries({ queryKey: ['billing-usage'] });
  };

  // Trial -> paid upgrade: server derives the amount from the plan and creates
  // the Razorpay order; we only open checkout and verify the callback.
  const handleUpgrade = async (plan) => {
    if (!isOwner) { toast.error('Only the account owner can upgrade the plan.'); return; }
    setUpgradingPlan(plan.code);
    setNotConfiguredInvoice(null);
    try {
      const res = await api.post('/billing/me/upgrade', { plan_code: plan.code }).then(r => r.data?.data);
      const opened = await openRazorpayCheckout({
        keyId: res.key_id,
        orderId: res.razorpay_order_id,
        amount: res.amount,
        currency: res.currency,
        name: 'MSRM',
        description: `${plan.name} plan — monthly subscription`,
        prefill: { name: user?.full_name || '', email: user?.email || '', contact: user?.phone || '' },
        onSuccess: async (response) => {
          try {
            await api.post('/billing/me/upgrade/verify', {
              invoice_id: res.invoice.id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            });
            toast.success(`Plan upgraded to ${plan.name}. Thank you!`);
            refreshBilling();
          } catch (err) {
            toast.error(errorMessage(err, 'Payment verification failed — if money was deducted, contact support with your payment id.'), { duration: 8000 });
            refreshBilling();
          } finally { setUpgradingPlan(null); }
        },
        onDismiss: () => { setUpgradingPlan(null); toast('Checkout closed — no payment was taken.'); },
        onFailure: (e) => { setUpgradingPlan(null); toast.error(e?.description || 'Payment failed — no plan change was made.'); },
      });
      if (!opened) {
        setUpgradingPlan(null);
        toast.error('Could not load the Razorpay checkout. Check your connection and try again.');
      }
    } catch (err) {
      setUpgradingPlan(null);
      if (err?.response?.status === 503 && err?.response?.data?.code === 'PAYMENT_NOT_CONFIGURED') {
        // Honest not-configured state: invoice exists, no checkout was faked.
        setNotConfiguredInvoice(err.response.data.data?.invoice || null);
        toast.error('Online payment is not configured on this server yet — your upgrade invoice was created for manual payment.', { duration: 8000 });
        refreshBilling();
      } else {
        toast.error(errorMessage(err, 'Could not start the upgrade checkout.'));
      }
    }
  };

  const downloadInvoicePdf = async (inv) => {
    try {
      const res = await api.get(`/billing/me/invoices/${inv.id}/invoice.pdf`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url; a.download = `${inv.invoice_number || 'invoice'}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not download the invoice PDF.'));
    }
  };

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
    onError: (err) => toast.error(errorMessage(err, 'Could not start payment')),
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
          Manage your MSRM plan and billing history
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
                <h2 className="text-2xl font-bold mt-0.5" style={{ color: 'var(--text-primary)' }}>{typeof sub.plan === 'object' ? (sub.plan?.name || sub.plan?.code || '—') : sub.plan}</h2>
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

          {/* Trial / dunning status from the real subscription record */}
          {(() => {
            const bs = billingSub?.subscription;
            if (!bs) return null;
            const overdue = (billingInvoices || []).filter(i => i.status === 'overdue');
            const fmtDate = (d) => d ? new Date(d).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }) : null;
            if (bs.status === 'suspended') return (
              <div role="alert" className="rounded-xl p-4 text-sm font-medium" style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.4)', color: 'var(--text-primary)' }}>
                Your subscription is suspended because payment is overdue. Pay the outstanding invoice below to restore full access — reading your data stays available.
              </div>);
            if (bs.status === 'past_due' || bs.status === 'grace' || overdue.length > 0) return (
              <div role="alert" className="rounded-xl p-4 text-sm font-medium" style={{ background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.4)', color: 'var(--text-primary)' }}>
                Payment is past due{overdue.length ? ` (${overdue.length} overdue invoice${overdue.length > 1 ? 's' : ''})` : ''}.
                {bs.grace_until ? ` Please pay by ${fmtDate(bs.grace_until)} to avoid suspension.` : ' Please pay the outstanding invoice below.'}
              </div>);
            if (bs.status === 'trial') return (
              <div role="status" className="rounded-xl p-4 text-sm" style={{ background: 'rgba(99,102,241,0.10)', border: '1px solid rgba(99,102,241,0.35)', color: 'var(--text-primary)' }}>
                You are on a free trial{bs.trial_ends_at ? <> ending <strong>{fmtDate(bs.trial_ends_at)}</strong></> : ''}. Upgrade below to keep everything running after the trial.
              </div>);
            if (bs.status === 'active' && bs.expires_at) return (
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>Current period ends {fmtDate(bs.expires_at)}.</p>);
            return null;
          })()}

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

            {/* Upgrade Options — real purchasable plans (GET /billing/me/plans) */}
            <div className="space-y-3">
              <h3 className="font-semibold" style={{ color: 'var(--text-primary)' }}>Upgrade Plan</h3>
              {notConfiguredInvoice && (
                <div role="alert" className="rounded-xl p-4 text-sm" style={{ background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.4)', color: 'var(--text-primary)' }}>
                  Online payment is not configured on this server yet, so checkout could not open.
                  Your upgrade invoice <strong>{notConfiguredInvoice.invoice_number}</strong> ({notConfiguredInvoice.currency} {Number(notConfiguredInvoice.total).toLocaleString()}) has been created — contact support to pay it manually and your plan will be activated.
                </div>
              )}
              {plansLoading ? (
                <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Loading plans…</p>
              ) : plansError ? (
                <div className="rounded-xl p-4 text-sm" style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}>
                  Could not load upgrade plans right now. Please refresh, or contact support to upgrade.
                </div>
              ) : (upgradePlans || []).length === 0 ? (
                <div className="rounded-xl p-4 text-center" style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
                  <Crown className="w-8 h-8 mx-auto mb-2" style={{ color: 'var(--accent)' }} />
                  <p className="font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>No paid plans available online yet</p>
                  <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>Contact support to upgrade your plan.</p>
                </div>
              ) : (upgradePlans || []).map(plan => {
                const price = plan.price || {};
                const cur = price.currency === 'AUD' ? 'A$' : '₹';
                const isCurrent = billingSub?.plan?.code === plan.code && billingSub?.subscription?.status === 'active';
                const busy = upgradingPlan === plan.code;
                return (
                  <div key={plan.code} className="rounded-xl p-4"
                    style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>{plan.name}</p>
                        <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                          {[plan.max_outlets ? `${plan.max_outlets} outlets` : null,
                            plan.max_users ? `${plan.max_users} staff` : null,
                            plan.max_tables ? `${plan.max_tables} tables` : null].filter(Boolean).join(' · ') || 'See plan details'}
                        </p>
                        {plan.description && <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>{plan.description}</p>}
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-bold text-sm" style={{ color: 'var(--text-primary)' }}>{cur}{Number(price.total || 0).toLocaleString()}/mo</p>
                        <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          {cur}{Number(price.subtotal || 0).toLocaleString()} + {price.taxPercent || 0}% {plan.tax_label || 'tax'}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={isCurrent ? `${plan.name} is your current plan` : `Upgrade to ${plan.name} for ${cur}${Number(price.total || 0).toLocaleString()} per month`}
                      disabled={isCurrent || busy || !isOwner}
                      onClick={() => handleUpgrade(plan)}
                      className="mt-3 w-full inline-flex items-center justify-center gap-1.5 text-sm font-semibold px-3 py-2 rounded-lg disabled:opacity-50"
                      style={{ background: 'var(--accent)', color: '#fff' }}>
                      <ArrowUp className="w-4 h-4" />
                      {isCurrent ? 'Current plan' : busy ? 'Opening checkout…' : 'Upgrade & pay'}
                    </button>
                  </div>
                );
              })}
              {!isOwner && (upgradePlans || []).length > 0 && (
                <p className="text-xs text-center" style={{ color: 'var(--text-secondary)' }}>
                  Only the account owner can upgrade the plan.
                </p>
              )}
              <p className="text-xs text-center" style={{ color: 'var(--text-secondary)' }}>
                Amount is confirmed by the server at checkout. Need help? Contact support.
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
                        <button
                          type="button"
                          aria-label={`Download invoice ${inv.invoice_number} as PDF`}
                          onClick={() => downloadInvoicePdf(inv)}
                          className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg"
                          style={{ background: 'var(--bg-primary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}>
                          <FileText className="w-3 h-3" /> PDF
                        </button>
                        {payable && (
                          <button
                            type="button"
                            aria-label={`Pay invoice ${inv.invoice_number}`}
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
