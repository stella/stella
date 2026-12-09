SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A court rank row can rank one decision instance; NULL ranks the court at
-- any instance, stated or not, which is what every existing row does. The
-- key gains the instance with NULL as one value, so each pattern keeps at
-- most one row for any instance. The registry holds a few dozen rows.
ALTER TABLE "case_law_court_weights" ADD COLUMN "instance" varchar(16);--> statement-breakpoint
-- squawk-ignore constraint-missing-not-valid -- the column was added null above, so every existing row satisfies the check without a scan worth avoiding
ALTER TABLE "case_law_court_weights" ADD CONSTRAINT "case_law_court_weights_instance_check" CHECK ("case_law_court_weights"."instance" IS NULL OR "case_law_court_weights"."instance" IN ('first', 'second'));--> statement-breakpoint
-- stella-migration-safety: reviewed add-unique-constraint - writers: apps/api/src/lib/case-law/case-law-config-store.ts; every existing row has a NULL instance and is already unique on (country, court_pattern), so the wider key holds for every row today.
-- squawk-ignore disallowed-unique-constraint -- the registry holds a few dozen rows, so the index build ends well within the five-second statement timeout, and the one-second lock timeout bounds the wait
ALTER TABLE "case_law_court_weights" ADD CONSTRAINT "case_law_court_weights_country_pattern_instance_key" UNIQUE NULLS NOT DISTINCT("country","court_pattern","instance");--> statement-breakpoint
-- stella-migration-safety: reviewed drop-object - the (country, court_pattern) unique index is replaced by the key above, which a pattern with rows per instance needs.
-- squawk-ignore require-concurrent-index-deletion -- the index is replaced in this transaction over a few dozen rows, and the one-second lock timeout bounds the wait
DROP INDEX "case_law_court_weights_country_pattern_idx";--> statement-breakpoint

-- The public ranking reads the instance with the rest of the registry.
GRANT SELECT (instance)
  ON TABLE "case_law_court_weights"
  TO stella_public_law_reader;
