SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A synced link whose newer SharePoint file cannot become a document version
-- records why, and waits for SharePoint to hold another version. No existing
-- link is `pull_failed`, so the widened checks hold for every row.
ALTER TABLE "sharepoint_file_links" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_failure_code_check" CHECK ("failure_code" IN ('not_a_file', 'file_too_large', 'file_rejected', 'file_unreadable', 'document_unavailable')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing status and adds pull_failed. A failed migration rolls back both statements.
ALTER TABLE "sharepoint_file_links" DROP CONSTRAINT "sharepoint_file_links_status_check";--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_status_check" CHECK ("status" IN ('in_sync', 'remote_ahead', 'remote_unavailable', 'access_lost', 'pull_failed')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing row and adds the pull_failed shape. A failed migration rolls back both statements.
ALTER TABLE "sharepoint_file_links" DROP CONSTRAINT "sharepoint_file_links_status_fields_check";--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_status_fields_check" CHECK (("status" = 'in_sync' AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "observed_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'remote_ahead' AND "seen_etag" IS NOT NULL AND "seen_at" IS NOT NULL AND "observed_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'remote_unavailable' AND "observed_at" IS NOT NULL AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'access_lost' AND "observed_at" IS NOT NULL AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'pull_failed' AND "seen_etag" IS NOT NULL AND "seen_at" IS NOT NULL AND "failure_code" IS NOT NULL AND "observed_at" IS NULL) OR ("status" NOT IN ('in_sync', 'remote_ahead', 'remote_unavailable', 'access_lost', 'pull_failed'))) NOT VALID;
