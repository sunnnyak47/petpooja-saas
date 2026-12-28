/**
 * @fileoverview Boot-time tenant RBAC ensure (Batch 6 operator-day fix).
 * Fresh installs previously seeded role rows with no tenant permission
 * grants, leaving manager/cashier logins with permissions: [] and every
 * POS route 403. Running the idempotent, additive ensure on boot heals
 * existing databases on deploy without a manual seed run.
 */
const logger = require('../config/logger');
const { getDbClient } = require('../config/database');
const { ensureTenantRbac } = require('../modules/auth/tenant-rbac');

async function ensureTenantRbacOnBoot() {
  // Batch 6: orders.tip_amount additive column (migration also provided);
  // ensure on boot so a deploy without migrate still works.
  try {
    await getDbClient().$executeRawUnsafe(
      'ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "tip_amount" DECIMAL(10,2) NOT NULL DEFAULT 0',
    );
  } catch (err) {
    logger.warn('orders.tip_amount ensure failed', { error: err.message });
  }
  try {
    const result = await ensureTenantRbac(getDbClient());
    logger.info(`Tenant RBAC ensured (${result.roles} roles, ${result.permissions} permissions, ${result.grants} preset grants).`);
  } catch (err) {
    logger.warn('Tenant RBAC ensure failed (will retry next boot)', { error: err.message });
  }
}

module.exports = { ensureTenantRbacOnBoot };
