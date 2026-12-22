-- A deleted matter whose derived records (memories, chat compactions, subagent
-- runs, document suggestions) a legal hold on another matter retains. A new
-- table: nothing existing reads or writes it. legalHolds.finishMatterDeletions
-- removes the records once no hold retains them, then the row.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "matter_deletion_remainders" (
  "workspace_id" uuid PRIMARY KEY NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "deleted_at" timestamptz DEFAULT now() NOT NULL,
  "checked_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "matter_deletion_remainders" ADD CONSTRAINT "matter_deletion_remainders_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "matter_deletion_remainders_organization_idx" ON "matter_deletion_remainders" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "matter_deletion_remainders_checked_at_idx" ON "matter_deletion_remainders" USING btree ("checked_at","workspace_id");--> statement-breakpoint
ALTER TABLE "matter_deletion_remainders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "matter_deletion_remainders" FROM stella;--> statement-breakpoint

-- The matter teardown deletes the memories that draw on the matter itself, by
-- the rule that keeps those a legal hold retains. The trigger repeated that
-- delete without the rule.
-- stella-migration-safety: reviewed drop-object - completeWorkspaceDeletion deletes the same rows in the same transaction before it deletes the matter, and an organization deletion cascades them; rollback recreates the trigger from 20260808012000
DROP TRIGGER "stella_delete_source_matter_memories" ON "workspaces";--> statement-breakpoint
-- stella-migration-safety: reviewed drop-object - the trigger above was its only caller
DROP FUNCTION "stella_delete_source_matter_memories"();--> statement-breakpoint

-- Whether a suggestion on one of the documents draws on the held matter while
-- its document is in another one. The document's foreign key cascades the
-- suggestion whatever the deleting member can read, so the hold check must
-- read it the same way.
-- stella-migration-safety: reviewed security-definer - read-only function with a fixed search path ending in pg_temp and PUBLIC execute revoked; a transaction that names an organization gets an answer about a hold of that organization only, the request role that names none gets no answer, and only the owner (scheduler, account deletion, teardown) may leave it out; it answers one boolean for an active hold and documents of the hold's organization, and returns no row content. Rollback drops the function after the application stops calling it.
CREATE FUNCTION "stella_hold_retains_document_suggestion"(hold_id uuid, document_ids uuid[]) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.legal_holds h
    LEFT JOIN public.entities held_entity ON held_entity.id = h.entity_id
    JOIN public.entities document ON document.id = ANY(document_ids)
    JOIN public.workspaces document_matter
      ON document_matter.id = document.workspace_id
      AND document_matter.organization_id = h.organization_id
    JOIN public.docx_suggestions s
      ON s.workspace_id = document.workspace_id AND s.entity_id = document.id
    WHERE h.id = hold_id
      AND h.organization_id = CASE WHEN current_setting('role', true) = 'stella' THEN current_setting('app.organization_id', true) ELSE COALESCE(NULLIF(current_setting('app.organization_id', true), ''), h.organization_id) END
      AND h.released_at IS NULL
      AND document.workspace_id <> COALESCE(h.workspace_id, held_entity.workspace_id)
      AND s.source_data_workspace_ids @> ARRAY[COALESCE(h.workspace_id, held_entity.workspace_id)]
  );
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "stella_hold_retains_document_suggestion"(uuid, uuid[]) FROM PUBLIC;--> statement-breakpoint
-- The request role runs the document hold check that calls this function.
GRANT EXECUTE ON FUNCTION "stella_hold_retains_document_suggestion"(uuid, uuid[]) TO stella;--> statement-breakpoint

-- Whether an active hold is on one of the matters, itself or through a held
-- document in it. The deleting member may not read that document, so the hold
-- check must find its matter without their row policies.
-- stella-migration-safety: reviewed security-definer - read-only function with a fixed search path ending in pg_temp and PUBLIC execute revoked; a transaction that names an organization gets an answer about a hold of that organization only, the request role that names none gets no answer, and only the owner (scheduler, account deletion, teardown) may leave it out; it answers one boolean for an active hold and the matters it is given, and returns no row content. Rollback drops the function after the application stops calling it.
CREATE FUNCTION "stella_hold_is_on_matter"(hold_id uuid, matter_ids uuid[]) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.legal_holds h
    LEFT JOIN public.entities held_entity ON held_entity.id = h.entity_id
    WHERE h.id = hold_id
      AND h.organization_id = CASE WHEN current_setting('role', true) = 'stella' THEN current_setting('app.organization_id', true) ELSE COALESCE(NULLIF(current_setting('app.organization_id', true), ''), h.organization_id) END
      AND h.released_at IS NULL
      AND COALESCE(h.workspace_id, held_entity.workspace_id) = ANY(matter_ids)
  );
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "stella_hold_is_on_matter"(uuid, uuid[]) FROM PUBLIC;--> statement-breakpoint
-- The request role runs the matter and memory hold checks that call this function.
GRANT EXECUTE ON FUNCTION "stella_hold_is_on_matter"(uuid, uuid[]) TO stella;--> statement-breakpoint

-- A chat is held with every compaction in it that draws on the held matter:
-- the foreign keys of a deleted chat take those too.
-- stella-migration-safety: reviewed security-definer - same signature and grants as the function it replaces; a transaction that names an organization now gets an answer about a hold of that organization only, the request role that names none gets no answer, and only the owner (scheduler, account deletion, teardown) may leave it out; it reads one more table the chat's foreign keys cascade, still answers one boolean and returns no row content. Rollback restores the previous definition.
CREATE OR REPLACE FUNCTION "stella_hold_retains_chat_threads"(hold_id uuid, thread_ids uuid[]) RETURNS boolean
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
      AND h.organization_id = CASE WHEN current_setting('role', true) = 'stella' THEN current_setting('app.organization_id', true) ELSE COALESCE(NULLIF(current_setting('app.organization_id', true), ''), h.organization_id) END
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
        OR EXISTS (
          SELECT 1 FROM public.chat_thread_compactions k
          WHERE k.thread_id = c.id
            AND k.memory_extraction_data_workspace_ids @> ARRAY[matter.id]
        )
      )
  );
$$;
--> statement-breakpoint

-- Which of the contacts a legal hold retains, scoped as the reads above are.
-- stella-migration-safety: reviewed security-definer - same signature and grants as the function it replaces; a transaction that names an organization now gets an answer about a hold of that organization only, the request role that names none gets no answer, and only the owner (scheduler, account deletion, teardown) may leave it out; it still answers only which of the given contact ids an active hold retains and returns no row content. Rollback restores the previous definition.
CREATE OR REPLACE FUNCTION "stella_hold_retained_contacts"(hold_id uuid, contact_ids uuid[]) RETURNS uuid[]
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
    AND h.organization_id = CASE WHEN current_setting('role', true) = 'stella' THEN current_setting('app.organization_id', true) ELSE COALESCE(NULLIF(current_setting('app.organization_id', true), ''), h.organization_id) END
    AND h.released_at IS NULL
    AND retained.contact_id = ANY(contact_ids);
$$;--> statement-breakpoint

-- Whom a kept message is for: the thread's readers, as its edit history, or
-- the legal hold that retained the chat when its history was rewritten. The
-- default is a constant, so no existing row is rewritten; each one is part of
-- an edit history.
ALTER TABLE "chat_message_rewrites" ADD COLUMN "kept_for" varchar(16) DEFAULT 'thread' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_message_rewrites" ADD CONSTRAINT "chat_message_rewrites_kept_for_check" CHECK ("kept_for" IN ('thread', 'legal_hold')) NOT VALID;--> statement-breakpoint

-- A file given a new chat keeps its link to the one its member can no longer
-- open, as detached: the link ties that chat to the file's matter. Only the
-- chat a file opens with takes the file's slot. Every existing link is one.
ALTER TABLE "file_chat_threads" ADD COLUMN "detached_at" timestamp with time zone;--> statement-breakpoint
-- squawk-ignore require-concurrent-index-deletion -- rebuilt in this transaction; file_chat_threads holds one row for each file a member opened a chat on, and the one-second lock timeout bounds the wait
DROP INDEX "file_chat_threads_scope_uidx";--> statement-breakpoint
-- stella-migration-safety: reviewed add-unique-constraint - writers: apps/api/src/handlers/chat/file-thread-shared.ts, apps/api/src/handlers/entities/upload.ts; the index it replaces already refuses a second row for a file and member, and this one admits more; the previous release writes no detached row and runs unchanged under it, so a rollback leaves the index in place
-- squawk-ignore require-concurrent-index-creation -- built over those rows within the five-second statement timeout
CREATE UNIQUE INDEX "file_chat_threads_scope_uidx" ON "file_chat_threads" ("organization_id","workspace_id","user_id","entity_id","field_id") WHERE "detached_at" IS NULL;
