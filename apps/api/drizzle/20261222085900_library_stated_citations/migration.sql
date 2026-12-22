SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Links to the law that a book's author stated, beside the detected ones.
-- Catalog-only: a constant default is not written to the rows. Every stored
-- citation was detected; its day stays told by temporal_basis and created_at.
ALTER TABLE "library_citation_occurrences"
  ADD COLUMN "origin" text DEFAULT 'detected' NOT NULL,
  ADD COLUMN "resolution_reason" text,
  ADD COLUMN "stated_address" varchar(2048),
  ADD COLUMN "applied_on" date;--> statement-breakpoint
ALTER TABLE "library_citation_occurrences" ADD CONSTRAINT "library_citation_occurrences_origin_check" CHECK ("library_citation_occurrences"."origin" IN ('detected', 'stated')) NOT VALID;--> statement-breakpoint
ALTER TABLE "library_citation_occurrences" ADD CONSTRAINT "library_citation_occurrences_resolution_reason_check" CHECK ("library_citation_occurrences"."resolution_reason" IN ('act_not_held', 'no_text_on_date', 'provision_not_found', 'decision_not_held', 'address_not_understood', 'reference_not_found', 'not_checked')) NOT VALID;
