SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Upgraded databases already have this online index. On a fresh database
-- the table is empty and the FK needs the key before the online phase runs.
-- stella-migration-safety: reviewed add-unique-constraint - writers: apps/api/src/handlers/skills/create.ts, apps/api/src/lib/agent-skills/default-skills.ts, apps/api/src/lib/skills/install.ts; the id primary key enforces uniqueness for all writers. Keep the shared index on rollback.
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX IF NOT EXISTS "agent_skills_id_org_uidx" ON "agent_skills" ("id","organization_id");--> statement-breakpoint
-- The composite revision FK must protect the first citation insert, so the
-- later online phase is too late. Only skill saves write this history. Bound
-- lock acquisition to 1s and let the migration roll back if the build exceeds
-- 5s. A deployment with a larger history can prebuild this key concurrently.
-- stella-migration-safety: reviewed add-unique-constraint - writers: apps/api/drizzle/20260827080000_agent_skill_revisions/migration.sql; the revision trigger writes rows with primary key id, already unique across all skills. Drop the index after the citation FK on rollback.
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX IF NOT EXISTS "agent_skill_revisions_org_skill_id_uidx" ON "agent_skill_revisions" ("organization_id","skill_id","id");--> statement-breakpoint
CREATE TABLE "agent_skill_citations" (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id varchar(128) NOT NULL,
 skill_id uuid NOT NULL,
 revision_id uuid NOT NULL,
 country varchar(3) NOT NULL,
 eli varchar(512) NOT NULL,
 anchor text NOT NULL,
 provision text NOT NULL,
 passage text NOT NULL,
 document_id uuid NOT NULL,
 kind text NOT NULL,
 applied_version date,
 snapshot_hash varchar(64),
 snapshot_text text,
 CONSTRAINT agent_skill_citations_basis_check CHECK ((kind = 'dated' AND applied_version IS NOT NULL AND snapshot_hash IS NULL AND snapshot_text IS NULL) OR (kind = 'undated' AND applied_version IS NULL AND snapshot_hash IS NOT NULL AND snapshot_text IS NOT NULL)),
 CONSTRAINT agent_skill_citations_skill_fk FOREIGN KEY (skill_id,organization_id) REFERENCES agent_skills(id,organization_id) ON DELETE CASCADE,
 CONSTRAINT agent_skill_citations_revision_fk FOREIGN KEY (organization_id,skill_id,revision_id) REFERENCES agent_skill_revisions(organization_id,skill_id,id) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX agent_skill_citations_org_skill_idx ON agent_skill_citations (organization_id,skill_id,revision_id);--> statement-breakpoint
CREATE INDEX agent_skill_citations_work_idx ON agent_skill_citations (country,eli,id);--> statement-breakpoint
ALTER TABLE agent_skill_citations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_skill_citations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_skill_citation_owner ON agent_skill_citations FOR ALL TO PUBLIC
 USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_citations'::regclass))
 WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_citations'::regclass));--> statement-breakpoint
CREATE POLICY "agent_skill_citation_select" ON "agent_skill_citations" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_citations.organization_id
      AND (s.scope = 'team' OR s.user_id = (SELECT current_setting('app.user_id', true)))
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
));--> statement-breakpoint
CREATE POLICY "agent_skill_citation_insert" ON "agent_skill_citations" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_citations.organization_id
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
  )
));--> statement-breakpoint
CREATE POLICY "agent_skill_citation_delete" ON "agent_skill_citations" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  organization_id = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_citations.organization_id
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
  )
));--> statement-breakpoint

GRANT SELECT, INSERT, DELETE ON TABLE agent_skill_citations TO stella;--> statement-breakpoint
ALTER TABLE legislation_work_changes ADD COLUMN skill_cursor uuid, ADD COLUMN skill_version jsonb;--> statement-breakpoint
CREATE POLICY legislation_work_change_read ON legislation_work_changes FOR SELECT TO PUBLIC
 USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legislation_work_changes'::regclass));--> statement-breakpoint
CREATE POLICY legislation_work_change_consume ON legislation_work_changes FOR DELETE TO PUBLIC
 USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legislation_work_changes'::regclass));--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - widens the check to admit law.change in the same statement. Roll back after removing the new kind.
ALTER TABLE "signals"
  DROP CONSTRAINT IF EXISTS "signals_kind_check",
  ADD CONSTRAINT "signals_kind_check"
  CHECK ("kind" in ('request.submitted', 'hearing.changed', 'deadline.detected', 'contract.reviewed', 'work.unacknowledged', 'work.deadline_at_risk', 'law.change')) NOT VALID;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - widens the check to admit law.change in the same statement. Roll back after removing the new kind.
ALTER TABLE "signals"
  DROP CONSTRAINT IF EXISTS "signals_kind_origin_check",
  ADD CONSTRAINT "signals_kind_origin_check"
  CHECK (("kind" = 'request.submitted' AND "origin" = 'manual') OR ("kind" = 'hearing.changed' AND "origin" = 'source') OR ("kind" = 'deadline.detected' AND "origin" = 'model') OR ("kind" = 'contract.reviewed' AND "origin" = 'model') OR ("kind" = 'work.unacknowledged' AND "origin" = 'source') OR ("kind" = 'work.deadline_at_risk' AND "origin" = 'source') OR ("kind" = 'law.change' AND "origin" = 'source')) NOT VALID;--> statement-breakpoint

-- A publication may be processed between resolving a citation and committing
-- its skill. Recheck each distinct work after the new pins become visible.
-- stella-migration-safety: reviewed security-definer - trigger-only, fixed search path and no public execute. Appends only public work identities from accepted citations.
CREATE FUNCTION enqueue_skill_citation_works() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.legislation_work_changes (country,eli)
    SELECT DISTINCT country,eli FROM inserted_citations;
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION enqueue_skill_citation_works() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER agent_skill_citation_works AFTER INSERT ON agent_skill_citations
REFERENCING NEW TABLE AS inserted_citations FOR EACH STATEMENT
EXECUTE FUNCTION enqueue_skill_citation_works();
