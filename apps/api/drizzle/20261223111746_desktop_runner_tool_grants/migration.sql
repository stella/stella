SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- The stella tool calls a local run's approval cards asked about, and the
-- member's approval of each. Reached only through the table owner, like the
-- other desktop runner tables, and deleted with the run.
CREATE TABLE "desktop_runner_tool_grants" (
  "run_id" uuid NOT NULL,
  "request_id" uuid NOT NULL,
  "tool_name" varchar(128) NOT NULL,
  "arguments_hash" varchar(64) NOT NULL,
  "approved_at" timestamptz,
  "used_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "desktop_runner_tool_grants_pkey" PRIMARY KEY ("run_id", "request_id"),
  CONSTRAINT "desktop_runner_tool_grants_run_id_desktop_runner_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "desktop_runner_runs"("run_id") ON DELETE cascade,
  CONSTRAINT "desktop_runner_tool_grants_hash_check" CHECK ("arguments_hash" ~ '^[0-9a-f]{64}$')
);--> statement-breakpoint

ALTER TABLE "desktop_runner_tool_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "desktop_runner_tool_grants" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "desktop_runner_tool_grants_owner_access" ON "desktop_runner_tool_grants" FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.desktop_runner_tool_grants'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.desktop_runner_tool_grants'::regclass));--> statement-breakpoint
CREATE POLICY "auth_no_stella_access" ON "desktop_runner_tool_grants" FOR ALL TO "stella" USING (false) WITH CHECK (false);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "desktop_runner_tool_grants" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "desktop_runner_tool_grants" FROM stella;
