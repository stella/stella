SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- The document a local run may suggest changes to, and the changes it asked
-- the page showing that document to make. The calls are reached only through
-- the table owner, like the other desktop runner tables, and deleted with the
-- run.
ALTER TABLE "desktop_runner_runs" ADD COLUMN "open_document" jsonb;--> statement-breakpoint

CREATE TABLE "desktop_runner_document_calls" (
  "id" uuid NOT NULL,
  "run_id" uuid NOT NULL,
  "tool_name" varchar(128) NOT NULL,
  "arguments_hash" varchar(64) NOT NULL,
  "arguments_encrypted" bytea NOT NULL,
  "arguments_iv" bytea NOT NULL,
  "state" text NOT NULL,
  "claim_id" uuid,
  "decline_reason" text,
  "result_encrypted" bytea,
  "result_iv" bytea,
  "suggestion_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "claimed_at" timestamptz,
  "settled_at" timestamptz,
  CONSTRAINT "desktop_runner_document_calls_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "desktop_runner_document_calls_run_id_desktop_runner_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "desktop_runner_runs"("run_id") ON DELETE cascade,
  CONSTRAINT "desktop_runner_document_calls_hash_check" CHECK ("arguments_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "desktop_runner_document_calls_state_check" CHECK ("state" IN ('open','claimed','answered','closed')),
  CONSTRAINT "desktop_runner_document_calls_decline_check" CHECK ("decline_reason" IN ('other_document','other_version','view_only')),
  CONSTRAINT "desktop_runner_document_calls_claim_check" CHECK (("claim_id" IS NOT NULL) = ("state" IN ('claimed','answered')) AND ("claim_id" IS NULL) = ("claimed_at" IS NULL)),
  CONSTRAINT "desktop_runner_document_calls_result_check" CHECK (("result_encrypted" IS NOT NULL) = ("state" = 'answered') AND ("result_encrypted" IS NULL) = ("result_iv" IS NULL)),
  CONSTRAINT "desktop_runner_document_calls_settled_check" CHECK (("settled_at" IS NOT NULL) = ("state" IN ('answered','closed')))
);--> statement-breakpoint

CREATE INDEX "desktop_runner_document_calls_run_idx" ON "desktop_runner_document_calls" ("run_id","tool_name","arguments_hash","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "desktop_runner_document_calls_live_idx" ON "desktop_runner_document_calls" ("run_id","tool_name","arguments_hash") WHERE "state" IN ('open','claimed');--> statement-breakpoint

ALTER TABLE "desktop_runner_document_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "desktop_runner_document_calls" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "desktop_runner_document_calls_owner_access" ON "desktop_runner_document_calls" FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.desktop_runner_document_calls'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.desktop_runner_document_calls'::regclass));--> statement-breakpoint
CREATE POLICY "auth_no_stella_access" ON "desktop_runner_document_calls" FOR ALL TO "stella" USING (false) WITH CHECK (false);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "desktop_runner_document_calls" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "desktop_runner_document_calls" FROM stella;
