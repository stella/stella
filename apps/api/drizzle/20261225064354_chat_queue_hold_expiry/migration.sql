SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Record when a computer-away hold expires so the 15 s queue sweep can flip
-- past-due holds to send-refused (`computer_away_expired`) via a bounded
-- indexed scan. Existing computer-away rows keep NULL until the sweep stamps
-- them. The constraint validation and partial index build run online.
ALTER TABLE "chat_queue_holds"
  ADD COLUMN "hold_expires_at" timestamp with time zone,
  ADD CONSTRAINT "chat_queue_holds_expiry_check"
    CHECK ("reason" = 'computer-away' OR "hold_expires_at" IS NULL) NOT VALID;
