SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Whether notification emails and push alerts leave out what they are about, for the whole organization.
ALTER TABLE "organization_settings" ADD COLUMN "notification_details_hidden" boolean DEFAULT false NOT NULL;
