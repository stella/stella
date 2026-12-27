SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Build edits also change updated_at. Leave dates unknown for older checks.
ALTER TABLE "skill_builds" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD COLUMN "citations_checked_at" timestamp with time zone,
  ADD COLUMN "citations_checked_hash" varchar(64);
