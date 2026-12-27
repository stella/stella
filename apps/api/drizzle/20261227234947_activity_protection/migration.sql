SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- stella-migration-safety: reviewed add-column - the constant false default is metadata only, with no row rewrite and a one second lock timeout
ALTER TABLE "organization_settings"
  ADD COLUMN "protect_ai_activity" boolean DEFAULT false NOT NULL;
