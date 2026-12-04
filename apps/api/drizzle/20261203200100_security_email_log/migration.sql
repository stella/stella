SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint

CREATE TABLE "security_email_log" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "outcome" text NOT NULL,
  "provider_message_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "security_email_log_kind_check" CHECK ("security_email_log"."kind" IN ('new_device_sign_in', 'two_factor_enabled', 'two_factor_disabled', 'two_factor_backup_codes_regenerated', 'sign_in_method_unlinked', 'organization_role_elevated')),
  CONSTRAINT "security_email_log_outcome_check" CHECK ("security_email_log"."outcome" IN ('accepted', 'accepted_untracked', 'skipped', 'failed'))
);--> statement-breakpoint
CREATE INDEX "security_email_log_user_created_idx" ON "security_email_log" USING btree ("user_id", "created_at");--> statement-breakpoint
CREATE INDEX "security_email_log_created_at_idx" ON "security_email_log" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "security_email_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "auth_no_stella_access" ON "security_email_log" AS PERMISSIVE FOR ALL TO "stella" USING (false) WITH CHECK (false);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "security_email_log" FROM stella;
