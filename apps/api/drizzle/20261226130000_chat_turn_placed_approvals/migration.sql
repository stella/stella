SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The permission level a turn was placed at, or a lower one an answer resumed
-- it at; null on a turn stored before the column.
ALTER TABLE "chat_turns"
  ADD COLUMN IF NOT EXISTS "placed_approvals" text;--> statement-breakpoint
ALTER TABLE "chat_turns"
  ADD CONSTRAINT "chat_turns_placed_approvals_check"
  CHECK ("placed_approvals" IS NULL OR "placed_approvals" IN ('plan', 'ask', 'auto', 'full_auto')) NOT VALID;--> statement-breakpoint

-- The permission level a queued message was accepted at, which it never runs
-- above; null on a message stored before the column, which runs at Ask at most.
ALTER TABLE "chat_queued_messages"
  ADD COLUMN IF NOT EXISTS "accepted_approvals" text;--> statement-breakpoint
ALTER TABLE "chat_queued_messages"
  ADD CONSTRAINT "chat_queued_messages_accepted_approvals_check"
  CHECK ("accepted_approvals" IS NULL OR "accepted_approvals" IN ('plan', 'ask', 'auto', 'full_auto')) NOT VALID;
