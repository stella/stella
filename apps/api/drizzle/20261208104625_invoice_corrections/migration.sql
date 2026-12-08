SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The issued invoice a draft replaces, set when correcting that invoice
-- creates the draft. The column is new and empty, so the reference is added
-- NOT VALID and validated online; its index is built concurrently online.
ALTER TABLE "invoices" ADD COLUMN "corrects_invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_corrects_invoice_fk" FOREIGN KEY ("corrects_invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL NOT VALID;
