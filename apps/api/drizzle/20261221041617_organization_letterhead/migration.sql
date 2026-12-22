SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "organization_settings"
  ADD COLUMN "letterhead_docx" bytea,
  ADD COLUMN "letterhead_revision" text DEFAULT 'none' NOT NULL;
