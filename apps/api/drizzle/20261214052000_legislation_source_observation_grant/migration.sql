SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Ordered legislation ingestion owns its source counter in addition to the
-- cursor columns it already updates. Keep the role column-scoped.
GRANT UPDATE (observation_order)
  ON TABLE "legislation_sources"
  TO stella_ingestion;
