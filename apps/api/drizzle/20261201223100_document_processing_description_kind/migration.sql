SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Admit the description kind: a run that describes a processed file for the
-- member who asked. The replacement lists every earlier kind, so no row the
-- old check admitted is refused; the online constraint validation scans the
-- table outside this migration.
-- stella-migration-safety: reviewed drop-constraint - Drops only the kind check immediately replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "document_processing_runs"
  DROP CONSTRAINT "document_processing_runs_kind_values_check";--> statement-breakpoint

ALTER TABLE "document_processing_runs"
  ADD CONSTRAINT "document_processing_runs_kind_values_check"
    CHECK ("kind" IN ('native-extraction', 'ocr', 'structure', 'description')) NOT VALID;
