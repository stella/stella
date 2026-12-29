SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A draft kept for recovery may outlive its document, and then names neither
-- the document nor the version it began on. Every existing row keeps both.
-- A running task finds a kept draft only through its document, so a row without one never reaches it.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "desktop_edit_sessions" ALTER COLUMN "entity_id" DROP NOT NULL;--> statement-breakpoint
-- The document check below leaves this null only together with the document.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "desktop_edit_sessions" ALTER COLUMN "base_version_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "desktop_edit_sessions" ADD COLUMN "close_reason" text;--> statement-breakpoint
ALTER TABLE "desktop_edit_sessions" ADD CONSTRAINT "desktop_edit_sessions_close_reason_check"
  CHECK ("close_reason" IS NULL OR ("status" = 'revoked' AND "close_reason" in ('access_removed', 'version_withdrawn', 'document_deleted'))) NOT VALID;--> statement-breakpoint
ALTER TABLE "desktop_edit_sessions" ADD CONSTRAINT "desktop_edit_sessions_document_check"
  CHECK (("entity_id" IS NOT NULL AND "base_version_id" IS NOT NULL) OR ("entity_id" IS NULL AND "base_version_id" IS NULL AND "status" = 'revoked')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts draft_kept; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check"
  CHECK ("kind" in ('mention', 'comment', 'chat_comment', 'chat_shared', 'task_assigned', 'inbox_item_passed_on', 'request_accepted', 'request_declined', 'request_reopened', 'report_export_succeeded', 'report_export_failed', 'flow_run_completed', 'flow_run_failed', 'flow_run_awaiting_approval', 'local_run_limit_reset', 'inbound_email_refused', 'draft_kept', 'announcement')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the pointer check is immediately replaced by a wider NOT VALID check that also accepts recovery_draft; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_entity_type_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_entity_type_check"
  CHECK ("entity_type" is null or "entity_type" in ('chat_thread', 'correspondence_drop', 'document', 'entity', 'flow_run', 'recovery_draft', 'report_export', 'signal', 'task')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts draft_kept; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "owed_work" DROP CONSTRAINT IF EXISTS "owed_work_kind_check";--> statement-breakpoint
ALTER TABLE "owed_work" ADD CONSTRAINT "owed_work_kind_check"
  CHECK ("kind" IN ('upload_flows', 'version_diff', 'list_comment_mention', 'mcp_token_revocation', 'task_assigned', 'task_comment_mention', 'task_comment', 'chat_comment_mention', 'chat_comment', 'chat_shared', 'document_comment_mention', 'signal_event', 'held_upload', 'draft_kept')) NOT VALID;
