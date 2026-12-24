SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Nullable columns without a default: catalog-only. Null means that a work's
-- people are known only as the plain names in "authors", which stay untouched.
ALTER TABLE "library_works" ADD COLUMN "contributors" jsonb;--> statement-breakpoint
ALTER TABLE "library_editions" ADD COLUMN "publication_place" varchar(160);
