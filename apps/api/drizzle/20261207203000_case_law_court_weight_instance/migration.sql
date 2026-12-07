SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A court rank row can rank one decision instance; NULL ranks the court at
-- any instance, stated or not, which is what every existing row does. The
-- key gains the instance with NULL as one value, so each pattern keeps at
-- most one row for any instance. The registry holds a few dozen rows.
ALTER TABLE "case_law_court_weights" ADD COLUMN "instance" varchar(16);--> statement-breakpoint
ALTER TABLE "case_law_court_weights" ADD CONSTRAINT "case_law_court_weights_instance_check" CHECK ("case_law_court_weights"."instance" IS NULL OR "case_law_court_weights"."instance" IN ('first', 'second'));--> statement-breakpoint
ALTER TABLE "case_law_court_weights" ADD CONSTRAINT "case_law_court_weights_country_pattern_instance_key" UNIQUE NULLS NOT DISTINCT("country","court_pattern","instance");--> statement-breakpoint
DROP INDEX "case_law_court_weights_country_pattern_idx";--> statement-breakpoint

-- The public ranking reads the instance with the rest of the registry.
GRANT SELECT (instance)
  ON TABLE "case_law_court_weights"
  TO stella_public_law_reader;
