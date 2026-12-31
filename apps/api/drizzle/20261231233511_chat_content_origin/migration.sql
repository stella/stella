SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Whether a chat message or an attached file was made in its chat or came
-- with a copy, and who wrote it. The constant default keeps every stored row
-- as it is. The references to the author's account are installed online, one
-- at a time, because each also locks the user table.
ALTER TABLE "chat_messages"
  ADD COLUMN "origin" text DEFAULT 'written' NOT NULL,
  ADD COLUMN "author_user_id" text,
  ADD CONSTRAINT "chat_messages_origin_check" CHECK ("origin" IN ('written', 'copied', 'copied_unknown') AND ("origin" = 'copied') = ("author_user_id" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "user_files"
  ADD COLUMN "origin" text DEFAULT 'written' NOT NULL,
  ADD COLUMN "author_user_id" text,
  ADD CONSTRAINT "user_files_origin_check" CHECK ("origin" IN ('written', 'copied', 'copied_unknown') AND ("origin" = 'copied') = ("author_user_id" IS NOT NULL)) NOT VALID;
