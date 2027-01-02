import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, CreditCard, X } from 'lucide-react';
import useBranding from '../../hooks/useBranding';
import api from '../../lib/api';

/**
 * DunningBanner — trial-expiry / past-due / suspended banner.
 * Source of truth is GET /billing/me/subscription (owner/manager only);
 * falls back to user.expires_at for roles that cannot read billing.
 */
export default function DunningBanner({ user }) {
  const { branding } = useBranding();
  const [visible, setVisible] = useState(true);
  const canReadBilling = ['owner', 'manager'].includes(user?.role);

  const { data } = useQuery({
    queryKey: ['billing-subscription', user?.head_office_id],
    queryFn: () => api.get('/billing/me/subscription').then(r => r.data ?? null),
    enabled: canReadBilling,
    staleTime: 5 * 60_000,
    retry: false,
  });

  if (!visible || !user) return null;
  const sub = data?.subscription;

  let message = null;
  let severe = false;
  let cta = 'Upgrade Plan';

  if (sub?.status === 'suspended') {
    severe = true; cta = 'Pay Now';
    message = 'SUBSCRIPTION SUSPENDED — payment is overdue. Pay the outstanding invoice to restore full access.';
  } else if (sub?.status === 'past_due' || sub?.status === 'grace') {
    cta = 'Pay Now';
    const grace = sub.grace_until
      ? ` Please pay by ${new Date(sub.grace_until).toLocaleDateString()} to avoid suspension.`
      : ' Please pay the outstanding invoice.';
    message = `Payment past due.${grace}`;
  } else {
    const expiry = sub?.trial_ends_at || sub?.expires_at || user?.expires_at;
    if (!expiry) return null;
    const diffDays = Math.ceil((new Date(expiry) - new Date()) / (1000 * 60 * 60 * 24));
    if (diffDays > 7) return null;
    const isTrial = sub?.status === 'trial' || !sub;
    if (diffDays <= 0) {
      severe = true; cta = 'Pay Now';
      message = isTrial
        ? 'Your trial has ended. Upgrade now to keep taking orders.'
        : 'SUBSCRIPTION EXPIRED! Please renew immediately to continue sales.';
    } else {
      message = isTrial
        ? `Your trial expires in ${diffDays} day${diffDays === 1 ? '' : 's'}. Upgrade now to keep using ${branding.platform_name}.`
        : `Your subscription expires in ${diffDays} day${diffDays === 1 ? '' : 's'}. Renew now to avoid interruption.`;
    }
  }

  return (
    <div role="alert" className={`sticky top-0 z-[99] w-full px-6 py-2 flex items-center justify-between text-white shadow-lg animate-slide-down ${severe ? 'bg-red-600' : 'bg-amber-500'}`}>
      <div className="flex items-center gap-3">
        <div className="bg-white/20 p-1.5 rounded-lg">
          <AlertCircle size={18} aria-hidden="true" />
        </div>
        <p className="text-sm font-bold">{message}</p>
      </div>
      <div className="flex items-center gap-4">
        <Link
          to="/settings/billing"
          className="bg-white text-slate-900 px-4 py-1.5 rounded-lg text-xs font-black uppercase hover:bg-slate-100 transition flex items-center gap-2"
        >
          <CreditCard size={14} aria-hidden="true" /> {cta}
        </Link>
        <button type="button" aria-label="Dismiss billing banner" onClick={() => setVisible(false)} className="hover:bg-black/10 p-1 rounded-md transition text-white/80">
          <X size={18} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
