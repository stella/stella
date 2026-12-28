SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A nullable column without a default: catalog-only. Null means that no purpose
-- was recorded, which is true of every list made before this column.
ALTER TABLE "legal_lists" ADD COLUMN "purpose" text;--> statement-breakpoint
ALTER TABLE "legal_lists"
  ADD CONSTRAINT "legal_lists_purpose_check" CHECK ("legal_lists"."purpose" in ('timeline', 'facts', 'questions', 'requirements', 'open')) NOT VALID;
