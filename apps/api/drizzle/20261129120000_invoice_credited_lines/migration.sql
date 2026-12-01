SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A credit-note line can credit one line of its original in full; issuing the
-- credit note makes the work that line billed billable again. The column is
-- nullable without a default, so adding it rewrites no row. Every existing
-- line keeps a NULL reference and one of the three earlier sources, so both
-- checks and the foreign key hold for every stored row; they are added NOT
-- VALID and validated online. The partial unique index is built concurrently
-- in the online phase.
ALTER TABLE "invoice_lines" ADD COLUMN "credited_line_id" uuid;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_credited_line_fk"
  FOREIGN KEY ("credited_line_id") REFERENCES "invoice_lines"("id")
  ON DELETE NO ACTION NOT VALID;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Drops only the source
-- check the next statement re-adds with one more allowed value; existing rows
-- keep satisfying it and no data is touched.
ALTER TABLE "invoice_lines" DROP CONSTRAINT IF EXISTS "invoice_lines_source_check";--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_source_check"
  CHECK ("source" in ('manual', 'time_entry', 'expense', 'credited_line')) NOT VALID;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Drops only the
-- source-reference check the next statement re-adds with the credited-line
-- branch; every existing row has a NULL credited_line_id and an earlier
-- source, so it satisfies the new check, and no data is touched.
ALTER TABLE "invoice_lines" DROP CONSTRAINT IF EXISTS "invoice_lines_source_reference_check";--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_source_reference_check"
  CHECK ((("source" = 'manual' AND "time_entry_id" IS NULL AND "expense_id" IS NULL)
    OR ("source" = 'time_entry' AND ("time_entry_id" IS NOT NULL OR "released_at" IS NOT NULL) AND "expense_id" IS NULL)
    OR ("source" = 'expense' AND ("expense_id" IS NOT NULL OR "released_at" IS NOT NULL) AND "time_entry_id" IS NULL)
    OR ("source" = 'credited_line' AND "time_entry_id" IS NULL AND "expense_id" IS NULL))
    AND (("source" = 'credited_line') = ("credited_line_id" IS NOT NULL))) NOT VALID;
