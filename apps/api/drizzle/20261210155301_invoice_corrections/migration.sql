SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The issued invoice a draft replaces, set when correcting that invoice
-- creates the draft. The column is new and empty, so the reference is added
-- NOT VALID and validated online; its index is built concurrently online.
ALTER TABLE "invoices" ADD COLUMN "corrects_invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_corrects_invoice_fk" FOREIGN KEY ("corrects_invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint

-- Whether the seller was a VAT payer when the invoice was first issued, copied
-- from its seller profile by that finalize. An invoice issued before stays
-- NULL, which counts as a VAT payer's.
ALTER TABLE "invoices" ADD COLUMN "issued_seller_vat_payer" boolean;--> statement-breakpoint

-- The invoice a series number was allocated to, so only that invoice's
-- deletion releases it. Existing allocations are linked online where one
-- issued invoice holds the number; the reference and index follow online.
ALTER TABLE "number_series_allocations" ADD COLUMN "invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "number_series_allocations" ADD CONSTRAINT "number_series_allocations_invoice_fk" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint

-- The online backfill (apps/api/src/lib/billing/number-allocation-owner-backfill.ts)
-- runs as the owner: it reads every allocation and only sets the invoice of
-- one that has none.
CREATE POLICY "number_series_allocations_owner_select" ON "number_series_allocations" FOR SELECT TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.number_series_allocations'::regclass)
);--> statement-breakpoint
CREATE POLICY "number_series_allocations_owner_backfill_update" ON "number_series_allocations" FOR UPDATE TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.number_series_allocations'::regclass)
  AND invoice_id IS NULL
) WITH CHECK (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.number_series_allocations'::regclass)
  AND invoice_id IS NOT NULL
);
