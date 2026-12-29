-- requires: 20261008160000_case_law_analysis_failures
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- What the organization fixes in its AI settings, where that ended the run.
-- Records stored before this column keep null and offer no such step.
ALTER TABLE "case_law_analysis_failures" ADD COLUMN "settings_failure" text;--> statement-breakpoint
ALTER TABLE "case_law_analysis_failures"
  ADD CONSTRAINT "case_law_analysis_failures_settings_failure_values"
  CHECK ("settings_failure" IN ('provider_billing', 'provider_credentials_rejected')) NOT VALID;
