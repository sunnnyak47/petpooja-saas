-- Batch 6 operator-day: persist gratuity/tip on the order. Previously the tip
-- lived only inside grand_total, so any totals recompute (add items, merge,
-- discount, void item) silently dropped it and the guest was undercharged.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "tip_amount" DECIMAL(10,2) NOT NULL DEFAULT 0;
