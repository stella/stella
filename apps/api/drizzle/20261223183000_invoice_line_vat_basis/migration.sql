SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A nullable column without a default: catalog-only. Null marks a line written
-- before the basis of its VAT was recorded.
ALTER TABLE "invoice_lines" ADD COLUMN "vat_basis" text;
