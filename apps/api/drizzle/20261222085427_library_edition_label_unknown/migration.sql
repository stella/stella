SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
-- Catalog-only: no row is rewritten. Every stored label stays as it is.
-- squawk-ignore ban-drop-not-null
ALTER TABLE library_editions ALTER COLUMN edition_label DROP NOT NULL;
