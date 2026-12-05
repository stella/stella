SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A stored skill proposal keeps where it was written: its record links to
-- the proposal until the proposal is deleted, and is swept only then, after
-- the retention window.
ALTER TABLE "ai_execution_records" ADD COLUMN "agent_skill_proposal_id" uuid;--> statement-breakpoint
DROP INDEX "ai_execution_records_unlinked_created_idx";--> statement-breakpoint
CREATE INDEX "ai_execution_records_unlinked_created_idx" ON "ai_execution_records" ("created_at") WHERE "chat_thread_id" IS NULL AND "agent_skill_proposal_id" IS NULL;--> statement-breakpoint
CREATE INDEX "ai_execution_records_agent_skill_proposal_idx" ON "ai_execution_records" ("agent_skill_proposal_id");--> statement-breakpoint
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_agent_skill_proposal_fk" FOREIGN KEY ("agent_skill_proposal_id") REFERENCES "agent_skill_proposals"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_agent_skill_proposal_check" CHECK ("agent_skill_proposal_id" IS NULL OR ("subject_type" = 'skill_proposal' AND "agent_skill_proposal_id"::text = "subject_id"));
