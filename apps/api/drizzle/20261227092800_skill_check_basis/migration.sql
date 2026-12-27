SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- The package checked by this build and the build behind the latest summary.
ALTER TABLE "skill_builds" ADD COLUMN "check_basis" varchar(64);--> statement-breakpoint
ALTER TABLE "agent_skills" ADD COLUMN "citations_checked_build_id" uuid;
