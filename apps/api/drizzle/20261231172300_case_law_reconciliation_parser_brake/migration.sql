SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Per-version parser brake state for reconciliation items. All four columns are
-- nullable with no default (metadata-only add), and existing rows have NULL in
-- all four columns so they already satisfy the check constraint. The constraint
-- is added NOT VALID and validated online by
-- repairs-case-law-reconciliation-items-parser-brake-validation.
ALTER TABLE "case_law_reconciliation_items" ADD COLUMN "parser_brake_reason" text;--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_items" ADD COLUMN "parser_brake_attempts" integer;--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_items" ADD COLUMN "parser_brake_version" text;--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_items" ADD COLUMN "parser_brake_sha256" text;--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_items"
  ADD CONSTRAINT "case_law_reconciliation_items_parser_brake_complete"
  CHECK (
    (
      "parser_brake_reason" IS NULL
      AND "parser_brake_attempts" IS NULL
      AND "parser_brake_version" IS NULL
      AND "parser_brake_sha256" IS NULL
    )
    OR (
      "parser_brake_reason" IS NOT NULL
      AND "parser_brake_reason" IN (
        'started',
        'docx-brake:memory',
        'docx-brake:size',
        'docx-brake:timeout',
        'docx-brake:crash'
      )
      AND "parser_brake_attempts" IS NOT NULL
      AND "parser_brake_attempts" >= 0
      AND "parser_brake_version" IS NOT NULL
      AND "parser_brake_sha256" IS NOT NULL
    )
  ) NOT VALID;
