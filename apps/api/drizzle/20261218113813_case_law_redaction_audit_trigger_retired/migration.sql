SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint

-- Every redaction tombstones its whole alias group before it writes an
-- audit, so this trigger, which tombstoned the audited decision alone,
-- changes no row a redaction writes.
-- stella-migration-safety: reviewed drop-object - every writer sets redacted_at for the redaction group before inserting its audit; the trigger no longer changes a row they write
DROP TRIGGER "case_law_index_jobs_legacy_redaction_tombstone" ON "case_law_index_jobs";--> statement-breakpoint
-- stella-migration-safety: reviewed drop-object - the trigger above was its only caller
DROP FUNCTION "tombstone_legacy_case_law_redaction_audit"();
