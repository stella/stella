-- requires: 20261212061503_internal_library_schema
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- A reader can now highlight and comment on an internal library edition,
-- pinned to a parsed revision and section shard, on the same reader-annotation
-- rows used by public-law documents and matter content. Library editions are
-- organization-wide (workspace_id IS NULL), so the existing org + author/shared
-- RLS policies apply without matter-scope bypasses.
--
-- Additive for the rollout: the new columns are nullable and every row the
-- previous build writes leaves them null, which the new check accepts. The
-- checks and composite FK are added NOT VALID; the post-deploy online phase
-- validates them and builds the partial section index.
ALTER TABLE "legal_reader_annotations"
  ADD COLUMN IF NOT EXISTS "library_revision_id" uuid,
  ADD COLUMN IF NOT EXISTS "library_section_id" uuid;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - replaced in the same transaction by the same check over a superset of target types
ALTER TABLE "legal_reader_annotations"
  DROP CONSTRAINT IF EXISTS "legal_reader_annotations_target_type_values";--> statement-breakpoint

ALTER TABLE "legal_reader_annotations"
  ADD CONSTRAINT "legal_reader_annotations_target_type_values"
  CHECK ("target_type" IN ('decision', 'statute', 'verification-claim', 'matter-document', 'library-edition')) NOT VALID;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - drops only the constraint the next statement re-adds so a retried migration re-enters the same state
ALTER TABLE "legal_reader_annotations"
  DROP CONSTRAINT IF EXISTS "legal_reader_annotations_library_edition_shape";--> statement-breakpoint

ALTER TABLE "legal_reader_annotations"
  ADD CONSTRAINT "legal_reader_annotations_library_edition_shape"
  CHECK (
    ("target_type" = 'library-edition') = ("library_revision_id" IS NOT NULL AND "library_section_id" IS NOT NULL)
    AND ("target_type" <> 'library-edition' OR ("workspace_id" IS NULL AND "verification_run_id" IS NULL AND "verification_claim_id" IS NULL AND "entity_id" IS NULL AND "page_text_sha256" IS NULL))
  ) NOT VALID;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - drops only the constraint the next statement re-adds so a retried migration re-enters the same state
ALTER TABLE "legal_reader_annotations"
  DROP CONSTRAINT IF EXISTS "legal_reader_annotations_library_section_fk";--> statement-breakpoint

ALTER TABLE "legal_reader_annotations"
  ADD CONSTRAINT "legal_reader_annotations_library_section_fk"
  FOREIGN KEY ("organization_id", "target_id", "library_revision_id", "library_section_id")
  REFERENCES "public"."library_sections" ("organization_id", "edition_id", "revision_id", "id")
  ON DELETE CASCADE NOT VALID;--> statement-breakpoint
