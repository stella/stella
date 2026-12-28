SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The inbox lists one row per item, and
-- `notifications_item_idx` finds an item's newer events. It is declared in
-- src/db/schema/notifications.ts and built concurrently after deploy by its
-- online migration entry in src/db/online-migration-entries/.
SELECT 1;
