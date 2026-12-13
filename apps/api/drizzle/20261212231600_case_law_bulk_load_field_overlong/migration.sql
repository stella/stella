SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A bulk load keeps a record whose text its rows cannot hold as an exception
-- of its own kind. No existing exception has it, so the widened check holds
-- for every row; its online entry validates it.
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing kind and adds one. A failed migration rolls back both statements.
ALTER TABLE "case_law_bulk_load_exceptions" DROP CONSTRAINT "case_law_bulk_load_exceptions_kind_values";--> statement-breakpoint
ALTER TABLE "case_law_bulk_load_exceptions" ADD CONSTRAINT "case_law_bulk_load_exceptions_kind_values" CHECK ("kind" IN ('stored', 'redacted', 'identity-reserved', 'identity-retired', 'identity-legacy', 'slugs-exhausted', 'field-overlong', 'row-exists', 'identity-held', 'quarantined')) NOT VALID;
