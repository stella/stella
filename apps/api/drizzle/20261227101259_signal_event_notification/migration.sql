SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts inbox_item_passed_on, request_accepted and request_declined; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check"
  CHECK ("kind" in ('mention', 'comment', 'chat_comment', 'chat_shared', 'task_assigned', 'inbox_item_passed_on', 'request_accepted', 'request_declined', 'report_export_succeeded', 'report_export_failed', 'flow_run_completed', 'flow_run_failed', 'flow_run_awaiting_approval', 'local_run_limit_reset', 'announcement')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the pointer check is immediately replaced by a wider NOT VALID check that also accepts signal; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_entity_type_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_entity_type_check"
  CHECK ("entity_type" is null or "entity_type" in ('chat_thread', 'document', 'entity', 'flow_run', 'report_export', 'signal', 'task')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts signal_event; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "owed_work" DROP CONSTRAINT IF EXISTS "owed_work_kind_check";--> statement-breakpoint
ALTER TABLE "owed_work" ADD CONSTRAINT "owed_work_kind_check"
  CHECK ("kind" IN ('upload_flows', 'version_diff', 'list_comment_mention', 'mcp_token_revocation', 'task_assigned', 'task_comment_mention', 'task_comment', 'chat_comment_mention', 'chat_comment', 'chat_shared', 'document_comment_mention', 'signal_event')) NOT VALID;
