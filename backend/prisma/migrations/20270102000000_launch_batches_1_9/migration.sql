-- Schema delta for launch batches 1-9 on top of 0_init + add_push_tokens.
-- Additive: no table or column is dropped. Every statement is idempotent
-- because src/app.js boot-time ensure-DDL may already have created some of
-- these objects on a long-lived database.

-- DropForeignKey
ALTER TABLE "recipes" DROP CONSTRAINT IF EXISTS "recipes_menu_item_id_fkey";

-- DropIndex
DROP INDEX IF EXISTS "subscription_invoices_head_office_id_billing_period_key";

-- AlterTable
ALTER TABLE "billing_plans" ADD COLUMN IF NOT EXISTS "max_tables" INTEGER;

-- AlterTable
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "gstin" VARCHAR(20);

-- AlterTable
ALTER TABLE "eod_reports" ADD COLUMN IF NOT EXISTS "due_system" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "reopen_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "reopen_reason" TEXT,
ADD COLUMN IF NOT EXISTS "reopened_at" TIMESTAMPTZ(6),
ADD COLUMN IF NOT EXISTS "reopened_by" UUID;

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "hsn_code" VARCHAR(10);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "buyer_gstin" VARCHAR(20),
ADD COLUMN IF NOT EXISTS "buyer_state" VARCHAR(100),
ADD COLUMN IF NOT EXISTS "covers" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "discount_id" UUID,
ADD COLUMN IF NOT EXISTS "place_of_supply" VARCHAR(50),
ADD COLUMN IF NOT EXISTS "refunded_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "split_parent_id" UUID,
ADD COLUMN IF NOT EXISTS "tip_amount" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "pay_runs" ADD COLUMN IF NOT EXISTS "config_snapshot" JSONB,
ADD COLUMN IF NOT EXISTS "country" VARCHAR(2) NOT NULL DEFAULT 'AU',
ADD COLUMN IF NOT EXISTS "deductions_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "employer_cost_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "esi_employee_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "esi_employer_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "pf_employee_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "pf_employer_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "professional_tax_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "tds_total" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "idempotency_key" VARCHAR(100);

-- AlterTable
ALTER TABLE "payslips" ADD COLUMN IF NOT EXISTS "breakdown" JSONB,
ADD COLUMN IF NOT EXISTS "country" VARCHAR(2) NOT NULL DEFAULT 'AU';

-- AlterTable
ALTER TABLE "recipes" ADD COLUMN IF NOT EXISTS "addon_id" UUID,
ADD COLUMN IF NOT EXISTS "variant_id" UUID,
ALTER COLUMN "menu_item_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "subscription_invoices" ADD COLUMN IF NOT EXISTS "invoice_kind" VARCHAR(20) NOT NULL DEFAULT 'usage';

-- AlterTable
ALTER TABLE "tables" ADD COLUMN IF NOT EXISTS "covers" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "merged_into_table_id" UUID,
ADD COLUMN IF NOT EXISTS "merged_table_ids" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN IF NOT EXISTS "waiter_id" UUID;

-- CreateTable
CREATE TABLE IF NOT EXISTS "guest_invoices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "outlet_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "guest_index" INTEGER NOT NULL,
    "guest_label" VARCHAR(100),
    "buyer_name" VARCHAR(150),
    "buyer_gstin" VARCHAR(20),
    "buyer_phone" VARCHAR(15),
    "buyer_state" VARCHAR(100),
    "invoice_number" VARCHAR(60) NOT NULL,
    "mode" VARCHAR(20) NOT NULL,
    "split_key" VARCHAR(100) NOT NULL,
    "subtotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "discount_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "taxable_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "sgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "igst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total_tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "round_off" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "grand_total" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "items" JSONB,
    "status" VARCHAR(20) NOT NULL DEFAULT 'issued',
    "generation" INTEGER NOT NULL DEFAULT 1,
    "void_reason" VARCHAR(500),
    "voided_at" TIMESTAMPTZ(6),
    "voided_by" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "guest_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "refunds" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "outlet_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "payment_id" UUID,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" VARCHAR(30) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'processed',
    "gateway_refund_id" VARCHAR(100),
    "reason" TEXT,
    "idempotency_key" VARCHAR(100),
    "processed_by" UUID,
    "authorized_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "inventory_deductions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "outlet_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "channel" VARCHAR(30) NOT NULL DEFAULT 'pos',
    "status" VARCHAR(20) NOT NULL DEFAULT 'deducted',
    "deducted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMPTZ(6),
    "reversal_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "inventory_deductions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "analytics_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "outlet_id" UUID,
    "head_office_id" UUID,
    "user_id" UUID,
    "event_name" VARCHAR(100) NOT NULL,
    "properties" JSONB,
    "session_duration" INTEGER,
    "client_timestamp" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "analytics_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "guest_invoices_outlet_id_created_at_idx" ON "guest_invoices"("outlet_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "guest_invoices_order_id_idx" ON "guest_invoices"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "guest_invoices_outlet_id_invoice_number_key" ON "guest_invoices"("outlet_id", "invoice_number");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "guest_invoices_order_id_generation_guest_index_key" ON "guest_invoices"("order_id", "generation", "guest_index");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "refunds_outlet_id_created_at_idx" ON "refunds"("outlet_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "refunds_order_id_idx" ON "refunds"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "refunds_outlet_id_idempotency_key_key" ON "refunds"("outlet_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "inventory_deductions_order_item_id_key" ON "inventory_deductions"("order_item_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "inventory_deductions_outlet_id_order_id_idx" ON "inventory_deductions"("outlet_id", "order_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "inventory_deductions_order_id_status_idx" ON "inventory_deductions"("order_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "analytics_events_outlet_id_created_at_idx" ON "analytics_events"("outlet_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "analytics_events_head_office_id_created_at_idx" ON "analytics_events"("head_office_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "analytics_events_event_name_created_at_idx" ON "analytics_events"("event_name", "created_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "attendance_log_outlet_id_created_at_idx" ON "attendance_log"("outlet_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "combo_items_combo_id_idx" ON "combo_items"("combo_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "discount_usages_discount_id_customer_id_idx" ON "discount_usages"("discount_id", "customer_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "discount_usages_discount_id_order_id_key" ON "discount_usages"("discount_id", "order_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "inventory_items_outlet_id_idx" ON "inventory_items"("outlet_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "item_addons_menu_item_id_idx" ON "item_addons"("menu_item_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "item_addons_addon_group_id_idx" ON "item_addons"("addon_group_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "item_variants_menu_item_id_idx" ON "item_variants"("menu_item_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "loyalty_transactions_customer_id_created_at_idx" ON "loyalty_transactions"("customer_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "menu_categories_outlet_id_idx" ON "menu_categories"("outlet_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "order_item_addons_order_item_id_idx" ON "order_item_addons"("order_item_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "order_status_history_order_id_created_at_idx" ON "order_status_history"("order_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "payments_outlet_id_idempotency_key_key" ON "payments"("outlet_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "recipes_variant_id_key" ON "recipes"("variant_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "recipes_addon_id_key" ON "recipes"("addon_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "staff_profiles_outlet_id_idx" ON "staff_profiles"("outlet_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_invoices_head_office_id_billing_period_invoice_key" ON "subscription_invoices"("head_office_id", "billing_period", "invoice_kind");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "suppliers_outlet_id_idx" ON "suppliers"("outlet_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "table_reservations_outlet_id_reservation_date_idx" ON "table_reservations"("outlet_id", "reservation_date");

-- AddForeignKey
ALTER TABLE "guest_invoices" DROP CONSTRAINT IF EXISTS "guest_invoices_order_id_fkey";
ALTER TABLE "guest_invoices" ADD CONSTRAINT "guest_invoices_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_invoices" DROP CONSTRAINT IF EXISTS "guest_invoices_outlet_id_fkey";
ALTER TABLE "guest_invoices" ADD CONSTRAINT "guest_invoices_outlet_id_fkey" FOREIGN KEY ("outlet_id") REFERENCES "outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recipes" DROP CONSTRAINT IF EXISTS "recipes_menu_item_id_fkey";
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_menu_item_id_fkey" FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recipes" DROP CONSTRAINT IF EXISTS "recipes_variant_id_fkey";
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_variant_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "item_variants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recipes" DROP CONSTRAINT IF EXISTS "recipes_addon_id_fkey";
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_addon_id_fkey" FOREIGN KEY ("addon_id") REFERENCES "item_addons"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "refunds_order_id_fkey";
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "refunds_outlet_id_fkey";
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_outlet_id_fkey" FOREIGN KEY ("outlet_id") REFERENCES "outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "refunds_payment_id_fkey";
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_deductions" DROP CONSTRAINT IF EXISTS "inventory_deductions_outlet_id_fkey";
ALTER TABLE "inventory_deductions" ADD CONSTRAINT "inventory_deductions_outlet_id_fkey" FOREIGN KEY ("outlet_id") REFERENCES "outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_deductions" DROP CONSTRAINT IF EXISTS "inventory_deductions_order_id_fkey";
ALTER TABLE "inventory_deductions" ADD CONSTRAINT "inventory_deductions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_deductions" DROP CONSTRAINT IF EXISTS "inventory_deductions_order_item_id_fkey";
ALTER TABLE "inventory_deductions" ADD CONSTRAINT "inventory_deductions_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analytics_events" DROP CONSTRAINT IF EXISTS "analytics_events_outlet_id_fkey";
ALTER TABLE "analytics_events" ADD CONSTRAINT "analytics_events_outlet_id_fkey" FOREIGN KEY ("outlet_id") REFERENCES "outlets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
