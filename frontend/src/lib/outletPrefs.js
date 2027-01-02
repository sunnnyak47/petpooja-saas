/**
 * @fileoverview The outlet's own settings (UPI ID, accepted payments, receipt
 * footer, kitchen alerts), copied to the device so they also work offline.
 * They are kept per outlet: one shared copy let a till that changed restaurant
 * show the previous restaurant's UPI ID to paying customers.
 */
/** Keys that must never be written to the device (the Razorpay key ID is public). */
const isSecret = (key) => key !== 'razorpay_key' && /key|secret|token|password|pin$/i.test(key);

const keyFor = (outletId) => `msrm_outlet_settings_${outletId}`;

/** Outlet of the signed-in user, or null. */
function currentOutletId() {
  try { return JSON.parse(localStorage.getItem('user') || 'null')?.outlet_id || null; } catch { return null; }
}

/**
 * @param {string} [outletId] defaults to the signed-in user's outlet
 * @returns {object} settings by key, or {} when none are on this device
 */
export function outletPrefs(outletId = currentOutletId()) {
  if (!outletId) return {};
  try { return JSON.parse(localStorage.getItem(keyFor(outletId)) || 'null') || {}; } catch { return {}; }
}

/**
 * Merges settings into the device copy of one outlet.
 * @param {string} outletId
 * @param {object} settings
 */
export function saveOutletPrefs(outletId, settings) {
  if (!outletId || !settings) return;
  const merged = Object.entries({ ...outletPrefs(outletId), ...settings })
    .filter(([key]) => !isSecret(key) && !key.startsWith('wizard_'));
  try {
    localStorage.setItem(keyFor(outletId), JSON.stringify(Object.fromEntries(merged)));
    // The old copy was shared by every restaurant on this device.
    localStorage.removeItem('msrm_settings');
  } catch { /* storage full or blocked: settings are still read online */ }
}

/** Last line printed on a bill. */
export const receiptFooter = (prefs = outletPrefs()) => prefs.footer_text || prefs.receipt_footer || 'Thank You! Visit Again';
