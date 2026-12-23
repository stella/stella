-- requires: 20261217121611_skill_write_timestamps
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Whether a skill was ever published. Every existing skill is; the constant
-- default is a catalog-only change that rewrites no row.
ALTER TABLE "agent_skills" ADD COLUMN "publication" text DEFAULT 'published' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_publication_check" CHECK ("publication" IN ('unpublished', 'published')) NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_unpublished_off_check" CHECK ("publication" <> 'unpublished' OR NOT "enabled") NOT VALID;--> statement-breakpoint

-- Counts the writes to a skill's text and files. The constant default is a
-- catalog-only change as well.
ALTER TABLE "agent_skills" ADD COLUMN "copy_writes" integer DEFAULT 1 NOT NULL;--> statement-breakpoint

CREATE TABLE "agent_skill_drafts" (
  "skill_id" uuid PRIMARY KEY,
  "organization_id" varchar(128) NOT NULL,
  "fields" jsonb DEFAULT '{}' NOT NULL,
  "body" text,
  "base_body_sha256" varchar(64),
  "content_hash" varchar(64),
  "text_updated_by" text,
  "copy_writes" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "agent_skill_drafts_body_base_check" CHECK (("body" IS NULL) = ("base_body_sha256" IS NULL)),
  CONSTRAINT "agent_skill_drafts_skill_id_agent_skills_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "agent_skills"("id") ON DELETE CASCADE,
  CONSTRAINT "agent_skill_drafts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE,
  CONSTRAINT "agent_skill_drafts_text_updated_by_user_id_fkey" FOREIGN KEY ("text_updated_by") REFERENCES "user"("id") ON DELETE SET NULL
);--> statement-breakpoint
CREATE INDEX "agent_skill_drafts_org_idx" ON "agent_skill_drafts" ("organization_id");--> statement-breakpoint

CREATE TABLE "agent_skill_draft_files" (
  "id" uuid PRIMARY KEY,
  "organization_id" varchar(128) NOT NULL,
  "skill_id" uuid NOT NULL,
  "resource_id" uuid,
  "path" varchar(512),
  "content" text,
  "size_bytes" integer,
  "original_s3_key" text,
  "original_sha256" varchar(64),
  "original_size_bytes" integer,
  "original_media_type" text,
  "updated_by" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "agent_skill_draft_files_change_check" CHECK (
    ("resource_id" IS NOT NULL OR "content" IS NOT NULL)
    AND ("path" IS NOT NULL OR "content" IS NULL)
    AND ("content" IS NULL) = ("size_bytes" IS NULL)
    AND ("content" IS NOT NULL OR "original_s3_key" IS NULL)
  ),
  CONSTRAINT "agent_skill_draft_files_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE,
  CONSTRAINT "agent_skill_draft_files_draft_fk" FOREIGN KEY ("skill_id") REFERENCES "agent_skill_drafts"("skill_id") ON DELETE CASCADE,
  CONSTRAINT "agent_skill_draft_files_resource_fk" FOREIGN KEY ("resource_id") REFERENCES "agent_skill_resources"("id"),
  CONSTRAINT "agent_skill_draft_files_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "user"("id") ON DELETE SET NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "agent_skill_draft_files_skill_path_uidx" ON "agent_skill_draft_files" ("skill_id", "path");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_skill_draft_files_resource_uidx" ON "agent_skill_draft_files" ("resource_id");--> statement-breakpoint
CREATE INDEX "agent_skill_draft_files_org_skill_idx" ON "agent_skill_draft_files" ("organization_id", "skill_id");--> statement-breakpoint
CREATE INDEX "agent_skill_draft_files_original_s3_key_idx" ON "agent_skill_draft_files" ("original_s3_key") WHERE original_s3_key IS NOT NULL;--> statement-breakpoint

ALTER TABLE "agent_skill_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_skill_drafts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_skill_draft_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_skill_draft_files" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE ON TABLE "agent_skill_drafts" TO "stella";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "agent_skill_draft_files" TO "stella";--> statement-breakpoint

CREATE POLICY "agent_skill_draft_select" ON "agent_skill_drafts" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_drafts.organization_id
      AND (s.scope = 'team' OR s.user_id = (SELECT current_setting(
        'app.user_id', true
      )))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
CREATE POLICY "agent_skill_draft_insert" ON "agent_skill_drafts" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_drafts.organization_id
      AND (
    (
      (s.scope = 'team' AND (
        EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
        OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )))
      ))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
CREATE POLICY "agent_skill_draft_update" ON "agent_skill_drafts" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_drafts.organization_id
      AND (
    (
      (s.scope = 'team' AND (
        EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
        OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )))
      ))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
)) WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_drafts.organization_id
      AND (
    (
      (s.scope = 'team' AND (
        EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
        OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )))
      ))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
CREATE POLICY "agent_skill_draft_file_select" ON "agent_skill_draft_files" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_draft_files.organization_id
      AND (s.scope = 'team' OR s.user_id = (SELECT current_setting(
        'app.user_id', true
      )))
      AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
));--> statement-breakpoint
CREATE POLICY "agent_skill_draft_file_insert" ON "agent_skill_draft_files" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_draft_files.organization_id
      AND (
    (
      (s.scope = 'team' AND (
        EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
        OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )))
      ))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
CREATE POLICY "agent_skill_draft_file_update" ON "agent_skill_draft_files" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_draft_files.organization_id
      AND (
    (
      (s.scope = 'team' AND (
        EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
        OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )))
      ))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
)) WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_draft_files.organization_id
      AND (
    (
      (s.scope = 'team' AND (
        EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
        OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )))
      ))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint
CREATE POLICY "agent_skill_draft_file_delete" ON "agent_skill_draft_files" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_id
      AND s.organization_id = agent_skill_draft_files.organization_id
      AND (
    (
      (s.scope = 'team' AND (
        EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
        OR (s.bound_workspace_id IS NOT NULL AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )))
      ))
      OR (s.scope = 'private' AND s.user_id = (SELECT current_setting(
    'app.user_id', true
  )) AND (
        s.bound_client_id IS NULL OR EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      'app.organization_id', true
    ))
    AND m.user_id = (SELECT current_setting(
      'app.user_id', true
    ))
    AND m.role IN ('owner', 'admin')
)
      ))
    )
    AND (
  (s.bound_workspace_id IS NULL
    OR CASE
  WHEN s.bound_workspace_id = ANY(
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
  ELSE s.bound_workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END)
  AND (s.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = s.organization_id
      AND bound_matter.client_id = s.bound_client_id
      AND CASE
  WHEN bound_matter.id = ANY(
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
  ELSE bound_matter.id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END
  ))
)
  )
  )
));--> statement-breakpoint

-- Resetting an organization deletes as the table's owner, whoever's skill the
-- draft belongs to.
CREATE POLICY "review_reset_owner_select" ON "agent_skill_drafts" FOR SELECT TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_drafts'::regclass)
  AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), '')
);--> statement-breakpoint
CREATE POLICY "review_reset_owner_delete" ON "agent_skill_drafts" FOR DELETE TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_drafts'::regclass)
  AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), '')
);--> statement-breakpoint

-- The trigger functions below run as the table's owner, which forced row
-- security holds to the policies like any other role.
CREATE POLICY "agent_skill_draft_files_owner_access" ON "agent_skill_draft_files" AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_draft_files'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_draft_files'::regclass));--> statement-breakpoint

-- Every write to what a skill says raises its count by one, whoever writes
-- it; a setting such as turning the skill on does not. A writer that changes
-- something the compared columns do not show asks for the next count itself.
CREATE FUNCTION "count_agent_skill_copy_write"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.copy_writes IS DISTINCT FROM OLD.copy_writes
    OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
    OR NEW.body IS DISTINCT FROM OLD.body
    OR NEW.name IS DISTINCT FROM OLD.name
    OR NEW.command IS DISTINCT FROM OLD.command
    OR NEW.publication IS DISTINCT FROM OLD.publication
  THEN
    NEW.copy_writes := OLD.copy_writes + 1;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "count_agent_skill_copy_write"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "agent_skills_count_copy_write"
  BEFORE UPDATE ON "agent_skills"
  FOR EACH ROW EXECUTE FUNCTION "count_agent_skill_copy_write"();--> statement-breakpoint

-- A draft holds nothing but text and files, so each write to it counts. Its
-- files are never written without its row.
CREATE FUNCTION "count_agent_skill_draft_write"() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.copy_writes := OLD.copy_writes + 1;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "count_agent_skill_draft_write"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "agent_skill_drafts_count_write"
  BEFORE UPDATE ON "agent_skill_drafts"
  FOR EACH ROW EXECUTE FUNCTION "count_agent_skill_draft_write"();--> statement-breakpoint
CREATE TRIGGER "agent_skill_drafts_advance_write_timestamp"
  BEFORE UPDATE ON "agent_skill_drafts"
  FOR EACH ROW EXECUTE FUNCTION public.advance_skill_write_timestamp();--> statement-breakpoint

-- A draft file's original is queued for erasure when nothing names it any
-- more. Publishing first stores the file that takes it over.
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only inserts the removed rows' original keys into the erasure queue
CREATE FUNCTION "queue_agent_skill_draft_original_cleanup"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.agent_skill_original_cleanup_requests (organization_id, s3_keys)
  SELECT removed.organization_id,
    pg_catalog.array_agg(removed.original_s3_key ORDER BY removed.original_s3_key)
  FROM removed_rows removed
  WHERE removed.original_s3_key IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.agent_skill_draft_files kept
      WHERE kept.original_s3_key = removed.original_s3_key
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.agent_skill_resources published
      WHERE published.original_s3_key = removed.original_s3_key
    )
  GROUP BY removed.organization_id;
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "queue_agent_skill_draft_original_cleanup"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "agent_skill_draft_files_original_cleanup_delete"
  AFTER DELETE ON "agent_skill_draft_files"
  REFERENCING OLD TABLE AS removed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "queue_agent_skill_draft_original_cleanup"();--> statement-breakpoint
CREATE TRIGGER "agent_skill_draft_files_original_cleanup_update"
  AFTER UPDATE ON "agent_skill_draft_files"
  REFERENCING OLD TABLE AS removed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "queue_agent_skill_draft_original_cleanup"();--> statement-breakpoint
CREATE TRIGGER "agent_skill_draft_files_original_staleness"
  BEFORE UPDATE OF "content" ON "agent_skill_draft_files"
  FOR EACH ROW
  WHEN (OLD.original_s3_key IS NOT NULL)
  EXECUTE FUNCTION "drop_stale_agent_skill_original"();--> statement-breakpoint

-- Deleting a published file never removes what the draft holds in its place:
-- the draft's file becomes one it adds, with the published text when it only
-- moved the file. A removal of the deleted file has nothing left to do.
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only touches the draft row that names the deleted file
CREATE FUNCTION "detach_agent_skill_draft_file"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.agent_skill_draft_files
  WHERE resource_id = OLD.id AND path IS NULL;
  UPDATE public.agent_skill_draft_files SET
    resource_id = NULL,
    content = OLD.content,
    size_bytes = OLD.size_bytes,
    original_s3_key = OLD.original_s3_key,
    original_sha256 = OLD.original_sha256,
    original_size_bytes = OLD.original_size_bytes,
    original_media_type = OLD.original_media_type
  WHERE resource_id = OLD.id AND content IS NULL;
  UPDATE public.agent_skill_draft_files SET resource_id = NULL
  WHERE resource_id = OLD.id;
  RETURN OLD;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "detach_agent_skill_draft_file"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "agent_skill_resources_detach_draft_file"
  BEFORE DELETE ON "agent_skill_resources"
  FOR EACH ROW EXECUTE FUNCTION "detach_agent_skill_draft_file"();--> statement-breakpoint

-- A published original a draft file still names is not queued; the draft's
-- own trigger queues it when the draft lets go of it.
-- stella-migration-safety: reviewed security-definer - replaces the body of the existing trigger-only function; its fixed search path and revoked PUBLIC execute stay
CREATE OR REPLACE FUNCTION "queue_agent_skill_original_cleanup"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.agent_skill_original_cleanup_requests (organization_id, s3_keys)
    SELECT removed.organization_id,
      pg_catalog.array_agg(removed.original_s3_key ORDER BY removed.original_s3_key)
    FROM removed_rows removed
    WHERE removed.original_s3_key IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.agent_skill_draft_files kept
        WHERE kept.original_s3_key = removed.original_s3_key
      )
    GROUP BY removed.organization_id;
  ELSE
    INSERT INTO public.agent_skill_original_cleanup_requests (organization_id, s3_keys)
    SELECT removed.organization_id,
      pg_catalog.array_agg(removed.original_s3_key ORDER BY removed.original_s3_key)
    FROM removed_rows removed
    JOIN written_rows written ON written.id = removed.id
    WHERE removed.original_s3_key IS NOT NULL
      AND removed.original_s3_key IS DISTINCT FROM written.original_s3_key
      AND NOT EXISTS (
        SELECT 1 FROM public.agent_skill_draft_files kept
        WHERE kept.original_s3_key = removed.original_s3_key
      )
    GROUP BY removed.organization_id;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint

-- stella-migration-safety: reviewed alter-policy - narrows the agent-skill branch: a key a draft file names cannot be reserved for cleanup either; every other branch is unchanged
ALTER POLICY "buffer_object_cleanup_insert"
ON "buffer_object_cleanup_intents"
WITH CHECK (
  organization_id = (SELECT pg_catalog.current_setting('app.organization_id', true))
  AND writer_user_id = (SELECT pg_catalog.current_setting('app.user_id', true))
  AND (
    (
      (
        chat_thread_id IS NOT NULL
        AND pg_catalog.split_part(object_key, '/', 1) IN (
          organization_id,
          (SELECT pg_catalog.current_setting('app.user_id', true))
        )
        AND EXISTS (
          SELECT 1
          FROM chat_threads ct
          WHERE ct.id = "buffer_object_cleanup_intents".chat_thread_id
            AND ct.organization_id =
              "buffer_object_cleanup_intents".organization_id
            AND ct.user_id =
              (SELECT pg_catalog.current_setting('app.user_id', true))
            AND (
              (
                "buffer_object_cleanup_intents".workspace_id IS NULL
                AND ct.workspace_id IS NULL
                AND pg_catalog.cardinality(ct.data_workspace_ids) = 0
              )
              OR (
                "buffer_object_cleanup_intents".workspace_id IS NOT NULL
                AND (
                  ct.workspace_id =
                    "buffer_object_cleanup_intents".workspace_id
                  OR ct.data_workspace_ids @>
                    ARRAY["buffer_object_cleanup_intents".workspace_id]::uuid[]
                )
              )
            )
        )
      )
      OR (
        chat_thread_id IS NULL
        AND workspace_id IS NOT NULL
        AND CASE
          WHEN workspace_id = ANY(
            COALESCE(
              NULLIF(
                (SELECT pg_catalog.current_setting('app.workspace_ids', true)),
                ''
              )::uuid[],
              ARRAY[]::uuid[]
            )
          ) THEN true
          ELSE workspace_id IN (
            SELECT aw.authorized_workspace_id
            FROM public.stella_authorized_workspaces aw
          )
        END
        AND pg_catalog.split_part(object_key, '/', 1) = organization_id
        AND pg_catalog.split_part(object_key, '/', 2) = workspace_id::text
      )
    )
    OR (
      chat_thread_id IS NULL
      AND workspace_id IS NULL
      AND pg_catalog.split_part(object_key, '/', 1) = organization_id
      AND pg_catalog.split_part(object_key, '/', 2) = 'templates'
      AND pg_catalog.split_part(object_key, '/', 4) ~
        '^write-[0-9a-f-]{36}[.]docx$'
      AND pg_catalog.array_length(
        pg_catalog.string_to_array(object_key, '/'),
        1
      ) = 4
      AND EXISTS (
        SELECT 1
        FROM templates t
        WHERE t.organization_id =
          "buffer_object_cleanup_intents".organization_id
          AND t.id::text = pg_catalog.split_part(object_key, '/', 3)
      )
    )
    OR (
      chat_thread_id IS NULL
      AND workspace_id IS NULL
      AND pg_catalog.split_part(object_key, '/', 1) = organization_id
      AND pg_catalog.split_part(object_key, '/', 2) = 'templates'
      AND pg_catalog.split_part(object_key, '/', 3) ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]docx$'
      AND pg_catalog.array_length(pg_catalog.string_to_array(object_key, '/'), 1) = 3
      AND NOT EXISTS (
        SELECT 1 FROM templates t
        WHERE t.organization_id = "buffer_object_cleanup_intents".organization_id
          AND (t.s3_key = "buffer_object_cleanup_intents".object_key
            OR t.id::text || '.docx' = pg_catalog.split_part(object_key, '/', 3))
      )
    )
    OR (
      chat_thread_id IS NULL
      AND workspace_id IS NOT NULL
      AND CASE
        WHEN workspace_id = ANY(
          COALESCE(
            NULLIF(
              (SELECT pg_catalog.current_setting('app.workspace_ids', true)),
              ''
            )::uuid[],
            ARRAY[]::uuid[]
          )
        ) THEN true
        ELSE workspace_id IN (
          SELECT aw.authorized_workspace_id
          FROM public.stella_authorized_workspaces aw
        )
      END
      AND pg_catalog.split_part(object_key, '/', 1) = 'exports'
      AND pg_catalog.split_part(object_key, '/', 2) = organization_id
      AND pg_catalog.split_part(object_key, '/', 3) = workspace_id::text
      AND pg_catalog.split_part(object_key, '/', 4) ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](docx|pdf)$'
      AND pg_catalog.array_length(
        pg_catalog.string_to_array(object_key, '/'),
        1
      ) = 4
    )
    OR (
      chat_thread_id IS NULL
      AND workspace_id IS NULL
      AND pg_catalog.split_part(object_key, '/', 1) = organization_id
      AND pg_catalog.split_part(object_key, '/', 2) = 'agent-skills'
      AND pg_catalog.split_part(object_key, '/', 3) = 'originals'
      AND pg_catalog.split_part(object_key, '/', 4) ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND pg_catalog.array_length(
        pg_catalog.string_to_array(object_key, '/'),
        1
      ) = 4
      AND NOT EXISTS (
        SELECT 1
        FROM agent_skill_resources r
        WHERE r.original_s3_key = "buffer_object_cleanup_intents".object_key
      )
      AND NOT EXISTS (
        SELECT 1
        FROM agent_skill_draft_files d
        WHERE d.original_s3_key = "buffer_object_cleanup_intents".object_key
      )
    )
    OR (
      chat_thread_id IS NULL
      AND workspace_id IS NULL
      AND pg_catalog.split_part(object_key, '/', 1) = organization_id
      AND pg_catalog.split_part(object_key, '/', 2) = 'library'
      AND pg_catalog.split_part(object_key, '/', 3) ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND pg_catalog.split_part(object_key, '/', 4) <> ''
      AND pg_catalog.array_length(
        pg_catalog.string_to_array(object_key, '/'),
        1
      ) = 4
    )
  )
);
