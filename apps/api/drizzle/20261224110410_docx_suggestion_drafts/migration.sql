SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The edit session that applied a still pending suggestion, and since when its
-- stored draft holds the text. Both are null for every existing row.
ALTER TABLE "docx_suggestions" ADD COLUMN "edit_session_id" uuid;--> statement-breakpoint
ALTER TABLE "docx_suggestions" ADD COLUMN "draft_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "docx_suggestions" ADD CONSTRAINT "docx_suggestions_edit_session_fk" FOREIGN KEY ("edit_session_id") REFERENCES "desktop_edit_sessions"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "docx_suggestions" ADD CONSTRAINT "docx_suggestions_draft_pending_check" CHECK ("status" = 'pending' OR "draft_held_at" IS NULL) NOT VALID;

-- The index is declared in src/db/schema/docx-suggestions.ts and built
-- concurrently after deploy by
-- src/db/online-migration-entries/indexes-docx-suggestion-drafts.ts.
