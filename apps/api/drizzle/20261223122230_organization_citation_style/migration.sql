SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A nullable column without a default: catalog-only. Null follows the
-- organization's primary practice jurisdiction.
ALTER TABLE "organization_settings" ADD COLUMN "citation_style" text;
