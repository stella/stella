SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The index of a matter's entries without a stored
-- category, `audit_logs_org_workspace_uncategorized_created_id_idx`, partial on
-- `activity_category`, is declared in src/db/schema/contacts.ts and built
-- concurrently after deploy by its online migration entry,
-- src/db/online-migration-entries/indexes-audit-logs-org-workspace-uncategorized-created-id-idx.ts.
-- This migration records the schema change and introduces that entry.
