SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Requests stored before this column keep null and stay approvable.
ALTER TABLE "organization_sso_pending_member"
  ADD COLUMN "requested_through" text;--> statement-breakpoint
ALTER TABLE "organization_sso_pending_member"
  ADD CONSTRAINT "organization_sso_pending_member_requested_through_check"
  CHECK ("requested_through" IN ('company_sign_in', 'auto_connect')) NOT VALID;
