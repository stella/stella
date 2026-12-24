SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The edit session that applied a still pending suggestion, and since when its
-- stored draft holds the text. Both are null for every existing row.
ALTER TABLE "docx_suggestions" ADD COLUMN "edit_session_id" uuid;--> statement-breakpoint
ALTER TABLE "docx_suggestions" ADD COLUMN "draft_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "docx_suggestions" ADD CONSTRAINT "docx_suggestions_edit_session_fk" FOREIGN KEY ("edit_session_id") REFERENCES "desktop_edit_sessions"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint

-- A suggestion records its decision exactly when it is decided.
ALTER TABLE "docx_suggestions" ADD CONSTRAINT "docx_suggestions_state_fields_check" CHECK (("status" = 'pending' AND "resolved_at" IS NULL AND "resolved_by_user_id" IS NULL) OR ("status" = 'accepted' AND "resolved_at" IS NOT NULL) OR ("status" = 'rejected' AND "resolved_at" IS NOT NULL) OR ("status" NOT IN ('pending', 'accepted', 'rejected'))) NOT VALID;

-- The index is declared in src/db/schema/docx-suggestions.ts and built
-- concurrently after deploy by
-- src/db/online-migration-entries/indexes-docx-suggestion-drafts.ts.
