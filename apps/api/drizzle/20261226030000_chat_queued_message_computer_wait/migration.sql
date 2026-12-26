SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- How long a queued message has waited for its sender's computer, kept with
-- the message whatever holds its queue. Both columns are null for a message
-- that never waited, so every stored row and every row an older server writes
-- satisfies the check; it is validated online.
ALTER TABLE "chat_queued_messages"
  ADD COLUMN "computer_wait_started_at" timestamp with time zone,
  ADD COLUMN "computer_wait_ended_at" timestamp with time zone,
  ADD CONSTRAINT "chat_queued_messages_computer_wait_check"
    CHECK ("computer_wait_ended_at" IS NULL OR ("computer_wait_started_at" IS NOT NULL AND "computer_wait_ended_at" >= "computer_wait_started_at")) NOT VALID;
