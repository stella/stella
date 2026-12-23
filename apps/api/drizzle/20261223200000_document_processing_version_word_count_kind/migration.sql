-- requires: 20261010212100_document_processing_retry_fence
-- requires: 20261204100200_document_processing_description_kind
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Admit the version-word-count kind: a run that counts the words a version
-- adds and removes against its predecessor. The kind check is replaced under
-- the same name, so a release that validates it still finds it; the
-- replacement lists every earlier kind, so no row the old check admitted is
-- refused, and the online constraint validation scans the table outside this
-- migration.
-- stella-migration-safety: reviewed drop-constraint - Drops only the kind check replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "document_processing_runs"
  DROP CONSTRAINT "document_processing_runs_kind_values_check";--> statement-breakpoint

ALTER TABLE "document_processing_runs"
  ADD CONSTRAINT "document_processing_runs_kind_values_check"
    CHECK ("kind" IN ('native-extraction', 'ocr', 'structure', 'description', 'version-word-count')) NOT VALID;--> statement-breakpoint

-- The transaction that writes a version also writes the request to count its
-- words. Like the native extraction policy, this one admits only the fresh
-- shape, for a file of a live version in a workspace the session holds; every
-- later state belongs to the worker, and updates and deletes stay denied.
CREATE POLICY "document_processing_runs_version_word_count_insert"
  ON "document_processing_runs" AS PERMISSIVE FOR INSERT TO stella
  WITH CHECK (((
    CASE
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
  END AND organization_id =
    (SELECT current_setting(
      'app.organization_id', true
    ))
  ) AND (
    kind = 'version-word-count'
    AND request_source = 'upload'
    AND status = 'queued'
    AND requested_by IS NULL
    AND attempt_count = 0
    AND processor_version = 1
    AND progress_completed = 0
    AND progress_total IS NULL
    AND error_code IS NULL
    AND error_message IS NULL
    AND error_at IS NULL
    AND claimed_at IS NULL
    AND claimed_by IS NULL
    AND deadline_scout_attempt_count = 0
    AND deadline_scout_claimed_at IS NULL
    AND deadline_scout_error_code IS NULL
    AND deadline_scout_status = 'not_requested'
    AND next_attempt_at IS NULL
    AND next_delivery_at IS NULL
    AND started_at IS NULL
    AND finished_at IS NULL
    AND created_at = CURRENT_TIMESTAMP
    AND updated_at = CURRENT_TIMESTAMP
    AND EXISTS (
      SELECT 1
      FROM entity_versions word_count_version
      INNER JOIN fields word_count_field
        ON word_count_field.id = document_processing_runs.field_id
        AND word_count_field.workspace_id = document_processing_runs.workspace_id
        AND word_count_field.entity_version_id = word_count_version.id
      WHERE word_count_version.id = document_processing_runs.entity_version_id
        AND word_count_version.entity_id = document_processing_runs.entity_id
        AND word_count_version.workspace_id = document_processing_runs.workspace_id
        AND word_count_version.deleted_at IS NULL
        AND word_count_field.content->>'type' = 'file'
        AND word_count_field.content->>'id' = document_processing_runs.source_file_id::text
        AND word_count_field.content->>'sha256Hex' = document_processing_runs.source_sha256_hex
    )
  )));
