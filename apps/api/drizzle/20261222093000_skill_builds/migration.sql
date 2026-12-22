SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "skill_builds" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "user_id" text NOT NULL,
  "thread_id" uuid,
  "skill_id" uuid,
  "mode" varchar(16) NOT NULL,
  "country" varchar(3),
  "language" varchar(35),
  "book_use" varchar(16),
  "sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "folders" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "skill_builds_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE cascade,
  CONSTRAINT "skill_builds_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE cascade,
  CONSTRAINT "skill_builds_thread_id_chat_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "chat_threads"("id") ON DELETE set null,
  CONSTRAINT "skill_builds_skill_organization_fk" FOREIGN KEY ("skill_id", "organization_id") REFERENCES "agent_skills"("id", "organization_id") ON DELETE cascade,
  CONSTRAINT "skill_builds_mode_check" CHECK ("mode" IN ('stella', 'own_files')),
  CONSTRAINT "skill_builds_book_use_check" CHECK ("book_use" IN ('paraphrase', 'short_quotes', 'full_text')),
  CONSTRAINT "skill_builds_lists_check" CHECK (CASE WHEN jsonb_typeof("sources") = 'array' AND jsonb_typeof("folders") = 'array' AND jsonb_typeof("checks") = 'array' THEN jsonb_array_length("sources") <= 100 AND jsonb_array_length("folders") <= 200 AND jsonb_array_length("checks") <= 1000 ELSE false END)
);--> statement-breakpoint
CREATE UNIQUE INDEX "skill_builds_thread_uidx" ON "skill_builds" ("thread_id");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_builds_own_files_uidx" ON "skill_builds" ("organization_id", "user_id", "skill_id") WHERE mode = 'own_files';--> statement-breakpoint
CREATE INDEX "skill_builds_skill_idx" ON "skill_builds" ("skill_id", "organization_id") WHERE skill_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "skill_builds_org_user_idx" ON "skill_builds" ("organization_id", "user_id", "id");--> statement-breakpoint
CREATE INDEX "skill_builds_user_idx" ON "skill_builds" ("user_id");--> statement-breakpoint
ALTER TABLE "skill_builds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "skill_builds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "skill_builds" TO stella;--> statement-breakpoint
CREATE POLICY "skill_build_owner" ON "skill_builds" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.skill_builds'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.skill_builds'::regclass));--> statement-breakpoint
CREATE POLICY "skill_build_select" ON "skill_builds" AS PERMISSIVE FOR SELECT TO "stella" USING ((organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))));--> statement-breakpoint
CREATE POLICY "skill_build_insert" ON "skill_builds" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))
  AND (thread_id IS NULL OR EXISTS (
    SELECT 1 FROM chat_threads t
    WHERE t.id = skill_builds.thread_id
      AND t.organization_id = skill_builds.organization_id
      AND t.user_id = skill_builds.user_id
  ))
  AND (skill_id IS NULL OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_builds.skill_id
      AND s.organization_id = skill_builds.organization_id
      AND (
      (
        (s.scope = 'team' AND (
          EXISTS (SELECT 1 FROM member m WHERE m.organization_id = (SELECT current_setting('app.organization_id', true)) AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
          OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting('app.user_id', true)))
        ))
        OR (s.scope = 'private' AND s.user_id = (SELECT current_setting('app.user_id', true)) AND (
          s.bound_client_id IS NULL
          OR EXISTS (SELECT 1 FROM member m WHERE m.organization_id = (SELECT current_setting('app.organization_id', true)) AND m.user_id = (SELECT current_setting('app.user_id', true)) AND m.role IN ('owner', 'admin'))
        ))
      )
      AND (
      (s.bound_workspace_id IS NULL OR CASE
        WHEN s.bound_workspace_id = ANY(COALESCE(NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[], ARRAY[]::uuid[]))
        THEN true
        ELSE s.bound_workspace_id IN (SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw)
      END)
      AND (s.bound_client_id IS NULL OR EXISTS (
        SELECT 1 FROM workspaces bound_matter
        WHERE bound_matter.organization_id = s.organization_id
          AND bound_matter.client_id = s.bound_client_id
          AND CASE
            WHEN bound_matter.id = ANY(COALESCE(NULLIF((SELECT pg_catalog.current_setting('app.workspace_ids', true)), '')::uuid[], ARRAY[]::uuid[]))
            THEN true
            ELSE bound_matter.id IN (SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw)
          END
      ))
      )
    )
  ))
));--> statement-breakpoint
CREATE POLICY "skill_build_update" ON "skill_builds" AS PERMISSIVE FOR UPDATE TO "stella" USING ((organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)))) WITH CHECK ((
  organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))
  AND (thread_id IS NULL OR EXISTS (
    SELECT 1 FROM chat_threads t
    WHERE t.id = skill_builds.thread_id
      AND t.organization_id = skill_builds.organization_id
      AND t.user_id = skill_builds.user_id
  ))
  AND (skill_id IS NULL OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_builds.skill_id
      AND s.organization_id = skill_builds.organization_id
  ))
));--> statement-breakpoint
CREATE POLICY "skill_build_delete" ON "skill_builds" AS PERMISSIVE FOR DELETE TO "stella" USING ((organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))));--> statement-breakpoint

-- Deleting a chat clears thread_id. A build no skill was saved from has
-- nothing left to describe and goes with its chat. It runs as the owner, so
-- the outcome is the same whichever role or cascade deletes the chat.
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only deletes the updated row itself, once it has neither a chat nor a skill
CREATE FUNCTION public.stella_delete_unattached_skill_build()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.skill_builds build
  WHERE build.id = NEW.id AND build.thread_id IS NULL AND build.skill_id IS NULL;
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stella_delete_unattached_skill_build() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "skill_builds_delete_unattached"
  AFTER UPDATE OF thread_id ON "skill_builds"
  FOR EACH ROW WHEN (NEW.thread_id IS NULL AND NEW.skill_id IS NULL)
  EXECUTE FUNCTION public.stella_delete_unattached_skill_build();--> statement-breakpoint

-- The one fact about a build its skill's readers may learn. Callers select it
-- from agent_skills rows, whose policies decide who can see the skill.
-- stella-migration-safety: reviewed security-definer - returns one aggregate literal for the caller's own organization, never a source, a citation, a chat or an author; search_path is fixed and PUBLIC execute is revoked
CREATE FUNCTION public.stella_skill_citation_check_state(checked_skill_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN count(*) = 0 THEN NULL
    WHEN bool_and(jsonb_array_length(build.checks) = 0) THEN 'not_checked'
    WHEN bool_and(jsonb_array_length(build.checks) > 0
      AND NOT jsonb_path_exists(build.checks, '$[*] ? (@.state == "unverified")')) THEN 'checked'
    ELSE 'partly_checked'
  END
  FROM public.skill_builds build
  WHERE build.skill_id = checked_skill_id
    AND build.organization_id = current_setting('app.organization_id', true)
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stella_skill_citation_check_state(uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.stella_skill_citation_check_state(uuid) TO stella;
