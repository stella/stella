-- requires: 20261209080000_case_law_payload_storage_move
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The full text's size in UTF-8 bytes, wherever the text is stored. Nullable
-- with no default, so adding it rewrites no stored row; unindexed, so writing
-- it keeps an update HOT. NULL: no full text, or a size not known (rows whose
-- text left Postgres before this column; a later reparse measures them).
ALTER TABLE "case_law_decisions" ADD COLUMN "fulltext_bytes" integer;--> statement-breakpoint

-- The decision views expand SELECT * when defined, so they are redefined to
-- carry the new column with their filters unchanged.
CREATE OR REPLACE VIEW "case_law_published_decisions" AS
SELECT *
FROM "case_law_decisions"
WHERE (redacted_at IS NULL AND jsonb_extract_path_text(metadata, '_stellaPartialObservation', 'isListingOnly') is distinct from 'true');--> statement-breakpoint

CREATE OR REPLACE VIEW "case_law_unredacted_decisions" AS
SELECT *
FROM "case_law_decisions"
WHERE redacted_at IS NULL;--> statement-breakpoint

-- The trigger below owns every value. While the full text is in `fulltext`
-- it is measured from there (`octet_length` reads the stored value's header,
-- never the text). Once only object storage holds it:
-- - under the same content hash the size is the one the row already had (a
--   row written before this column has it only as its inline text's size),
--   so a trim or repack cannot change it;
-- - under a new content hash it is the size the settling writer declares,
--   which `corpusMirrorColumns` requires with every settled write;
-- - without a content hash no copy exists, so there is no size.
CREATE FUNCTION derive_case_law_fulltext_bytes()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.fulltext IS NOT NULL THEN
    NEW.fulltext_bytes := octet_length(NEW.fulltext);
  ELSIF NEW.content_hash IS NULL THEN
    NEW.fulltext_bytes := NULL;
  ELSIF TG_OP = 'UPDATE' AND NEW.content_hash = OLD.content_hash THEN
    NEW.fulltext_bytes := coalesce(
      OLD.fulltext_bytes,
      octet_length(OLD.fulltext)
    );
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint

-- Row triggers of one timing fire in name order: after the redaction fence,
-- which can clear the full text, and before the content stamp, which
-- compares the size this leaves.
CREATE TRIGGER case_law_decisions_zx_fulltext_bytes
BEFORE INSERT OR UPDATE ON "case_law_decisions"
FOR EACH ROW
EXECUTE FUNCTION derive_case_law_fulltext_bytes();--> statement-breakpoint

-- The content stamp. The content columns are CASE_LAW_CONTENT_COLUMNS in
-- src/db/case-law-content-changed-at.ts; its test holds this function to it.
-- - Values compared as they are, from source_id to language.
-- - The full text by its size wherever it is stored, so a storage move (the
--   settle that trims, a trim or repack) leaves it alone. The old size falls
--   back to the inline text's for a row written before the size column, so
--   its first later write is not taken for a change.
-- - Sections and AST by value, in their own trigger below.
-- - The content hash, which digests the content: a change or a clear is a
--   content change. A first hash is one only on a row that held no full
--   text, where a document arrived straight into object storage; on a row
--   whose text was inline it records that same text's new place.
CREATE OR REPLACE FUNCTION stamp_case_law_content_change()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.content_changed_at := CASE
      WHEN NEW.created_at BETWEEN clock_timestamp() - interval '1 second'
        AND clock_timestamp()
      THEN NEW.created_at
      ELSE clock_timestamp()
    END;
  ELSIF ROW(
      NEW.source_id,
      NEW.redacted_at,
      NEW.country,
      NEW.case_number,
      NEW.court,
      NEW.decision_type,
      NEW.ecli,
      NEW.metadata,
      NEW.decision_date,
      NEW.source_document_id,
      NEW.language,
      NEW.fulltext_bytes
    ) IS DISTINCT FROM ROW(
      OLD.source_id,
      OLD.redacted_at,
      OLD.country,
      OLD.case_number,
      OLD.court,
      OLD.decision_type,
      OLD.ecli,
      OLD.metadata,
      OLD.decision_date,
      OLD.source_document_id,
      OLD.language,
      coalesce(OLD.fulltext_bytes, octet_length(OLD.fulltext))
    )
    OR (
      OLD.content_hash IS NOT NULL
      AND NEW.content_hash IS DISTINCT FROM OLD.content_hash
    )
    OR (
      OLD.content_hash IS NULL
      AND OLD.fulltext IS NULL
      AND NEW.content_hash IS NOT NULL
    )
  THEN
    NEW.content_changed_at := clock_timestamp();
  ELSE
    NEW.content_changed_at := OLD.content_changed_at;
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint

-- Sections and AST, compared by value. The trigger fires only for a write
-- that sets either column (UPDATE OF), so a write that leaves them alone
-- never reads them, and one that sets them already sent the whole value.
-- Any other value is a change, whatever its size and whatever the content
-- hash says. The one exemption is a storage move: each column kept or
-- cleared, under the same content hash or at the settle that records a
-- first hash. It fires after the stamp above (name order), which has
-- already discarded a writer's own stamp, so it only ever moves it.
CREATE FUNCTION stamp_case_law_structure_change()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
  kept_or_cleared boolean :=
    (NEW.sections IS NULL OR NEW.sections IS NOT DISTINCT FROM OLD.sections)
    AND (NEW.document_ast IS NULL
      OR NEW.document_ast IS NOT DISTINCT FROM OLD.document_ast);
BEGIN
  IF ROW(NEW.sections, NEW.document_ast)
      IS DISTINCT FROM ROW(OLD.sections, OLD.document_ast)
    AND NOT (
      kept_or_cleared
      AND (
        (OLD.content_hash IS NULL AND NEW.content_hash IS NOT NULL)
        OR case_law_payload_storage_move(OLD.content_hash, NEW.content_hash, true)
      )
    )
  THEN
    NEW.content_changed_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint

CREATE TRIGGER case_law_decisions_zy_content_changed_at_structure
BEFORE UPDATE OF "sections", "document_ast" ON "case_law_decisions"
FOR EACH ROW
EXECUTE FUNCTION stamp_case_law_structure_change();
