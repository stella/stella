-- requires: 20261117160000_case_law_content_changed_at
-- requires: 20261030044733_case_law_extraction_warnings_generation
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Once object storage holds a decision's payload under its content hash (a
-- digest of the text, sections and AST), the payload columns are only a
-- copy: the trim clears them and a repack rewrites the object keys, and
-- neither changes the content. Two triggers compared such a write as a
-- content change: the content stamp moved because the full text's stored
-- size did, and the parsed-source invalidation dropped the parse proof. This
-- is the one owner of what a storage move is, called by both.
--
-- A move keeps the same content hash and leaves each payload column the
-- caller compares either unchanged or cleared. A first hash is not a move: a
-- single write can record a newly fetched document's hash while clearing the
-- columns, so only an equal hash proves the content is the same.
CREATE OR REPLACE FUNCTION case_law_payload_storage_move(
  old_content_hash text,
  new_content_hash text,
  payload_kept_or_cleared boolean
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $function$
  SELECT old_content_hash IS NOT NULL
    AND new_content_hash IS NOT DISTINCT FROM old_content_hash
    AND coalesce(payload_kept_or_cleared, false)
$function$;--> statement-breakpoint

-- The content stamp: full text still counts by its stored size, except where
-- the write is a storage move; a content hash that changes or is cleared is a
-- content change in its own right, since it digests the content. So is a
-- first hash on a row that held no full text: a document arrived straight
-- into object storage.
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
      NEW.metadata
    ) IS DISTINCT FROM ROW(
      OLD.source_id,
      OLD.redacted_at,
      OLD.country,
      OLD.case_number,
      OLD.court,
      OLD.decision_type,
      OLD.ecli,
      OLD.metadata
    )
    OR (
      octet_length(NEW.fulltext) IS DISTINCT FROM octet_length(OLD.fulltext)
      AND NOT case_law_payload_storage_move(
        OLD.content_hash,
        NEW.content_hash,
        NEW.fulltext IS NULL
          AND (NEW.sections IS NULL OR NEW.sections IS NOT DISTINCT FROM OLD.sections)
          AND (NEW.document_ast IS NULL
            OR NEW.document_ast IS NOT DISTINCT FROM OLD.document_ast)
      )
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

-- The parsed-source invalidation: every parse input as before, except that a
-- storage move of the payload keeps the proof. The parse was of the payload's
-- content, which a move does not change.
CREATE OR REPLACE FUNCTION invalidate_case_law_parsed_source()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF ROW(
    OLD."source_id",
    OLD."case_number",
    OLD."slug",
    OLD."case_number_type",
    OLD."source_document_id",
    OLD."ecli",
    OLD."court",
    OLD."court_id",
    OLD."country",
    OLD."language",
    OLD."sheet_number",
    OLD."language_group_key",
    OLD."decision_date",
    OLD."decision_type",
    OLD."extraction_warnings",
    OLD."source_url",
    OLD."document_url",
    OLD."metadata",
    OLD."citation_key",
    OLD."docket_family_key",
    OLD."parser_version",
    OLD."source_raw",
    OLD."source_raw_s3_key",
    OLD."source_raw_content_type",
    OLD."source_hash",
    OLD."source_hash_version",
    OLD."redacted_at"
  ) IS DISTINCT FROM ROW(
    NEW."source_id",
    NEW."case_number",
    NEW."slug",
    NEW."case_number_type",
    NEW."source_document_id",
    NEW."ecli",
    NEW."court",
    NEW."court_id",
    NEW."country",
    NEW."language",
    NEW."sheet_number",
    NEW."language_group_key",
    NEW."decision_date",
    NEW."decision_type",
    NEW."extraction_warnings",
    NEW."source_url",
    NEW."document_url",
    NEW."metadata",
    NEW."citation_key",
    NEW."docket_family_key",
    NEW."parser_version",
    NEW."source_raw",
    NEW."source_raw_s3_key",
    NEW."source_raw_content_type",
    NEW."source_hash",
    NEW."source_hash_version",
    NEW."redacted_at"
  ) OR (
    ROW(
      OLD."fulltext",
      OLD."sections",
      OLD."document_ast",
      OLD."content_hash",
      OLD."text_s3_key",
      OLD."normalized_s3_key",
      OLD."ast_s3_key"
    ) IS DISTINCT FROM ROW(
      NEW."fulltext",
      NEW."sections",
      NEW."document_ast",
      NEW."content_hash",
      NEW."text_s3_key",
      NEW."normalized_s3_key",
      NEW."ast_s3_key"
    )
    AND NOT case_law_payload_storage_move(
      OLD."content_hash",
      NEW."content_hash",
      (NEW."fulltext" IS NULL OR NEW."fulltext" IS NOT DISTINCT FROM OLD."fulltext")
        AND (NEW."sections" IS NULL OR NEW."sections" IS NOT DISTINCT FROM OLD."sections")
        AND (NEW."document_ast" IS NULL OR NEW."document_ast" IS NOT DISTINCT FROM OLD."document_ast")
    )
  ) THEN
    NEW.parsed_source_hash := NULL;
    NEW.parsed_source_hash_version := NULL;
    NEW.parsed_source_raw_s3_key := NULL;
  END IF;
  RETURN NEW;
END
$function$;
