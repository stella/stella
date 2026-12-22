SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "access_pause_id" text;--> statement-breakpoint
GRANT SELECT ("access_pause_id") ON TABLE "user" TO stella;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Replace the check atomically with its expanded set; existing values remain valid. Failure before commit restores the original check; retry after commit recreates the same expanded check.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "account_audit_logs" DROP CONSTRAINT IF EXISTS "account_audit_logs_event_type_check";--> statement-breakpoint
ALTER TABLE "account_audit_logs" ADD CONSTRAINT "account_audit_logs_event_type_check"
  CHECK ("event_type" IN ('account.data_export.requested', 'account.data_export.ready', 'account.data_export.downloaded', 'account.data_export.expired', 'account.sign_in_method.disconnected', 'account.oauth_connection.disconnected', 'account.sign_in.review_requested', 'account.sign_in.confirmed', 'account.sign_in.confirmation_undone', 'account.access.paused', 'account.access.resumed', 'organization.created', 'organization.evaluation.started')) NOT VALID;
