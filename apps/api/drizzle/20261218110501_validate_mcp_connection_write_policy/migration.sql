SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "mcp_user_connections" VALIDATE CONSTRAINT "mcp_user_connections_write_policy_check";
