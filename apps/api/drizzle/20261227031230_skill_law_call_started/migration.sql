SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- When the model call of a law change draft's last try left. Null for every
-- stored row: a try from before the column is guarded by its lease alone.
ALTER TABLE "agent_skill_law_jobs" ADD COLUMN "call_started_at" timestamptz;
