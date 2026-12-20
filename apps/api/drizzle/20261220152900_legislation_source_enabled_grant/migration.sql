SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The ingestion role may switch a legislation source on or off: one operator
-- command flips `enabled` on one row per run. Keep the role column-scoped.
GRANT UPDATE (enabled)
  ON TABLE "legislation_sources"
  TO stella_ingestion;
