SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint

-- Why the harness session a run opened cannot be resumed, as the run's finish
-- said (its harness could not save the session's latest turns): the run then
-- names no session, and the chat's next turn on that computer starts from the
-- chat's messages and says why. Nullable, no default: added in the catalog
-- without rewriting a row, and a run that finished before it names none.
ALTER TABLE "desktop_runner_runs" ADD COLUMN IF NOT EXISTS "harness_session_lost" text;--> statement-breakpoint
-- Only a finished run that names no session records a loss. NOT VALID: no
-- stored row holds one yet, and new rows are checked from here on.
ALTER TABLE "desktop_runner_runs" ADD CONSTRAINT "desktop_runner_runs_harness_session_lost_check" CHECK ("harness_session_lost" IS NULL OR ("state" = 'finished' AND "harness_session_id" IS NULL AND "harness_session_lost" IN ('session_not_saved'))) NOT VALID;
