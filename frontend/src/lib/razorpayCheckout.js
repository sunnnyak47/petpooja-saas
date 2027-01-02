/**
 * razorpayCheckout — loads Razorpay checkout.js once and opens the hosted
 * checkout for a server-created order. The amount/currency always come from
 * the server response (never computed in the browser); the caller verifies
 * the callback signature server-side before treating anything as paid.
 */
let loadPromise = null;

export function loadRazorpayCheckout() {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (window.Razorpay) return Promise.resolve(true);
  if (!loadPromise) {
    loadPromise = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.onload = () => resolve(true);
      script.onerror = () => { loadPromise = null; resolve(false); };
      document.body.appendChild(script);
    });
  }
  return loadPromise;
}

/**
 * Opens Razorpay checkout.
 * @param {object} opts { keyId, orderId, amount, currency, name, description,
 *   prefill, onSuccess(response), onDismiss(), onFailure(error) }
 * @returns {Promise<boolean>} false when checkout.js could not load.
 */
export async function openRazorpayCheckout(opts) {
  const loaded = await loadRazorpayCheckout();
  if (!loaded || !window.Razorpay) return false;
  const rzp = new window.Razorpay({
    key: opts.keyId,
    order_id: opts.orderId,
    amount: Math.round(Number(opts.amount) * 100),
    currency: opts.currency || 'INR',
    name: opts.name || 'MSRM',
    description: opts.description || 'Subscription payment',
    prefill: opts.prefill || {},
    theme: { color: '#6366f1' },
    handler: (response) => opts.onSuccess?.(response),
    modal: { ondismiss: () => opts.onDismiss?.() },
  });
  rzp.on('payment.failed', (r) => opts.onFailure?.(r?.error || {}));
  rzp.open();
  return true;
}
