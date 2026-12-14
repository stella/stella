SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A constant default makes this a catalog-only change: no rewrite, no scan.
ALTER TABLE "user"
  ADD COLUMN "chat_answer_language" text DEFAULT 'question' NOT NULL;--> statement-breakpoint

GRANT SELECT (chat_answer_language) ON TABLE "user" TO stella;
