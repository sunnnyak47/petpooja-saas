/**
 * errorMessage — one consistent way to turn an API/network error into a
 * user-facing toast string. Prefers the server's own message (our API
 * returns { success:false, message }) over axios's generic
 * "Request failed with status code 500", and gives honest copy for the
 * payment-not-configured (503) and offline cases instead of raw codes.
 */
export function errorMessage(err, fallback = 'Something went wrong. Please try again.') {
  const status = err?.response?.status;
  const serverMsg = err?.response?.data?.message;
  if (status === 503 && err?.response?.data?.code === 'PAYMENT_NOT_CONFIGURED') {
    return serverMsg || 'Online payment is not configured on this server yet.';
  }
  if (serverMsg) return serverMsg;
  if (!err?.response && (err?.code === 'ERR_NETWORK' || /network/i.test(err?.message || ''))) {
    return 'Network error — check your connection and try again.';
  }
  if (status === 403) return 'You do not have permission to do that.';
  if (status >= 500) return 'Server error — please try again in a moment.';
  // Avoid leaking axios internals like "Request failed with status code 400".
  if (err?.message && !/^Request failed with status code/i.test(err.message)) return err.message;
  return fallback;
}

export default errorMessage;
