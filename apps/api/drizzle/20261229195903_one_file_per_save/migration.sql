SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Until when a download link given out for an edit's saved file is good, so
-- that a later save does not remove the file before. Null: no link was given
-- out for the file the edit names now.
ALTER TABLE "desktop_edit_sessions" ADD COLUMN "checkpoint_link_expires_at" timestamptz;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the status check is immediately replaced by a wider NOT VALID check that also accepts replaced_draft; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "buffer_object_cleanup_intents" DROP CONSTRAINT IF EXISTS "buffer_object_cleanup_status_check";--> statement-breakpoint
ALTER TABLE "buffer_object_cleanup_intents" ADD CONSTRAINT "buffer_object_cleanup_status_check"
  CHECK ("status" IN ('orphaned', 'recovering', 'replaced_draft', 'writing')) NOT VALID;
