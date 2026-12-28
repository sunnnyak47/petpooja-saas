-- Batch 4B hot-path indexes (28 Dec 2026). Additive only.
-- Fresh DB: already created by 0_baseline; IF NOT EXISTS makes this a no-op.
-- Existing prod: creates the 13 indexes missing from the pre-baseline schema.
-- NOTE: plain CREATE INDEX briefly locks writes on each table. On a large
-- prod table, instead run the same statements manually with CONCURRENTLY
-- (outside a transaction) during a quiet window, then mark this migration
-- applied: npx prisma migrate resolve --applied 20261228180000_batch4b_hot_indexes
CREATE INDEX IF NOT EXISTS "menu_categories_outlet_id_idx" ON "menu_categories"("outlet_id");
CREATE INDEX IF NOT EXISTS "item_variants_menu_item_id_idx" ON "item_variants"("menu_item_id");
CREATE INDEX IF NOT EXISTS "item_addons_menu_item_id_idx" ON "item_addons"("menu_item_id");
CREATE INDEX IF NOT EXISTS "item_addons_addon_group_id_idx" ON "item_addons"("addon_group_id");
CREATE INDEX IF NOT EXISTS "combo_items_combo_id_idx" ON "combo_items"("combo_id");
CREATE INDEX IF NOT EXISTS "order_item_addons_order_item_id_idx" ON "order_item_addons"("order_item_id");
CREATE INDEX IF NOT EXISTS "order_status_history_order_id_created_at_idx" ON "order_status_history"("order_id", "created_at");
CREATE INDEX IF NOT EXISTS "table_reservations_outlet_id_reservation_date_idx" ON "table_reservations"("outlet_id", "reservation_date");
CREATE INDEX IF NOT EXISTS "inventory_items_outlet_id_idx" ON "inventory_items"("outlet_id");
CREATE INDEX IF NOT EXISTS "suppliers_outlet_id_idx" ON "suppliers"("outlet_id");
CREATE INDEX IF NOT EXISTS "loyalty_transactions_customer_id_created_at_idx" ON "loyalty_transactions"("customer_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "staff_profiles_outlet_id_idx" ON "staff_profiles"("outlet_id");
CREATE INDEX IF NOT EXISTS "attendance_log_outlet_id_created_at_idx" ON "attendance_log"("outlet_id", "created_at" DESC);
