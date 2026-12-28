-- Batch 4A: guest-invoice void/re-issue (additive)
ALTER TABLE "guest_invoices" ADD COLUMN IF NOT EXISTS "status" VARCHAR(20) NOT NULL DEFAULT 'issued';
ALTER TABLE "guest_invoices" ADD COLUMN IF NOT EXISTS "generation" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "guest_invoices" ADD COLUMN IF NOT EXISTS "void_reason" VARCHAR(500);
ALTER TABLE "guest_invoices" ADD COLUMN IF NOT EXISTS "voided_at" TIMESTAMPTZ(6);
ALTER TABLE "guest_invoices" ADD COLUMN IF NOT EXISTS "voided_by" UUID;
DROP INDEX IF EXISTS "guest_invoices_order_id_guest_index_key";
CREATE UNIQUE INDEX IF NOT EXISTS "guest_invoices_order_id_generation_guest_index_key" ON "guest_invoices"("order_id", "generation", "guest_index");
