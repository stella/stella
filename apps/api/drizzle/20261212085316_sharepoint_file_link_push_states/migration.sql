SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A synced link records a push SharePoint refused: push_blocked when the
-- file was locked or Graph asked to wait, push_refused when the file changed
-- first. No existing link is in either state, so the widened checks hold
-- for every row; their online entry validates them.
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing status and adds the two push states. A failed migration rolls back both statements.
ALTER TABLE "sharepoint_file_links" DROP CONSTRAINT "sharepoint_file_links_status_check";--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_status_check" CHECK ("status" IN ('in_sync', 'remote_ahead', 'remote_unavailable', 'access_lost', 'pull_failed', 'push_blocked', 'push_refused')) NOT VALID;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - replaced in this transaction by a check that admits every existing row and adds the push shapes. A failed migration rolls back both statements.
ALTER TABLE "sharepoint_file_links" DROP CONSTRAINT "sharepoint_file_links_status_fields_check";--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_status_fields_check" CHECK (("status" = 'in_sync' AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "observed_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'remote_ahead' AND "seen_etag" IS NOT NULL AND "seen_at" IS NOT NULL AND "observed_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'remote_unavailable' AND "observed_at" IS NOT NULL AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'access_lost' AND "observed_at" IS NOT NULL AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'pull_failed' AND "seen_etag" IS NOT NULL AND "seen_at" IS NOT NULL AND "failure_code" IS NOT NULL AND "observed_at" IS NULL) OR ("status" = 'push_blocked' AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "observed_at" IS NULL AND "failure_code" IS NULL) OR ("status" = 'push_refused' AND "seen_etag" IS NULL AND "seen_at" IS NULL AND "observed_at" IS NULL AND "failure_code" IS NULL) OR ("status" NOT IN ('in_sync', 'remote_ahead', 'remote_unavailable', 'access_lost', 'pull_failed', 'push_blocked', 'push_refused'))) NOT VALID;
