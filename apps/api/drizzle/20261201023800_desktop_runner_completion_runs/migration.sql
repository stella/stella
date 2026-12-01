SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- What a run is: a chat turn, or a completion that answers the messages it
-- was given with no tools, folder or MCP token. Every stored run is a chat
-- run, so the column defaults to it; a constant default rewrites no row, and
-- the previous release's inserts, which name no kind, stay valid.
ALTER TABLE "desktop_runner_runs"
  ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'chat' NOT NULL;--> statement-breakpoint
-- A completion belongs to no chat and works in no linked folder. Every stored
-- row is a chat run and satisfies it; desktop_runner_runs holds few rows
-- (ended runs are pruned), so validating it here reads them within the
-- timeouts above.
ALTER TABLE "desktop_runner_runs"
  -- squawk-ignore constraint-missing-not-valid
  ADD CONSTRAINT "desktop_runner_runs_kind_check"
  CHECK ("kind" IN ('chat','completion') AND ("kind" = 'chat' OR ("chat_thread_id" IS NULL AND "chat_turn_id" IS NULL AND "linked_folder_id" IS NULL)));
