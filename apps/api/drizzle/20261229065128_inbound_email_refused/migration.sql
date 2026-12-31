SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "correspondence_drop_logs" ADD COLUMN IF NOT EXISTS "attachment_name" text;--> statement-breakpoint
ALTER TABLE "correspondence_drop_logs" ADD COLUMN IF NOT EXISTS "notice_key" text;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the reason check is immediately replaced by a wider NOT VALID check that also accepts check_unavailable; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "correspondence_drop_logs" DROP CONSTRAINT IF EXISTS "correspondence_drop_logs_reason_check";--> statement-breakpoint
ALTER TABLE "correspondence_drop_logs" ADD CONSTRAINT "correspondence_drop_logs_reason_check"
  CHECK ("reason" in ('unknown_recipient', 'revoked_address', 'unauthorized_sender', 'authentication_failed', 'message_too_large', 'attachment_rejected', 'malformed_message', 'check_unavailable')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts inbound_email_refused; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check"
  CHECK ("kind" in ('mention', 'comment', 'chat_comment', 'chat_shared', 'task_assigned', 'inbox_item_passed_on', 'request_accepted', 'request_declined', 'request_reopened', 'report_export_succeeded', 'report_export_failed', 'flow_run_completed', 'flow_run_failed', 'flow_run_awaiting_approval', 'local_run_limit_reset', 'inbound_email_refused', 'announcement')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the pointer check is immediately replaced by a wider NOT VALID check that also accepts correspondence_drop; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_entity_type_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_entity_type_check"
  CHECK ("entity_type" is null or "entity_type" in ('chat_thread', 'correspondence_drop', 'document', 'entity', 'flow_run', 'report_export', 'signal', 'task')) NOT VALID;
