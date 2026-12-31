SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A constant default: no row is rewritten, and an insert that does not name
-- the column stays valid.
ALTER TABLE "document_types" ADD COLUMN "former_names" jsonb DEFAULT '[]' NOT NULL;
