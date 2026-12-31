-- requires: 20261229114243_kept_edit_drafts
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "extracted_content" ADD COLUMN "unread_pages" integer[];--> statement-breakpoint
ALTER TABLE "extracted_content" ADD COLUMN "unread_pages_extracted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "extracted_content" ADD COLUMN "unread_pages_reader_version" integer;
