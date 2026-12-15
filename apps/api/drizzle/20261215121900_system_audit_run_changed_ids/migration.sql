SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The records a system run changed, when its actor names them. Additive only:
-- every existing row reads as a run that named none. The size check is added
-- NOT VALID; the online phase validates it outside this migration.

-- Nullable with no default, so no row is rewritten.
ALTER TABLE "system_audit_runs"
  ADD COLUMN "changed_ids" uuid[];--> statement-breakpoint

ALTER TABLE "system_audit_runs"
  ADD CONSTRAINT "system_audit_runs_changed_ids_check"
  CHECK (cardinality("changed_ids") <= 10000)
  NOT VALID;
