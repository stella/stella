-- A queue holds only what is still to be sent; a message that ends while a
-- legal hold retains its chat is kept here instead, every column as it was.
-- Rows are added and never changed: the table grants no UPDATE or DELETE and
-- has no policy for them. The table's owner deletes them once no hold retains
-- the chat, and a chat's rows go with it through the cascading foreign key.
-- The person, organization and matter are the chat's to protect, so no other
-- key takes a lock. The table is new and empty: its key to chat_threads checks
-- no row, and waits for its lock no longer than the lock timeout.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_kept_queued_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"message_id" uuid NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid,
	"user_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"request" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"accepted_approvals" text,
	"uploaded_file_ids" uuid[] NOT NULL,
	"steered_revision" integer,
	"computer_wait_started_at" timestamptz,
	"computer_wait_ended_at" timestamptz,
	"swept_at" timestamptz,
	"created_at" timestamptz NOT NULL,
	"updated_at" timestamptz NOT NULL,
	"ended_at" timestamptz NOT NULL,
	"files_on_remove" text NOT NULL,
	CONSTRAINT "chat_kept_queued_messages_files_on_remove_check" CHECK ("files_on_remove" IN ('delete', 'keep'))
);--> statement-breakpoint
CREATE INDEX "chat_kept_queued_messages_thread_message_idx" ON "chat_kept_queued_messages" ("thread_id","message_id");--> statement-breakpoint
ALTER TABLE "chat_kept_queued_messages" ADD CONSTRAINT "chat_kept_queued_messages_thread_id_chat_threads_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_kept_queued_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_kept_queued_messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "chat_kept_queued_messages" TO stella;--> statement-breakpoint
CREATE POLICY "chat_kept_queued_messages_owner_access" ON "chat_kept_queued_messages" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_kept_queued_messages'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_kept_queued_messages'::regclass));--> statement-breakpoint
CREATE POLICY "chat_kept_queued_message_select" ON "chat_kept_queued_messages" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_kept_queued_messages.thread_id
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
CREATE POLICY "chat_kept_queued_message_insert" ON "chat_kept_queued_messages" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  
  organization_id =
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
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_kept_queued_messages.thread_id
      AND ct.organization_id = chat_kept_queued_messages.organization_id
      AND ct.workspace_id IS NOT DISTINCT FROM chat_kept_queued_messages.workspace_id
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
