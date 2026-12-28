-- What a connected service returned itself may go back to it. The connection
-- counts the accounts it has held, since a member who connects again keeps the
-- row; one table keeps which placeholder stands for a value of which source,
-- the other what a waiting call will send. Both tables are new and empty, so
-- their keys check no row; the column has a constant default and rewrites none.
-- Every lock is awaited no longer than the lock timeout.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "mcp_user_connections" ADD COLUMN "account_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE TABLE "chat_placeholder_origins" (
	"thread_id" uuid NOT NULL,
	"label" varchar(64) NOT NULL,
	"number" bigint NOT NULL,
	"source_key" varchar(64) NOT NULL,
	"connection_id" uuid NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "chat_placeholder_origins_pkey" PRIMARY KEY ("thread_id", "label", "number", "source_key")
);--> statement-breakpoint
ALTER TABLE "chat_placeholder_origins" ADD CONSTRAINT "chat_placeholder_origins_placeholder_fkey" FOREIGN KEY ("thread_id", "label", "number") REFERENCES "chat_thread_placeholders"("thread_id", "label", "number") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_placeholder_origins" ADD CONSTRAINT "chat_placeholder_origins_connection_id_mcp_user_connections_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_user_connections"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "chat_placeholder_origins_connection_id_idx" ON "chat_placeholder_origins" ("connection_id");--> statement-breakpoint
ALTER TABLE "chat_placeholder_origins" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_placeholder_origins" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "chat_placeholder_origins" TO stella;--> statement-breakpoint
CREATE POLICY "chat_placeholder_origin_select" ON "chat_placeholder_origins" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_placeholder_origins.thread_id
      AND ct.user_id = (SELECT current_setting(
        'app.user_id', true
      ))
      AND ct.organization_id = (SELECT current_setting(
        'app.organization_id', true
      ))
      AND (ct.workspace_id IS NULL OR CASE
  WHEN ct.workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE ct.workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
  WHERE scoped_workspace.workspace_id IS NULL
    OR NOT (
      scoped_workspace.workspace_id = ANY(
        COALESCE(
          NULLIF(
            (SELECT pg_catalog.current_setting(
              'app.workspace_ids', true
            )),
            ''
          )::uuid[],
          ARRAY[]::uuid[]
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.stella_authorized_workspaces aw
        WHERE aw.authorized_workspace_id = scoped_workspace.workspace_id
          AND aw.workspace_status <> 'deleting'
      )
    )
)
      )
  )
));--> statement-breakpoint
CREATE POLICY "chat_placeholder_origin_insert" ON "chat_placeholder_origins" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_placeholder_origins.thread_id
      AND ct.user_id = (SELECT current_setting(
        'app.user_id', true
      ))
      AND ct.organization_id = (SELECT current_setting(
        'app.organization_id', true
      ))
      AND (ct.workspace_id IS NULL OR CASE
  WHEN ct.workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE ct.workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
  WHERE scoped_workspace.workspace_id IS NULL
    OR NOT (
      scoped_workspace.workspace_id = ANY(
        COALESCE(
          NULLIF(
            (SELECT pg_catalog.current_setting(
              'app.workspace_ids', true
            )),
            ''
          )::uuid[],
          ARRAY[]::uuid[]
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.stella_authorized_workspaces aw
        WHERE aw.authorized_workspace_id = scoped_workspace.workspace_id
          AND aw.workspace_status <> 'deleting'
      )
    )
)
      )
  )
));--> statement-breakpoint
CREATE TABLE "chat_waiting_call_inputs" (
	"turn_id" uuid NOT NULL,
	"tool_call_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"source_key" varchar(64) NOT NULL,
	"input_json" text NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "chat_waiting_call_inputs_pkey" PRIMARY KEY ("turn_id", "tool_call_id")
);--> statement-breakpoint
ALTER TABLE "chat_waiting_call_inputs" ADD CONSTRAINT "chat_waiting_call_inputs_turn_id_chat_turns_id_fkey" FOREIGN KEY ("turn_id") REFERENCES "chat_turns"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_waiting_call_inputs" ADD CONSTRAINT "chat_waiting_call_inputs_thread_id_chat_threads_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "chat_waiting_call_inputs_thread_id_idx" ON "chat_waiting_call_inputs" ("thread_id", "tool_call_id");--> statement-breakpoint
-- Not forced: the function below deletes as the table's owner.
ALTER TABLE "chat_waiting_call_inputs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "chat_waiting_call_inputs" TO stella;--> statement-breakpoint
CREATE POLICY "chat_waiting_call_input_select" ON "chat_waiting_call_inputs" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_waiting_call_inputs.thread_id
      AND ct.user_id = (SELECT current_setting(
        'app.user_id', true
      ))
      AND ct.organization_id = (SELECT current_setting(
        'app.organization_id', true
      ))
      AND (ct.workspace_id IS NULL OR CASE
  WHEN ct.workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE ct.workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
  WHERE scoped_workspace.workspace_id IS NULL
    OR NOT (
      scoped_workspace.workspace_id = ANY(
        COALESCE(
          NULLIF(
            (SELECT pg_catalog.current_setting(
              'app.workspace_ids', true
            )),
            ''
          )::uuid[],
          ARRAY[]::uuid[]
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.stella_authorized_workspaces aw
        WHERE aw.authorized_workspace_id = scoped_workspace.workspace_id
          AND aw.workspace_status <> 'deleting'
      )
    )
)
      )
  )
));--> statement-breakpoint
CREATE POLICY "chat_waiting_call_input_insert" ON "chat_waiting_call_inputs" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_waiting_call_inputs.thread_id
      AND ct.user_id = (SELECT current_setting(
        'app.user_id', true
      ))
      AND ct.organization_id = (SELECT current_setting(
        'app.organization_id', true
      ))
      AND (ct.workspace_id IS NULL OR CASE
  WHEN ct.workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE ct.workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
  WHERE scoped_workspace.workspace_id IS NULL
    OR NOT (
      scoped_workspace.workspace_id = ANY(
        COALESCE(
          NULLIF(
            (SELECT pg_catalog.current_setting(
              'app.workspace_ids', true
            )),
            ''
          )::uuid[],
          ARRAY[]::uuid[]
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.stella_authorized_workspaces aw
        WHERE aw.authorized_workspace_id = scoped_workspace.workspace_id
          AND aw.workspace_status <> 'deleting'
      )
    )
)
      )
  )
));--> statement-breakpoint
CREATE POLICY "chat_waiting_call_input_delete" ON "chat_waiting_call_inputs" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_waiting_call_inputs.thread_id
      AND ct.user_id = (SELECT current_setting(
        'app.user_id', true
      ))
      AND ct.organization_id = (SELECT current_setting(
        'app.organization_id', true
      ))
      AND (ct.workspace_id IS NULL OR CASE
  WHEN ct.workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE ct.workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
  WHERE scoped_workspace.workspace_id IS NULL
    OR NOT (
      scoped_workspace.workspace_id = ANY(
        COALESCE(
          NULLIF(
            (SELECT pg_catalog.current_setting(
              'app.workspace_ids', true
            )),
            ''
          )::uuid[],
          ARRAY[]::uuid[]
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.stella_authorized_workspaces aw
        WHERE aw.authorized_workspace_id = scoped_workspace.workspace_id
          AND aw.workspace_status <> 'deleting'
      )
    )
)
      )
  )
));--> statement-breakpoint
-- A turn ends in many places and for whoever ends it: its owner, a co-worker
-- whose message replaces it, or the reaper. None of them needs to read what a
-- call would have sent to have it deleted.
-- stella-migration-safety: reviewed security-definer - deletes only the rows of NEW.id, the turn the caller itself just ended; search_path is pinned to pg_catalog, pg_temp and execute is revoked from PUBLIC
CREATE FUNCTION public."stella_end_chat_waiting_call_inputs"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
	DELETE FROM public.chat_waiting_call_inputs AS waiting
	WHERE waiting.turn_id = NEW.id;
	RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public."stella_end_chat_waiting_call_inputs"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "chat_turns_end_waiting_call_inputs"
AFTER UPDATE OF "settled_at"
ON public."chat_turns"
FOR EACH ROW
WHEN (OLD."settled_at" IS NULL AND NEW."settled_at" IS NOT NULL)
EXECUTE FUNCTION public."stella_end_chat_waiting_call_inputs"();
