SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Epoch zero reads as the initial registry for rows and receipts already
-- present when it ships. No decision or refusal needs to be reprocessed.
ALTER TABLE "case_law_decisions"
  ADD COLUMN "shared_text_rule_epoch" integer DEFAULT 0 NOT NULL,
  ADD COLUMN "shared_text_rule_versions" jsonb,
  ADD COLUMN "shared_text_rule_evidence" jsonb;--> statement-breakpoint
ALTER TABLE "case_law_replay_batches"
  ADD COLUMN "shared_text_rule_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "case_law_replay_blocked"
  ADD COLUMN "shared_text_rule_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "case_law_ingestion_failure_evidence"
  ADD COLUMN "refused_text_rule" varchar(64),
  ADD COLUMN "refused_text_rule_version" integer;

-- The shared-rule epoch index is built concurrently by its online entry.
