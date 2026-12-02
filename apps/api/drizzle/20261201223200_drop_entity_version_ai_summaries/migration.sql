SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Per-version file summaries gave way to the description layer of the
-- document understanding record: the release before this one stopped every
-- read and write of this table, so no running task touches it.
-- stella-migration-safety: reviewed drop-object - The table is a regenerable cache (summaries rebuilt from document text on demand) that no deployed code reads or writes since the description layer replaced it; nothing references it.
DROP TABLE IF EXISTS "entity_version_ai_summaries";
