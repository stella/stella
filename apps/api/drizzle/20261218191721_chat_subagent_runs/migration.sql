-- Delegated subagent runs of a chat, kept so the member who started one can
-- continue it from the same chat with its transcript. A new table: nothing
-- existing reads or writes it. Rows expire through chat.sweepSubagentRuns.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_subagent_runs" (
  "id" uuid PRIMARY KEY NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "user_id" text NOT NULL,
  "thread_id" uuid NOT NULL,
  "workspace_id" uuid,
  "effort" text NOT NULL,
  "model_id" text,
  "status" text NOT NULL,
  "lease_token" uuid NOT NULL,
  "document_scope" text NOT NULL,
  "document_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
  "transcript" jsonb NOT NULL,
  "ref_bindings" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "read_document_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
  "read_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
  "read_attribution" text DEFAULT 'attributed' NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "chat_subagent_runs_status_check" CHECK ("chat_subagent_runs"."status" IN ('running', 'completed', 'needs_input', 'budget_exhausted', 'failed')),
  CONSTRAINT "chat_subagent_runs_effort_check" CHECK ("chat_subagent_runs"."effort" IN ('quick', 'standard', 'deep')),
  CONSTRAINT "chat_subagent_runs_document_scope_check" CHECK (("chat_subagent_runs"."document_scope" = 'listed') OR ("chat_subagent_runs"."document_scope" = 'all' AND cardinality("chat_subagent_runs"."document_ids") = 0)),
  CONSTRAINT "chat_subagent_runs_read_attribution_check" CHECK (("chat_subagent_runs"."read_attribution" = 'attributed') OR ("chat_subagent_runs"."read_attribution" = 'unattributable' AND cardinality("chat_subagent_runs"."read_document_ids") = 0 AND cardinality("chat_subagent_runs"."read_workspace_ids") = 0))
);--> statement-breakpoint
ALTER TABLE "chat_subagent_runs" ADD CONSTRAINT "chat_subagent_runs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_subagent_runs" ADD CONSTRAINT "chat_subagent_runs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_subagent_runs" ADD CONSTRAINT "chat_subagent_runs_thread_id_chat_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_subagent_runs" ADD CONSTRAINT "chat_subagent_runs_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "chat_subagent_runs_org_thread_idx" ON "chat_subagent_runs" USING btree ("organization_id","thread_id");--> statement-breakpoint
CREATE INDEX "chat_subagent_runs_user_idx" ON "chat_subagent_runs" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "chat_subagent_runs_workspace_idx" ON "chat_subagent_runs" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "chat_subagent_runs_updated_at_idx" ON "chat_subagent_runs" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "chat_subagent_runs_read_workspace_ids_idx" ON "chat_subagent_runs" USING gin ("read_workspace_ids");--> statement-breakpoint
ALTER TABLE "chat_subagent_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_subagent_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "chat_subagent_runs" TO stella;--> statement-breakpoint
CREATE POLICY "chat_subagent_runs_owner_access" ON "chat_subagent_runs" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_subagent_runs'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_subagent_runs'::regclass));--> statement-breakpoint
CREATE POLICY "chat_subagent_run_select" ON "chat_subagent_runs" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
  WHEN workspace_id = ANY(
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
  ELSE workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END) AND
  (
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_subagent_runs.thread_id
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
)
));--> statement-breakpoint
CREATE POLICY "chat_subagent_run_insert" ON "chat_subagent_runs" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
  WHEN workspace_id = ANY(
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
  ELSE workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END) AND
  (
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_subagent_runs.thread_id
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
)
));--> statement-breakpoint
CREATE POLICY "chat_subagent_run_update" ON "chat_subagent_runs" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
  WHEN workspace_id = ANY(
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
  ELSE workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END) AND
  (
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_subagent_runs.thread_id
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
)
)) WITH CHECK ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
  WHEN workspace_id = ANY(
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
  ELSE workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END) AND
  (
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_subagent_runs.thread_id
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
)
));--> statement-breakpoint
CREATE POLICY "chat_subagent_run_delete" ON "chat_subagent_runs" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
  WHEN workspace_id = ANY(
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
  ELSE workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END) AND
  (
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_subagent_runs.thread_id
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
)
));--> statement-breakpoint

-- Whether a legal hold retains one of the chats: the chat belongs to the held
-- matter or read it, or a message, file link or subagent run in it did. The
-- foreign keys of a deleted chat take all of these, whoever they belong to,
-- while row policies show a member only their own; the hold check reads them
-- the way the cascade does.
-- stella-migration-safety: reviewed security-definer - read-only function with a fixed search path ending in pg_temp and PUBLIC execute revoked; it answers one boolean for an active hold and chats of the hold's own organization that the caller already names, and returns no row content. Rollback drops the function after the application stops calling it.
CREATE FUNCTION "stella_hold_retains_chat_threads"(hold_id uuid, thread_ids uuid[]) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.legal_holds h
    LEFT JOIN public.entities held_entity ON held_entity.id = h.entity_id
    CROSS JOIN LATERAL (SELECT COALESCE(h.workspace_id, held_entity.workspace_id) AS id) matter
    JOIN public.chat_threads c
      ON c.id = ANY(thread_ids) AND c.organization_id = h.organization_id
    WHERE h.id = hold_id
      AND h.released_at IS NULL
      AND (
        c.workspace_id = matter.id
        OR c.data_workspace_ids @> ARRAY[matter.id]
        OR EXISTS (
          SELECT 1 FROM public.chat_messages m
          WHERE m.thread_id = c.id AND m.workspace_id = matter.id
        )
        OR EXISTS (
          SELECT 1 FROM public.file_chat_threads f
          WHERE f.chat_thread_id = c.id AND f.workspace_id = matter.id
        )
        -- A run whose reads were not recorded may have read any matter.
        OR EXISTS (
          SELECT 1 FROM public.chat_subagent_runs r
          WHERE r.organization_id = c.organization_id
            AND r.thread_id = c.id
            AND (
              r.read_attribution = 'unattributable'
              OR r.workspace_id = matter.id
              OR r.read_workspace_ids @> ARRAY[matter.id]
            )
        )
      )
  );
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "stella_hold_retains_chat_threads"(uuid, uuid[]) FROM PUBLIC;--> statement-breakpoint
-- The request role runs the chat hold check that calls this function.
GRANT EXECUTE ON FUNCTION "stella_hold_retains_chat_threads"(uuid, uuid[]) TO stella;--> statement-breakpoint

-- Which of the contacts a legal hold retains: the client and the linked
-- contacts of the held matter. The deleting member may not read that matter,
-- while a deleted contact's foreign keys reach it all the same.
-- stella-migration-safety: reviewed security-definer - read-only function with a fixed search path ending in pg_temp and PUBLIC execute revoked; it answers only which contact ids the caller itself passes an active hold of the same organization retains, and returns no row content. Rollback drops the function after the application stops calling it.
CREATE FUNCTION "stella_hold_retained_contacts"(hold_id uuid, contact_ids uuid[]) RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(array_agg(DISTINCT retained.contact_id), '{}'::uuid[])
  FROM public.legal_holds h
  LEFT JOIN public.entities held_entity ON held_entity.id = h.entity_id
  JOIN public.workspaces matter
    ON matter.id = COALESCE(h.workspace_id, held_entity.workspace_id)
    AND matter.organization_id = h.organization_id
  CROSS JOIN LATERAL (
    SELECT matter.client_id AS contact_id
    UNION ALL
    SELECT link.contact_id FROM public.workspace_contacts link
    WHERE link.workspace_id = matter.id
  ) retained
  WHERE h.id = hold_id
    AND h.released_at IS NULL
    AND retained.contact_id = ANY(contact_ids);
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "stella_hold_retained_contacts"(uuid, uuid[]) FROM PUBLIC;--> statement-breakpoint
-- The request role runs the contact hold check that calls this function.
GRANT EXECUTE ON FUNCTION "stella_hold_retained_contacts"(uuid, uuid[]) TO stella;
