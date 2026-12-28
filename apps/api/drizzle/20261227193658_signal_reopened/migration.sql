SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts request_reopened; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check"
  CHECK ("kind" in ('mention', 'comment', 'chat_comment', 'chat_shared', 'task_assigned', 'inbox_item_passed_on', 'request_accepted', 'request_declined', 'request_reopened', 'report_export_succeeded', 'report_export_failed', 'flow_run_completed', 'flow_run_failed', 'flow_run_awaiting_approval', 'local_run_limit_reset', 'announcement')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the type check is immediately replaced by a wider NOT VALID check that also accepts reopened; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "signal_events" DROP CONSTRAINT IF EXISTS "signal_events_type_check";--> statement-breakpoint
ALTER TABLE "signal_events" ADD CONSTRAINT "signal_events_type_check"
  CHECK ("type" in ('created', 'snoozed', 'unsnoozed', 'accepted', 'dismissed', 'assigned', 'reopened')) NOT VALID;
