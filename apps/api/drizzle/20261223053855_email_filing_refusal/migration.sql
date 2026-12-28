SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "entity_versions" ADD COLUMN "email_filing_refusal" jsonb;
