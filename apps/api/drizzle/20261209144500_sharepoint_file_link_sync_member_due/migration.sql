SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Record the release that indexes synced links by organization, member and
-- due time. The online runner builds that index concurrently
-- (indexes-sharepoint-file-link-sync-member-due-idx), then drops the index on
-- due time alone it replaces (replacements-sharepoint-file-link-sync-due-idx).
SELECT 1;
