SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The issued invoice a draft replaces, set when correcting that invoice
-- creates the draft. The column is new and empty, so the reference is added
-- NOT VALID and validated online; its index is built concurrently online.
ALTER TABLE "invoices" ADD COLUMN "corrects_invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_corrects_invoice_fk" FOREIGN KEY ("corrects_invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint

-- The invoice a series number was allocated to, so only that invoice's
-- deletion releases it. Existing allocations are linked online where one
-- issued invoice holds the number; the reference and index follow online.
ALTER TABLE "number_series_allocations" ADD COLUMN "invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "number_series_allocations" ADD CONSTRAINT "number_series_allocations_invoice_fk" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL NOT VALID;
