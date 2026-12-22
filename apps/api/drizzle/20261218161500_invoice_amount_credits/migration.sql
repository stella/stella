SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Earlier amount credits are indistinguishable from unlinked manual lines.
-- Leave them unassigned. Validation and the partial index run online.
ALTER TABLE "invoice_lines" ADD COLUMN "amount_credited_line_id" uuid;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_amount_credited_line_fk"
  FOREIGN KEY ("amount_credited_line_id") REFERENCES "invoice_lines"("id")
  ON DELETE NO ACTION NOT VALID;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_amount_credit_source_check"
  CHECK ("amount_credited_line_id" IS NULL OR "source" = 'manual') NOT VALID;
