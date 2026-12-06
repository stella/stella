SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- What a rewrite (an edit or a regeneration) of a shared chat thread
-- replaced or removed, kept as it stood: one row per message, grouped by the
-- rewrite, with the person who sent the rewrite. Additive: one new table;
-- the chat message delete policy admits a writer's rewrite only of what that
-- rewrite kept in the same transaction; an answer's revision is written by
-- the sender of its turn, and a co-worker's edit may clear the thread's
-- recap.
-- Rows are appended with the rewrite and never change, so the table grants
-- no UPDATE or DELETE and has no policy for them; a thread's rows go with it
-- through the cascading foreign key.
CREATE TABLE "chat_message_rewrites" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rewrite_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"fate" varchar(16) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"role" varchar(16) NOT NULL,
	"author_user_id" text,
	"editor_user_id" text,
	"content" jsonb NOT NULL,
	"message_created_at" timestamptz NOT NULL,
	"created_at" timestamptz DEFAULT statement_timestamp() NOT NULL,
	"kept_in_transaction" bigint DEFAULT (pg_catalog.pg_current_xact_id()::text::bigint) NOT NULL,
	CONSTRAINT "chat_message_rewrites_fate_check" CHECK ("chat_message_rewrites"."fate" IN ('replaced', 'removed')),
	CONSTRAINT "chat_message_rewrites_kind_check" CHECK ("chat_message_rewrites"."kind" IN ('edit', 'regenerate'))
);
--> statement-breakpoint
ALTER TABLE "chat_message_rewrites" ADD CONSTRAINT "chat_message_rewrites_thread_id_chat_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_message_rewrites" ADD CONSTRAINT "chat_message_rewrites_author_user_id_user_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_message_rewrites" ADD CONSTRAINT "chat_message_rewrites_editor_user_id_user_id_fk" FOREIGN KEY ("editor_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX "chat_message_rewrites_thread_message_idx" ON "chat_message_rewrites" ("thread_id","message_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_message_rewrites_rewrite_idx" ON "chat_message_rewrites" ("rewrite_id");--> statement-breakpoint
CREATE INDEX "chat_message_rewrites_author_idx" ON "chat_message_rewrites" ("author_user_id");--> statement-breakpoint
CREATE INDEX "chat_message_rewrites_editor_idx" ON "chat_message_rewrites" ("editor_user_id");--> statement-breakpoint
ALTER TABLE "chat_message_rewrites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_message_rewrites" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "chat_message_rewrites" TO stella;--> statement-breakpoint
CREATE POLICY "chat_message_rewrite_owner" ON "chat_message_rewrites" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_message_rewrites'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_message_rewrites'::regclass));--> statement-breakpoint
CREATE POLICY "chat_message_rewrite_select" ON "chat_message_rewrites" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_message_rewrites.thread_id
      AND ct.organization_id = (SELECT current_setting(
        'app.organization_id', true
      ))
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
CREATE POLICY "chat_message_rewrite_insert" ON "chat_message_rewrites" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  chat_message_rewrites.editor_user_id = (SELECT current_setting(
    'app.user_id', true
  ))
  AND (
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_message_rewrites.thread_id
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

-- stella-migration-safety: reviewed alter-policy - a writer of a shared thread may delete another person's message only once their own rewrite has kept it in chat_message_rewrites in the same transaction; the owner and a message's own writer keep their access unchanged.
ALTER POLICY "chat_message_delete" ON "chat_messages" USING ((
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
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.organization_id = (SELECT current_setting(
        'app.organization_id', true
      ))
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
  ) AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND (
        ct.user_id = (SELECT current_setting(
          'app.user_id', true
        ))
        OR (
          (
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
          AND (
            chat_messages.user_id = (SELECT current_setting(
              'app.user_id', true
            ))
            OR EXISTS (
              SELECT 1 FROM chat_message_rewrites kept
              WHERE kept.thread_id = chat_messages.thread_id
                AND kept.message_id = chat_messages.id
                AND kept.editor_user_id = (SELECT current_setting(
                  'app.user_id', true
                ))
                AND kept.kept_in_transaction = (SELECT pg_catalog.pg_current_xact_id()::text::bigint)
            )
          )
        )
      )
  )
));--> statement-breakpoint

-- stella-migration-safety: reviewed alter-policy - an answer's revision is written by the sender of its turn while they may write the thread, or by the owner of a thread shared with no one; a shared thread's owner keeps their own answers, and the revision names its writer.
ALTER POLICY "chat_message_revision_insert" ON "chat_message_revisions" WITH CHECK ((
  EXISTS (
  SELECT 1 FROM chat_messages cm
  WHERE cm.id = chat_message_revisions.message_id
    AND cm.thread_id = chat_message_revisions.thread_id
    AND cm.workspace_id IS NOT DISTINCT FROM chat_message_revisions.workspace_id
    AND EXISTS (
      SELECT 1 FROM chat_threads ct
      WHERE ct.id = chat_message_revisions.thread_id
        AND ct.organization_id = (SELECT current_setting(
          'app.organization_id', true
        ))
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
) AND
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
  chat_message_revisions.created_by = (SELECT current_setting(
    'app.user_id', true
  )) AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    JOIN chat_messages cm ON cm.thread_id = ct.id
    WHERE ct.id = chat_message_revisions.thread_id
      AND cm.id = chat_message_revisions.message_id
      AND (
        (
          cm.user_id = (SELECT current_setting(
            'app.user_id', true
          ))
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
        OR (
          ct.user_id = (SELECT current_setting(
            'app.user_id', true
          ))
          AND NOT EXISTS (
            SELECT 1 FROM chat_thread_shares shared
            WHERE shared.thread_id = ct.id
          )
        )
      )
  )
));--> statement-breakpoint

-- A co-worker who edits the answer of their own turn clears the thread's
-- recap, which no longer matches it; writing a recap stays the owner's. The
-- guard is otherwise unchanged, and keeps its signature, owner and grants.
CREATE OR REPLACE FUNCTION public.guard_chat_thread_participant_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  writer text := NULLIF(pg_catalog.current_setting('app.user_id', true), '');
BEGIN
  IF writer IS NULL OR writer = OLD.user_id THEN
    RETURN NEW;
  END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
    OR NEW.title IS DISTINCT FROM OLD.title
    OR NEW.title_source IS DISTINCT FROM OLD.title_source
    OR NEW.generation_provenance IS DISTINCT FROM OLD.generation_provenance
    OR NEW.active_skill IS DISTINCT FROM OLD.active_skill
    OR NEW.web_search_enabled IS DISTINCT FROM OLD.web_search_enabled
    OR NEW.chat_model IS DISTINCT FROM OLD.chat_model
    OR NEW.chat_reasoning_effort IS DISTINCT FROM OLD.chat_reasoning_effort
    OR NEW.chat_run_target IS DISTINCT FROM OLD.chat_run_target
    OR NEW.chat_local_run_target IS DISTINCT FROM OLD.chat_local_run_target
    OR NEW.chat_cloud_approvals IS DISTINCT FROM OLD.chat_cloud_approvals
    OR (NEW.recap_text IS NOT NULL AND NEW.recap_text IS DISTINCT FROM OLD.recap_text)
    OR (NEW.recap_message_id IS NOT NULL AND NEW.recap_message_id IS DISTINCT FROM OLD.recap_message_id)
    OR (NEW.recap_prompt_version IS NOT NULL AND NEW.recap_prompt_version IS DISTINCT FROM OLD.recap_prompt_version)
    OR (NEW.recap_generated_at IS NOT NULL AND NEW.recap_generated_at IS DISTINCT FROM OLD.recap_generated_at)
    OR NEW.parent_thread_id IS DISTINCT FROM OLD.parent_thread_id
    OR NEW.forked_from_message_id IS DISTINCT FROM OLD.forked_from_message_id
    OR NEW.subject_decision_id IS DISTINCT FROM OLD.subject_decision_id
    OR NEW.last_read_at IS DISTINCT FROM OLD.last_read_at
    OR NEW.pinned_at IS DISTINCT FROM OLD.pinned_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (NEW.rollback_token IS NOT NULL AND NEW.rollback_token IS DISTINCT FROM OLD.rollback_token)
  THEN
    RAISE EXCEPTION 'only the owner of a chat thread may change its title, settings, run target or ownership'
      USING ERRCODE = 'insufficient_privilege',
            CONSTRAINT = 'chat_threads_participant_update_guard';
  END IF;
  RETURN NEW;
END;
$$;
