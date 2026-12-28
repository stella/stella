SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts comment; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check"
  CHECK ("kind" in ('mention', 'comment', 'task_assigned', 'report_export_succeeded', 'report_export_failed', 'flow_run_completed', 'flow_run_failed', 'flow_run_awaiting_approval', 'local_run_limit_reset', 'announcement')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts task_comment; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "owed_work" DROP CONSTRAINT IF EXISTS "owed_work_kind_check";--> statement-breakpoint
ALTER TABLE "owed_work" ADD CONSTRAINT "owed_work_kind_check"
  CHECK ("kind" IN ('upload_flows', 'version_diff', 'list_comment_mention', 'mcp_token_revocation', 'task_assigned', 'task_comment_mention', 'task_comment')) NOT VALID;
