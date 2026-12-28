SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The index the expiry sweep walks,
-- `contact_extraction_uploads_expiry_idx`, is declared in
-- src/db/schema/contacts.ts and built concurrently after deploy by its online
-- migration entry,
-- src/db/online-migration-entries/indexes-contact-extraction-uploads-expiry-idx.ts.
-- This migration records the schema change and introduces that entry.
