SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A stored skill proposal keeps where it was written: its record links to
-- the proposal until the proposal is deleted, and is swept only then, after
-- the retention window.
ALTER TABLE "ai_execution_records" ADD COLUMN "agent_skill_proposal_id" uuid;--> statement-breakpoint
-- squawk-ignore require-concurrent-index-deletion -- the sweep index is replaced in this transaction; ai_execution_records holds small metadata rows only, and the one-second lock timeout bounds the wait
DROP INDEX "ai_execution_records_unlinked_created_idx";--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- rebuilt in the same transaction over small metadata rows, within the five-second statement timeout
CREATE INDEX "ai_execution_records_unlinked_created_idx" ON "ai_execution_records" ("created_at") WHERE "chat_thread_id" IS NULL AND "agent_skill_proposal_id" IS NULL;--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- every existing row has a null agent_skill_proposal_id; the build reads small metadata rows within the statement timeout
CREATE INDEX "ai_execution_records_agent_skill_proposal_idx" ON "ai_execution_records" ("agent_skill_proposal_id");--> statement-breakpoint
-- squawk-ignore adding-foreign-key-constraint, constraint-missing-not-valid -- the column was added null above, so validation finds no reference to check
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_agent_skill_proposal_fk" FOREIGN KEY ("agent_skill_proposal_id") REFERENCES "agent_skill_proposals"("id") ON DELETE SET NULL;--> statement-breakpoint
-- squawk-ignore constraint-missing-not-valid -- the column was added null above, so every existing row satisfies the check without a scan worth avoiding
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_agent_skill_proposal_check" CHECK ("agent_skill_proposal_id" IS NULL OR ("subject_type" = 'skill_proposal' AND "agent_skill_proposal_id"::text = "subject_id"));
