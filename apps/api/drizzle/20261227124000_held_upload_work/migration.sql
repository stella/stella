SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts held_upload; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "owed_work" DROP CONSTRAINT IF EXISTS "owed_work_kind_check";--> statement-breakpoint
ALTER TABLE "owed_work" ADD CONSTRAINT "owed_work_kind_check"
  CHECK ("kind" IN ('upload_flows', 'version_diff', 'list_comment_mention', 'mcp_token_revocation', 'task_assigned', 'task_comment_mention', 'task_comment', 'chat_comment_mention', 'chat_comment', 'chat_shared', 'document_comment_mention', 'signal_event', 'held_upload')) NOT VALID;
