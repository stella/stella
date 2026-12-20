SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Per-connection write policy for external MCP connectors: read_only hides non-read-only tools, ask_before_writing keeps per-call approval on non-read-only tools even when the connector has a standing grant, allow_writes lets standing grants cover writes too.
ALTER TABLE "mcp_user_connections" ADD COLUMN "write_policy" text DEFAULT 'ask_before_writing' NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_user_connections" ADD CONSTRAINT "mcp_user_connections_write_policy_check" CHECK ("mcp_user_connections"."write_policy" IN ('read_only', 'ask_before_writing', 'allow_writes')) NOT VALID;
