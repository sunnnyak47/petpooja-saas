/**
 * What is still owed on an order after part payments.
 * @param {object} order - cloud order (`payments`) or offline row (`payment_splits`)
 * @returns {{paid: number, due: number}} amounts in major units, to the cent
 */
export function orderBalance(order) {
  const cents = (v) => Math.round((Number(v) || 0) * 100);
  let tenders = order?.payments;
  if (!Array.isArray(tenders)) {
    try { tenders = JSON.parse(order?.payment_splits || '[]'); } catch { tenders = []; }
  }
  const paid = (Array.isArray(tenders) ? tenders : [])
    .filter((p) => !p.status || p.status === 'success')
    .reduce((sum, p) => sum + cents(p.amount), 0);
  const total = cents(order?.grand_total ?? order?.total_amount ?? order?.total);
  return { paid: paid / 100, due: Math.max(total - paid, 0) / 100 };
}
