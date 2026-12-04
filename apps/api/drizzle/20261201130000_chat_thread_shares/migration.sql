-- Shares of a chat thread by its owner: with one named member of the
-- organization, or with everyone who can open the thread's matter. Additive:
-- a new table, its trigger, and read policies on chat threads, messages and
-- message revisions widened from "owner" to "owner or covered by a share".
-- Every write policy on those tables stays owner-only.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_thread_shares" (
	"id" uuid PRIMARY KEY NOT NULL,
	"thread_id" uuid NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"target_kind" text NOT NULL,
	"user_id" text,
	"workspace_id" uuid,
	"role" text NOT NULL,
	"invited_by_user_id" text NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "chat_thread_shares_target_key" UNIQUE NULLS NOT DISTINCT ("thread_id", "target_kind", "user_id"),
	CONSTRAINT "chat_thread_shares_target_kind_check" CHECK ("chat_thread_shares"."target_kind" IN ('member', 'matter')),
	CONSTRAINT "chat_thread_shares_role_check" CHECK ("chat_thread_shares"."role" IN ('view')),
	CONSTRAINT "chat_thread_shares_target_shape_check" CHECK (("chat_thread_shares"."target_kind" = 'member' AND "chat_thread_shares"."user_id" IS NOT NULL AND "chat_thread_shares"."workspace_id" IS NULL) OR ("chat_thread_shares"."target_kind" = 'matter' AND "chat_thread_shares"."user_id" IS NULL AND "chat_thread_shares"."workspace_id" IS NOT NULL)),
	CONSTRAINT "chat_thread_shares_not_owner_check" CHECK ("chat_thread_shares"."user_id" IS DISTINCT FROM "chat_thread_shares"."invited_by_user_id")
);
--> statement-breakpoint
ALTER TABLE "chat_thread_shares" ADD CONSTRAINT "chat_thread_shares_thread_id_chat_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_thread_shares" ADD CONSTRAINT "chat_thread_shares_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_thread_shares" ADD CONSTRAINT "chat_thread_shares_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_thread_shares" ADD CONSTRAINT "chat_thread_shares_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_thread_shares" ADD CONSTRAINT "chat_thread_shares_invited_by_user_id_user_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "chat_thread_shares_org_target_user_idx" ON "chat_thread_shares" ("organization_id","target_kind","user_id","thread_id");--> statement-breakpoint
CREATE INDEX "chat_thread_shares_user_idx" ON "chat_thread_shares" ("user_id");--> statement-breakpoint
CREATE INDEX "chat_thread_shares_workspace_idx" ON "chat_thread_shares" ("workspace_id");--> statement-breakpoint
CREATE INDEX "chat_thread_shares_invited_by_idx" ON "chat_thread_shares" ("invited_by_user_id");--> statement-breakpoint
ALTER TABLE "chat_thread_shares" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_thread_shares" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "chat_thread_shares" TO stella;--> statement-breakpoint
CREATE POLICY "chat_thread_share_owner" ON "chat_thread_shares" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_thread_shares'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_thread_shares'::regclass));--> statement-breakpoint
CREATE POLICY "chat_thread_share_select" ON "chat_thread_shares" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND (
    (target_kind = 'member' AND user_id = (SELECT current_setting('app.user_id', true)))
    OR invited_by_user_id = (SELECT current_setting('app.user_id', true))
    OR (
      target_kind = 'matter'
      AND CASE
        WHEN workspace_id = ANY(
          COALESCE(
            NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
            ARRAY[]::uuid[]
          )
        )
        THEN true
        ELSE workspace_id IN (
          SELECT aw.authorized_workspace_id
          FROM public.stella_authorized_workspaces aw
        )
      END
    )
  )
));--> statement-breakpoint
CREATE POLICY "chat_thread_share_insert" ON "chat_thread_shares" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND invited_by_user_id = (SELECT current_setting('app.user_id', true))
));--> statement-breakpoint
CREATE POLICY "chat_thread_share_update" ON "chat_thread_shares" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND invited_by_user_id = (SELECT current_setting('app.user_id', true))
)) WITH CHECK ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND invited_by_user_id = (SELECT current_setting('app.user_id', true))
));--> statement-breakpoint
CREATE POLICY "chat_thread_share_delete" ON "chat_thread_shares" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND (
    (target_kind = 'member' AND user_id = (SELECT current_setting('app.user_id', true)))
    OR invited_by_user_id = (SELECT current_setting('app.user_id', true))
  )
));--> statement-breakpoint

-- The row policies above cannot read chat_threads (its read policy reads this
-- table), so the trigger proves that the inviter owns the thread in the
-- row's organization and that a matter share names the thread's own matter.
-- It runs as the writer, under the writer's own row security, so a thread
-- the writer cannot see is refused too.
CREATE FUNCTION public.enforce_chat_thread_share_inviter()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.chat_threads ct
    WHERE ct.id = NEW.thread_id
      AND ct.user_id = NEW.invited_by_user_id
      AND ct.organization_id = NEW.organization_id
      AND (
        NEW.target_kind = 'member'
        OR (ct.workspace_id IS NOT NULL AND ct.workspace_id = NEW.workspace_id)
      )
  ) THEN
    RAISE EXCEPTION 'a chat thread share must be made by the thread owner, and a matter share must name the thread''s matter'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'chat_thread_shares_inviter_owns_thread';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.enforce_chat_thread_share_inviter() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "chat_thread_shares_inviter_owns_thread"
BEFORE INSERT OR UPDATE OF "thread_id", "organization_id", "target_kind", "user_id", "workspace_id", "invited_by_user_id"
ON "chat_thread_shares"
FOR EACH ROW EXECUTE FUNCTION public.enforce_chat_thread_share_inviter();--> statement-breakpoint

-- stella-migration-safety: reviewed alter-policy - a thread becomes readable to a member named by one of its shares, or, when it is shared with its matter, to whoever passes the workspace check for that matter; such a reader must also reach every pinned matter; the organization, matter and embedded-data checks still apply under each reader's own access, and chat_thread_insert, chat_thread_update and chat_thread_delete stay owner-only.
ALTER POLICY "chat_thread_select" ON "chat_threads" USING ((
  (user_id = (SELECT current_setting('app.user_id', true))
    OR (
      EXISTS (
        SELECT 1 FROM chat_thread_shares cts
        WHERE cts.thread_id = chat_threads.id
          AND cts.organization_id = (SELECT current_setting('app.organization_id', true))
          AND (
            (cts.target_kind = 'member' AND cts.user_id = (SELECT current_setting('app.user_id', true)))
            OR (cts.target_kind = 'matter' AND cts.workspace_id = chat_threads.workspace_id)
          )
      )
      AND (
        cardinality(context_matter_ids) = 0
        OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(context_matter_ids) AS scoped_workspace(workspace_id)
          WHERE scoped_workspace.workspace_id IS NULL
            OR NOT (
              scoped_workspace.workspace_id = ANY(
                COALESCE(
                  NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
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
    ))
  AND organization_id = (SELECT current_setting('app.organization_id', true))
  AND (
    workspace_id IS NULL
    OR CASE
      WHEN workspace_id = ANY(
        COALESCE(
          NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
          ARRAY[]::uuid[]
        )
      )
      THEN true
      ELSE workspace_id IN (
        SELECT aw.authorized_workspace_id
        FROM public.stella_authorized_workspaces aw
      )
    END
  )
  AND (
    cardinality(data_workspace_ids) = 0
    OR NOT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(data_workspace_ids) AS scoped_workspace(workspace_id)
      WHERE scoped_workspace.workspace_id IS NULL
        OR NOT (
          scoped_workspace.workspace_id = ANY(
            COALESCE(
              NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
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
));--> statement-breakpoint

-- stella-migration-safety: reviewed alter-policy - a thread's messages become readable to the readers its shares cover exactly as the thread is, and the owner is found through the thread instead of the message's user_id (today the same person on every row); chat_message_insert, chat_message_update and chat_message_delete stay owner-only.
ALTER POLICY "chat_message_select" ON "chat_messages" USING ((
  (EXISTS (
      SELECT 1 FROM chat_threads ct
      WHERE ct.id = chat_messages.thread_id
        AND ct.user_id = (SELECT current_setting('app.user_id', true))
    )
    OR EXISTS (
      SELECT 1 FROM chat_thread_shares cts
      WHERE cts.thread_id = chat_messages.thread_id
        AND cts.organization_id = (SELECT current_setting('app.organization_id', true))
        AND (
          (cts.target_kind = 'member' AND cts.user_id = (SELECT current_setting('app.user_id', true)))
          OR (cts.target_kind = 'matter' AND cts.workspace_id = chat_messages.workspace_id)
        )
    ))
  AND (
    workspace_id IS NULL
    OR CASE
      WHEN workspace_id = ANY(
        COALESCE(
          NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
          ARRAY[]::uuid[]
        )
      )
      THEN true
      ELSE workspace_id IN (
        SELECT aw.authorized_workspace_id
        FROM public.stella_authorized_workspaces aw
      )
    END
  )
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.organization_id = (SELECT current_setting('app.organization_id', true))
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
          WHERE scoped_workspace.workspace_id IS NULL
            OR NOT (
              scoped_workspace.workspace_id = ANY(
                COALESCE(
                  NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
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

-- stella-migration-safety: reviewed alter-policy - narrows chat_message_insert: the thread join it relies on is now readable through the thread's shares, so the check also requires the writer to own the thread; every other condition is unchanged.
ALTER POLICY "chat_message_insert" ON "chat_messages" WITH CHECK ((
  user_id = (SELECT current_setting('app.user_id', true))
  AND (
    workspace_id IS NULL
    OR CASE
      WHEN workspace_id = ANY(
        COALESCE(
          NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
          ARRAY[]::uuid[]
        )
      )
      THEN true
      ELSE workspace_id IN (
        SELECT aw.authorized_workspace_id
        FROM public.stella_authorized_workspaces aw
      )
    END
  )
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.organization_id = (SELECT current_setting('app.organization_id', true))
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
          WHERE scoped_workspace.workspace_id IS NULL
            OR NOT (
              scoped_workspace.workspace_id = ANY(
                COALESCE(
                  NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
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
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.user_id = (SELECT current_setting('app.user_id', true))
  )
));--> statement-breakpoint

-- stella-migration-safety: reviewed alter-policy - narrows chat_message_update: the thread join it relies on is now readable through the thread's shares, so the check also requires the writer to own the thread; every other condition is unchanged.
ALTER POLICY "chat_message_update" ON "chat_messages" USING ((
  user_id = (SELECT current_setting('app.user_id', true))
  AND (
    workspace_id IS NULL
    OR CASE
      WHEN workspace_id = ANY(
        COALESCE(
          NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
          ARRAY[]::uuid[]
        )
      )
      THEN true
      ELSE workspace_id IN (
        SELECT aw.authorized_workspace_id
        FROM public.stella_authorized_workspaces aw
      )
    END
  )
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.organization_id = (SELECT current_setting('app.organization_id', true))
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
          WHERE scoped_workspace.workspace_id IS NULL
            OR NOT (
              scoped_workspace.workspace_id = ANY(
                COALESCE(
                  NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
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
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.user_id = (SELECT current_setting('app.user_id', true))
  )
));--> statement-breakpoint

-- stella-migration-safety: reviewed alter-policy - narrows chat_message_delete: the thread join it relies on is now readable through the thread's shares, so the check also requires the writer to own the thread; every other condition is unchanged.
ALTER POLICY "chat_message_delete" ON "chat_messages" USING ((
  user_id = (SELECT current_setting('app.user_id', true))
  AND (
    workspace_id IS NULL
    OR CASE
      WHEN workspace_id = ANY(
        COALESCE(
          NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
          ARRAY[]::uuid[]
        )
      )
      THEN true
      ELSE workspace_id IN (
        SELECT aw.authorized_workspace_id
        FROM public.stella_authorized_workspaces aw
      )
    END
  )
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.organization_id = (SELECT current_setting('app.organization_id', true))
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
          WHERE scoped_workspace.workspace_id IS NULL
            OR NOT (
              scoped_workspace.workspace_id = ANY(
                COALESCE(
                  NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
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
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.user_id = (SELECT current_setting('app.user_id', true))
  )
));--> statement-breakpoint

-- stella-migration-safety: reviewed alter-policy - narrows the revision insert check: the parent message is now readable through the thread's shares, so a revision write must also come from the thread's owner; the select policy is unchanged and follows the message.
ALTER POLICY "chat_message_revision_insert" ON "chat_message_revisions" WITH CHECK ((
  EXISTS (
    SELECT 1 FROM chat_messages cm
    WHERE cm.id = chat_message_revisions.message_id
      AND cm.thread_id = chat_message_revisions.thread_id
      AND cm.workspace_id IS NOT DISTINCT FROM chat_message_revisions.workspace_id
      AND EXISTS (
        SELECT 1 FROM chat_threads ct
        WHERE ct.id = chat_message_revisions.thread_id
          AND ct.organization_id = (SELECT current_setting('app.organization_id', true))
          AND (
            cardinality(ct.data_workspace_ids) = 0
            OR NOT EXISTS (
              SELECT 1
              FROM pg_catalog.unnest(ct.data_workspace_ids) AS scoped_workspace(workspace_id)
              WHERE scoped_workspace.workspace_id IS NULL
                OR NOT (
                  scoped_workspace.workspace_id = ANY(
                    COALESCE(
                      NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[],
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
  AND EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_message_revisions.thread_id
      AND ct.user_id = (SELECT current_setting('app.user_id', true))
  )
));
