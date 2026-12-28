import React, { useState, useEffect, useCallback, useRef } from 'react';
import { CheckCircle2, Clock, Printer, CreditCard, AlertTriangle } from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_URL || '';

/**
 * Guest order status + bill + pay-at-table page.
 * Reached via /order-status?token=<signed guest token> from the QR order
 * confirmation. No login: the token scopes access to this one order.
 * Polls status every 15s until the order is paid/completed/cancelled.
 */
const GuestOrderStatus = () => {
  const token = new URLSearchParams(window.location.search).get('token');
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [payState, setPayState] = useState('idle'); // idle|starting|verifying|not_configured|failed|paid
  const [payMessage, setPayMessage] = useState('');
  const pollRef = useRef(null);

  const fetchStatus = useCallback(async () => {
    if (!token) {
      setError('This order link is incomplete. Please use the link from your order confirmation, or ask staff for help.');
      return null;
    }
    try {
      const res = await fetch(`${API_BASE}/api/online-orders/guest/${encodeURIComponent(token)}`);
      const data = await res.json();
      if (data.success) {
        setView(data.data);
        setError(null);
        return data.data;
      }
      setError(data.message || 'Could not load your order. Please ask staff for help.');
    } catch (err) {
      setError('Could not reach the restaurant system. Check your connection and refresh, or ask staff.');
    }
    return null;
  }, [token]);

  useEffect(() => {
    fetchStatus();
    pollRef.current = setInterval(async () => {
      const v = await fetchStatus();
      if (v && (v.is_paid || ['completed', 'cancelled', 'voided'].includes(v.status))) {
        clearInterval(pollRef.current);
      }
    }, 15000);
    return () => clearInterval(pollRef.current);
  }, [fetchStatus]);

  const loadRazorpayScript = () => new Promise((resolve) => {
    if (window.Razorpay) return resolve(true);
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });

  const payAtTable = async () => {
    setPayState('starting');
    setPayMessage('');
    try {
      // Server derives the amount from the bill; we send no amount.
      const res = await fetch(`${API_BASE}/api/online-orders/guest/${encodeURIComponent(token)}/pay`, { method: 'POST' });
      const data = await res.json();
      if (!data.success) {
        if (res.status === 503) {
          setPayState('not_configured');
          setPayMessage('Online payment is not set up at this restaurant yet. Please pay at the counter / with staff.');
        } else {
          setPayState('failed');
          setPayMessage(data.message || 'Payment could not be started. Please pay with staff.');
        }
        return;
      }
      const order = data.data;
      if (!(await loadRazorpayScript())) {
        setPayState('failed');
        setPayMessage('Payment page could not load. Please pay at the counter / with staff.');
        return;
      }
      const rzp = new window.Razorpay({
        key: order.key,
        amount: order.amount,
        currency: order.currency || 'INR',
        order_id: order.id,
        name: view?.outlet?.name || 'Restaurant',
        description: `Order ${order.order_number}`,
        prefill: order.prefill || {},
        handler: async (response) => {
          setPayState('verifying');
          try {
            const vRes = await fetch(`${API_BASE}/api/online-orders/guest/${encodeURIComponent(token)}/pay/verify`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              }),
            });
            const vData = await vRes.json();
            if (vData.success) {
              setPayState('paid');
              setPayMessage('Payment successful — bill paid. Thank you!');
              fetchStatus();
            } else {
              setPayState('failed');
              setPayMessage(vData.message || 'Payment verification failed. If money was deducted, please show staff this screen.');
            }
          } catch (err) {
            setPayState('failed');
            setPayMessage('Payment verification could not complete. If money was deducted, please show staff this screen.');
          }
        },
        modal: {
          ondismiss: () => {
            setPayState('idle');
            setPayMessage('Payment cancelled — your bill is still due. You can pay here or with staff.');
          },
        },
      });
      rzp.open();
      setPayState('idle');
    } catch (err) {
      setPayState('failed');
      setPayMessage('Payment could not be started. Please pay at the counter / with staff.');
    }
  };

  if (error && !view) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center p-6 text-center">
        <AlertTriangle size={56} className="mb-4 text-amber-500" />
        <h2 className="text-xl font-bold">Order link problem</h2>
        <p className="mt-2 text-gray-600">{error}</p>
      </div>
    );
  }
  if (!view) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="h-12 w-12 animate-spin rounded-full border-4 border-primary-500 border-t-transparent shadow-xl"></div>
      </div>
    );
  }

  const money = (v) => `₹${Number(v || 0).toFixed(2)}`;

  return (
    <div className="mx-auto min-h-screen max-w-md p-4 pb-16">
      <header className="py-4 text-center">
        <h1 className="text-2xl font-extrabold text-gray-900">{view.outlet?.name || 'Your order'}</h1>
        {view.outlet?.address && <p className="text-sm text-gray-500">{view.outlet.address}</p>}
        <p className="mt-1 text-sm text-gray-500">
          Order {view.order_number}{view.table_number ? ` · Table ${view.table_number}` : ''}
        </p>
      </header>

      {/* Status timeline */}
      <section className="rounded-3xl bg-white p-5 shadow-sm border border-gray-100">
        <h2 className="mb-4 font-bold text-gray-900">{view.status_label}</h2>
        <ol className="space-y-3">
          {view.timeline.map((step) => (
            <li key={step.status} className="flex items-center gap-3">
              {step.state === 'done' ? (
                <CheckCircle2 size={22} className="text-green-600" />
              ) : step.state === 'current' ? (
                <Clock size={22} className="text-orange-500" />
              ) : (
                <span className="inline-block h-[22px] w-[22px] rounded-full border-2 border-gray-200" />
              )}
              <span className={step.state === 'upcoming' ? 'text-gray-400' : 'font-medium text-gray-800'}>
                {step.label}
              </span>
              {step.at && (
                <span className="ml-auto text-xs text-gray-400">
                  {new Date(step.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              )}
            </li>
          ))}
        </ol>
      </section>

      {/* Bill (printable) */}
      <section id="guest-bill" className="mt-4 rounded-3xl bg-white p-5 shadow-sm border border-gray-100">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-bold text-gray-900">Bill{view.invoice_number ? ` · ${view.invoice_number}` : ''}</h2>
          <button
            onClick={() => window.print()}
            className="flex items-center gap-1 rounded-full border border-gray-200 px-3 py-1 text-sm text-gray-600 print:hidden"
          >
            <Printer size={14} /> Print / Save
          </button>
        </div>
        {view.outlet?.gstin && <p className="mb-2 text-xs text-gray-400">GSTIN: {view.outlet.gstin}</p>}
        <div className="space-y-2 text-sm">
          {view.items.map((item, idx) => (
            <div key={idx} className="flex justify-between">
              <span className="text-gray-700">
                {item.quantity} × {item.name}{item.variant_name ? ` (${item.variant_name})` : ''}
                {item.addons?.map((a, j) => (
                  <span key={j} className="block pl-4 text-xs text-gray-400">+ {a.quantity} × {a.name}</span>
                ))}
              </span>
              <span className="font-medium">{money(item.item_total)}</span>
            </div>
          ))}
        </div>
        <div className="mt-3 space-y-1 border-t border-dashed border-gray-200 pt-3 text-sm text-gray-600">
          <div className="flex justify-between"><span>Subtotal</span><span>{money(view.bill.subtotal)}</span></div>
          {view.bill.discount_amount > 0 && (
            <div className="flex justify-between"><span>Discount</span><span>−{money(view.bill.discount_amount)}</span></div>
          )}
          {view.bill.cgst > 0 && <div className="flex justify-between"><span>CGST</span><span>{money(view.bill.cgst)}</span></div>}
          {view.bill.sgst > 0 && <div className="flex justify-between"><span>SGST</span><span>{money(view.bill.sgst)}</span></div>}
          {view.bill.igst > 0 && <div className="flex justify-between"><span>IGST</span><span>{money(view.bill.igst)}</span></div>}
          {view.bill.round_off !== 0 && (
            <div className="flex justify-between"><span>Round off</span><span>{money(view.bill.round_off)}</span></div>
          )}
          <div className="flex justify-between text-base font-bold text-gray-900">
            <span>Total</span><span>{money(view.bill.grand_total)}</span>
          </div>
          {view.amount_paid > 0 && (
            <div className="flex justify-between"><span>Paid</span><span>{money(view.amount_paid)}</span></div>
          )}
          {!view.is_paid && view.amount_due > 0 && (
            <div className="flex justify-between font-bold text-orange-600">
              <span>Due</span><span>{money(view.amount_due)}</span>
            </div>
          )}
          {view.is_paid && <p className="pt-1 font-bold text-green-600">Paid ✓ Thank you!</p>}
        </div>
        {view.outlet?.bill_footer && <p className="mt-3 text-center text-xs text-gray-400">{view.outlet.bill_footer}</p>}
      </section>

      {/* Pay at table */}
      {!view.is_paid && view.amount_due > 0 && (
        <section className="mt-4 print:hidden">
          {view.can_pay ? (
            <button
              onClick={payAtTable}
              disabled={payState === 'starting' || payState === 'verifying'}
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-primary-500 py-4 font-bold text-white shadow-md disabled:opacity-60"
            >
              <CreditCard size={20} />
              {payState === 'starting' ? 'Starting payment…'
                : payState === 'verifying' ? 'Verifying payment…'
                : `Pay ${money(view.amount_due)} at table`}
            </button>
          ) : (
            <p className="rounded-2xl bg-amber-50 px-4 py-3 text-center text-sm text-amber-700">
              {view.status === 'pending'
                ? 'Payment opens once the restaurant confirms your order.'
                : 'Please pay at the counter / with staff.'}
            </p>
          )}
          {payMessage && (
            <p className={`mt-3 rounded-2xl px-4 py-3 text-center text-sm ${
              payState === 'paid' ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-700'
            }`}>
              {payMessage}
            </p>
          )}
        </section>
      )}
      {payState === 'paid' && payMessage && view.is_paid && (
        <p className="mt-4 rounded-2xl bg-green-50 px-4 py-3 text-center text-sm text-green-700 print:hidden">{payMessage}</p>
      )}
    </div>
  );
};

export default GuestOrderStatus;
