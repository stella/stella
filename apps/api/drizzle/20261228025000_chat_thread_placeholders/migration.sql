-- The placeholders an anonymized chat has sent in place of values. A
-- placeholder names one value for as long as the chat lives, so its label and
-- number are the key and the rows never change: the table grants no UPDATE or
-- DELETE and has no policy for them; a thread's rows go with it through the
-- cascading foreign key. The table is new and empty: its key to chat_threads
-- checks no row, and waits for its lock no longer than the lock timeout.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_thread_placeholders" (
	"thread_id" uuid NOT NULL,
	"label" varchar(64) NOT NULL,
	"number" bigint NOT NULL,
	"original" text NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "chat_thread_placeholders_pkey" PRIMARY KEY ("thread_id", "label", "number"),
	CONSTRAINT "chat_thread_placeholders_label_check" CHECK ("label" ~ '^[A-Z][A-Z0-9_]*$'),
	CONSTRAINT "chat_thread_placeholders_number_check" CHECK ("number" BETWEEN 1 AND 9007199254740991)
);--> statement-breakpoint
ALTER TABLE "chat_thread_placeholders" ADD CONSTRAINT "chat_thread_placeholders_thread_id_chat_threads_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_thread_placeholders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- The table owner writes nothing here, so forced row security leaves it no
-- policy of its own.
ALTER TABLE "chat_thread_placeholders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "chat_thread_placeholders" TO stella;--> statement-breakpoint
CREATE POLICY "chat_thread_placeholder_select" ON "chat_thread_placeholders" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_thread_placeholders.thread_id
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
      AND (
  ct.user_id = (SELECT current_setting(
    'app.user_id', true
  ))
  OR (
    EXISTS (
  SELECT 1 FROM chat_thread_shares cts
  WHERE cts.thread_id = ct.id
    AND cts.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND cts.role = 'cowork'
    AND (
      (cts.target_kind = 'member' AND cts.user_id = (SELECT current_setting(
        'app.user_id', true
      )))
      OR (cts.target_kind = 'matter' AND cts.workspace_id = ct.workspace_id)
    )
)
    AND (
      cardinality(ct.context_matter_ids) = 0
      OR NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(ct.context_matter_ids) AS scoped_workspace(workspace_id)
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
)
  )
));--> statement-breakpoint
CREATE POLICY "chat_thread_placeholder_insert" ON "chat_thread_placeholders" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_thread_placeholders.thread_id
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
      AND (
  ct.user_id = (SELECT current_setting(
    'app.user_id', true
  ))
  OR (
    EXISTS (
  SELECT 1 FROM chat_thread_shares cts
  WHERE cts.thread_id = ct.id
    AND cts.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND cts.role = 'cowork'
    AND (
      (cts.target_kind = 'member' AND cts.user_id = (SELECT current_setting(
        'app.user_id', true
      )))
      OR (cts.target_kind = 'matter' AND cts.workspace_id = ct.workspace_id)
    )
)
    AND (
      cardinality(ct.context_matter_ids) = 0
      OR NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(ct.context_matter_ids) AS scoped_workspace(workspace_id)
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
)
  )
));
