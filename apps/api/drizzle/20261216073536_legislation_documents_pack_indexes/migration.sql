SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The indexes of the versions whose text, sections or
-- document tree is stored in a pack, `legislation_documents_text_pack_idx`,
-- `legislation_documents_normalized_pack_idx` and
-- `legislation_documents_ast_pack_idx` on the pack's key, each partial on rows
-- that point into one, are declared in src/db/schema/legislation.ts and built
-- concurrently after deploy by their online migration entry in
-- src/db/online-migration-entries/. This migration records the schema change
-- and introduces that entry.
