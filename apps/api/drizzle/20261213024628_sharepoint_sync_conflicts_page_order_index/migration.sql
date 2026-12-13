SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A document's conflict list filters on workspace, document and status and
-- pages newest first by (created_at, id): the index now ends with that page
-- order, so each page is one index range.
-- squawk-ignore require-concurrent-index-deletion -- rebuilt in this transaction; sharepoint_sync_conflicts holds one row per version SharePoint refused, and the one-second lock timeout bounds the wait
DROP INDEX "sharepoint_sync_conflicts_workspace_entity_status_idx";--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- built over the few conflict rows within the five-second statement timeout
CREATE INDEX "sharepoint_sync_conflicts_workspace_entity_status_idx" ON "sharepoint_sync_conflicts" ("workspace_id","entity_id","status","created_at","id");
