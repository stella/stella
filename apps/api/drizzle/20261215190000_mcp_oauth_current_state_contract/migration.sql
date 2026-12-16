SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint

-- Hold writers off from the cleanup to the index build, so neither waits on a
-- row lock the other holds. Reads continue; the table holds only short-lived
-- pending authorizations.
LOCK TABLE "mcp_oauth_state" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint

-- Every writer replaces a user's earlier attempt on a connector atomically.
-- Remove the attempts an earlier writer may have left beside a newer one.
-- stella-migration-safety: reviewed delete-data - superseded OAuth attempts are ephemeral; rollback does not restore them, and users can restart authorization
DELETE FROM "mcp_oauth_state" AS older
USING "mcp_oauth_state" AS newer
WHERE older."organization_id" = newer."organization_id"
  AND older."connector_id" = newer."connector_id"
  AND older."user_id" = newer."user_id"
  AND (older."created_at", older."state") < (newer."created_at", newer."state");--> statement-breakpoint

-- stella-migration-safety: reviewed add-unique-constraint - writers: apps/api/src/handlers/mcp-connectors/connect.ts; it deletes the user's earlier attempt on the connector and inserts the new one under one aggregate lock, so no writer stores a second row; dropping the index is the rollback
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX "mcp_oauth_state_org_connector_user_uidx"
  ON "mcp_oauth_state" ("organization_id", "connector_id", "user_id");
