/**
 * offlinePolicy — pure decisions for the offline order queue.
 *
 * Kept free of React/RN/SQLite imports so the rules that decide whether a
 * sale is queued, retried or abandoned are unit-testable.
 */

/**
 * Should a failed online punch fall back to the offline queue?
 *
 * Transport failures (no HTTP status), 5xx, 408 and 429 are transient — queue
 * and let the sync engine retry. Other 4xx are the server rejecting THIS
 * order (validation, permission, subscription): queueing it only creates a
 * poison order that fails every sync, burns its retry budget and is then
 * abandoned while the operator believes it was saved. Surface those instead.
 *
 * @param {{status?: number}} err error from the api interceptor (carries .status)
 * @returns {boolean}
 */
export function shouldQueueOffline(err) {
  const status = err?.status;
  if (!status) return true; // network drop / timeout / DNS — no server verdict
  if (status >= 500) return true;
  if (status === 408 || status === 429) return true;
  return false;
}

/**
 * Classify one batch of POST /orders/sync results against the orders sent.
 * The backend answers positionally: result[i] is the verdict for batch[i]
 * ('synced' with the NEW server id, 'exists' for an idempotent re-push,
 * 'failed' with an error). Orders past the end of a short response were
 * never reported on — they stay pending, never assumed synced.
 *
 * @returns {{synced: Array<{localId, cloudId}>, failed: Array<{localId, reason}>, unreported: string[]}}
 */
export function classifySyncResults(results, batch) {
  const list = Array.isArray(results) ? results : [];
  const orders = Array.isArray(batch) ? batch : [];
  const synced = [];
  const failed = [];
  orders.forEach((order, i) => {
    const result = list[i];
    if (!result) return; // unreported — computed below
    if (result.status === 'synced' || result.status === 'exists') {
      synced.push({ localId: order.id, cloudId: result.id || order.cloud_id || order.id });
    } else {
      failed.push({ localId: order.id, reason: result.error || `Unexpected sync status: ${result.status}` });
    }
  });
  const unreported = orders.slice(list.length).map((o) => o.id);
  return { synced, failed, unreported };
}
