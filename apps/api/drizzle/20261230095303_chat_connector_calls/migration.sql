-- What a connected service returned itself may go back to it. The connection
-- counts the accounts it has held, since a member who connects again keeps the
-- row, and names the credential known to be the account's; one table keeps
-- which placeholder stands for a value of which source, the other what a
-- waiting call will send. Both tables are new and empty, so their keys check no
-- row; one column has a constant default, the other none, and neither rewrites
-- a row. Every lock is awaited no longer than the lock timeout.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_placeholder_origins" (
	"thread_id" uuid NOT NULL,
	"label" varchar(64) NOT NULL,
	"number" bigint NOT NULL,
	"source_key" varchar(64) NOT NULL,
	"connection_id" uuid,
	"value" text NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "chat_placeholder_origins_pkey" PRIMARY KEY ("thread_id", "label", "number", "source_key")
);--> statement-breakpoint
CREATE INDEX "chat_placeholder_origins_connection_id_idx" ON "chat_placeholder_origins" ("connection_id");--> statement-breakpoint
-- Not forced: a function below deletes as the table's owner.
ALTER TABLE "chat_placeholder_origins" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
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
	"id" uuid PRIMARY KEY,
	"turn_id" uuid NOT NULL,
	"tool_call_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"source_key" varchar(64) NOT NULL,
	"input_json" text,
	"state" varchar(16) NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "chat_waiting_call_inputs_state_check" CHECK ("state" IN ('waiting', 'taken', 'withdrawn')),
	CONSTRAINT "chat_waiting_call_inputs_waiting_check" CHECK ("state" <> 'waiting' OR "input_json" IS NOT NULL)
);--> statement-breakpoint
CREATE UNIQUE INDEX "chat_waiting_call_inputs_call_uidx" ON "chat_waiting_call_inputs" ("turn_id", "tool_call_id") WHERE "state" <> 'withdrawn';--> statement-breakpoint
CREATE INDEX "chat_waiting_call_inputs_thread_id_idx" ON "chat_waiting_call_inputs" ("thread_id", "turn_id", "tool_call_id");--> statement-breakpoint
-- Not forced: a function below deletes as the table's owner.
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
-- Whether an active legal hold retains the chat, for a deletion that runs
-- inside another write. The rule is `stella_hold_retains_chat_threads`, read
-- after sharing the organization's hold fence (`LEGAL_HOLD_ORGANIZATION_LOCK_NAMESPACE`
-- in aggregate-lock.ts), as every deletion that asks. Its caller already
-- holds rows the fence goes before, so it never waits: while a hold is being
-- placed or released the chat counts as retained. A fence that an unrelated
-- hold keeps busy may so keep a value of a chat that no hold retains: it goes
-- with the chat, and nobody gets it.
CREATE FUNCTION public."stella_chat_retained_now"(p_organization_id text, p_thread_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
	IF NOT pg_try_advisory_xact_lock_shared(19054, hashtext(p_organization_id)) THEN
		RETURN true;
	END IF;
	RETURN EXISTS (
		SELECT 1 FROM public.legal_holds AS hold
		WHERE hold.organization_id = p_organization_id
			AND hold.released_at IS NULL
			AND public.stella_hold_retains_chat_threads(hold.id, ARRAY[p_thread_id])
	);
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public."stella_chat_retained_now"(text, uuid) FROM PUBLIC;--> statement-breakpoint
-- A turn ends in many places and for whoever ends it: its owner, a co-worker
-- whose message replaces it, or the reaper. None of them needs to read what a
-- call would have sent to have it deleted.
-- stella-migration-safety: reviewed security-definer - deletes or settles only the rows of the one turn the caller itself just ended or deleted; search_path is pinned to pg_catalog, pg_temp and execute is revoked from PUBLIC
CREATE FUNCTION public."stella_end_chat_waiting_call_inputs"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
	ended record;
BEGIN
	IF TG_OP = 'DELETE' THEN
		ended := OLD;
	ELSE
		ended := NEW;
	END IF;
	IF NOT EXISTS (
		SELECT 1 FROM public.chat_waiting_call_inputs AS waiting
		WHERE waiting.thread_id = ended.thread_id AND waiting.turn_id = ended.id
	) THEN
		RETURN NULL;
	END IF;
	IF public.stella_chat_retained_now(ended.organization_id, ended.thread_id) THEN
		UPDATE public.chat_waiting_call_inputs AS waiting
		SET state = 'withdrawn'
		WHERE waiting.thread_id = ended.thread_id
			AND waiting.turn_id = ended.id
			AND waiting.state = 'waiting';
	ELSE
		DELETE FROM public.chat_waiting_call_inputs AS waiting
		WHERE waiting.thread_id = ended.thread_id AND waiting.turn_id = ended.id;
	END IF;
	RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public."stella_end_chat_waiting_call_inputs"() FROM PUBLIC;--> statement-breakpoint
-- What a service returned goes with the connection it came through.
-- stella-migration-safety: reviewed security-definer - deletes only the rows of OLD.id, the connection the caller itself deletes; search_path is pinned to pg_catalog, pg_temp and execute is revoked from PUBLIC
CREATE FUNCTION public."stella_end_chat_placeholder_origins"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
	WITH chats AS MATERIALIZED (
		SELECT DISTINCT origin.thread_id FROM public.chat_placeholder_origins AS origin
		WHERE origin.connection_id = OLD.id
	), free AS MATERIALIZED (
		SELECT chats.thread_id FROM chats
		WHERE NOT public.stella_chat_retained_now(OLD.organization_id, chats.thread_id)
	)
	DELETE FROM public.chat_placeholder_origins AS origin
	USING free
	WHERE origin.connection_id = OLD.id AND origin.thread_id = free.thread_id;
	RETURN OLD;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public."stella_end_chat_placeholder_origins"() FROM PUBLIC;--> statement-breakpoint
-- From here on tables that chats use are locked, in the order their writers
-- take them: the chat, its turns, its placeholders. A connection goes last: the
-- columns keep its readers out too, so its lock is held the shortest.
ALTER TABLE "chat_waiting_call_inputs" ADD CONSTRAINT "chat_waiting_call_inputs_thread_id_chat_threads_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "chat_turns_end_waiting_call_inputs"
AFTER UPDATE OF "settled_at"
ON public."chat_turns"
FOR EACH ROW
WHEN (OLD."settled_at" IS NULL AND NEW."settled_at" IS NOT NULL)
EXECUTE FUNCTION public."stella_end_chat_waiting_call_inputs"();--> statement-breakpoint
CREATE TRIGGER "chat_turns_delete_waiting_call_inputs"
AFTER DELETE
ON public."chat_turns"
FOR EACH ROW
EXECUTE FUNCTION public."stella_end_chat_waiting_call_inputs"();--> statement-breakpoint
ALTER TABLE "chat_placeholder_origins" ADD CONSTRAINT "chat_placeholder_origins_placeholder_fkey" FOREIGN KEY ("thread_id", "label", "number") REFERENCES "chat_thread_placeholders"("thread_id", "label", "number") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_user_connections" ADD COLUMN "account_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_user_connections" ADD COLUMN "account_credential_iv" bytea;--> statement-breakpoint
ALTER TABLE "chat_placeholder_origins" ADD CONSTRAINT "chat_placeholder_origins_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_user_connections"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE TRIGGER "mcp_user_connections_end_placeholder_origins"
BEFORE DELETE
ON public."mcp_user_connections"
FOR EACH ROW
EXECUTE FUNCTION public."stella_end_chat_placeholder_origins"();
