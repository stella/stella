SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The permission level a turn was placed at, or a lower one an answer resumed
-- it at; null on a turn stored before the column.
ALTER TABLE "chat_turns"
  ADD COLUMN IF NOT EXISTS "placed_approvals" text;--> statement-breakpoint
ALTER TABLE "chat_turns"
  ADD CONSTRAINT "chat_turns_placed_approvals_check"
  CHECK ("placed_approvals" IS NULL OR "placed_approvals" IN ('plan', 'ask', 'auto', 'full_auto')) NOT VALID;
