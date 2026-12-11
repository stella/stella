-- requires: 20261120134500_sharepoint_calendar_capability
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Members may grant writing file content back to SharePoint only where the
-- organization opts in, and only beside the file-read opt-in.
ALTER TABLE "organization_settings"
  ADD COLUMN "sharepoint_file_write_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD CONSTRAINT "organization_settings_sharepoint_file_write_check" CHECK (NOT "sharepoint_file_write_enabled" OR "sharepoint_connection_enabled") NOT VALID;--> statement-breakpoint

-- Turning files off clears the write opt-in for every writer, older API tasks
-- that know nothing of it included, before the check above is evaluated.
-- The calendar opt-in keeps its rule: only a write that names its own
-- organization in the transaction-local marker retains it.
CREATE OR REPLACE FUNCTION public."sharepoint_legacy_disable_calendar"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $fence$
BEGIN
  NEW.sharepoint_file_write_enabled := false;
  IF pg_catalog.current_setting('app.microsoft365_capability_policy_org', true)
       IS DISTINCT FROM NEW.organization_id::text THEN
    NEW.microsoft365_calendar_read_enabled := false;
  END IF;
  RETURN NEW;
END;
$fence$;
