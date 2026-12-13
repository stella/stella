SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Whether bringing a SharePoint file into a matter asks the member to confirm
-- who will be able to read it there. Every organization starts with 'off'.
ALTER TABLE "organization_settings"
  ADD COLUMN "sharepoint_access_policy" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_sharepoint_access_policy_check" CHECK ("sharepoint_access_policy" IN ('off', 'warn')) NOT VALID;
