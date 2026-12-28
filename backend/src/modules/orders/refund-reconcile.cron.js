/**
 * @fileoverview Pending-gateway refund reconciliation cron (Batch 3A).
 * Every 15 minutes, poll Razorpay for refunds stuck in pending_gateway
 * (process died mid-call / lost response) and finalise or roll back each
 * reservation idempotently. Unconfigured gateway: reconcile throws 503,
 * caught and logged once per run — never a mock success.
 * Skipped under NODE_ENV==='test' like the other crons.
 * @module modules/orders/refund-reconcile.cron
 */

const cron = require('node-cron');
const logger = require('../../config/logger');
const { reconcilePendingRefunds } = require('./refund.service');

async function runReconcile() {
  try {
    const summary = await reconcilePendingRefunds({ actor: null });
    if (summary.checked > 0) logger.info('Refund reconcile cron', summary);
  } catch (e) {
    if (e.statusCode === 503) {
      logger.info('Refund reconcile skipped: Razorpay not configured');
    } else {
      logger.warn('Refund reconcile cron failed', { error: e.message });
    }
  }
}

if (process.env.NODE_ENV !== 'test') {
  cron.schedule('*/15 * * * *', runReconcile);
}

module.exports = { runReconcile };
