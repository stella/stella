SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- When the latest wording a legislation version incorporates was published,
-- and the kind of a text that applies as first published until its
-- publisher's first consolidation. Additive only: every existing row reads
-- as a version whose source states no publication, and the widened kind list
-- admits every stored kind. Both checks are added NOT VALID; the online phase
-- validates them outside this migration.

-- Nullable with no default, so no row is rewritten.
ALTER TABLE "legislation_documents"
  ADD COLUMN "wording_publication" jsonb;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Drops only the expression kind check replaced below in the same transaction with a superset of its values; no row data or unrelated constraints are changed.
ALTER TABLE "legislation_documents"
  DROP CONSTRAINT "legislation_documents_expression_kind_values";--> statement-breakpoint

ALTER TABLE "legislation_documents"
  ADD CONSTRAINT "legislation_documents_expression_kind_values"
  CHECK ("expression_kind" IN ('consolidation','promulgated','as-published','unversioned'))
  NOT VALID;--> statement-breakpoint

ALTER TABLE "legislation_documents"
  ADD CONSTRAINT "legislation_documents_wording_publication_shape"
  CHECK (wording_publication IS NULL
  OR wording_publication = '{"type": "incomplete-evidence"}'::jsonb
  OR coalesce(
    wording_publication->>'type' = 'published'
    AND wording_publication->>'on' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND pg_input_is_valid(wording_publication->>'on', 'date')
    AND jsonb_typeof(wording_publication->'act') = 'string'
    AND length(wording_publication->>'act') BETWEEN 1 AND 256
    AND wording_publication - 'type' - 'on' - 'act' = '{}'::jsonb,
    false
  ))
  NOT VALID;
