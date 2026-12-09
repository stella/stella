-- requires: 20261101224034_case_law_parsed_input_state
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Whether a decision is a listing-only observation, as a typed column. The
-- marker itself stays in metadata, where the ingestion writers set it; this
-- column is derived from it and never written on its own. NULL until
-- derived: the trigger below derives it on every write that names metadata
-- or this column, and a scheduled backfill derives the rows written before
-- this migration. Readers move to it once every row is derived.
ALTER TABLE "case_law_decisions" ADD COLUMN "listing_only" boolean;--> statement-breakpoint

-- The one owner of the derivation: the trigger, the backfill and the parity
-- probe all call it. It answers exactly the negation of the publication
-- predicate's marker test (`storedObservationHasDetail`): a row with no
-- marker, or a marker that is not 'true', is not listing-only.
CREATE OR REPLACE FUNCTION case_law_listing_only(metadata jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $function$
  SELECT coalesce(
    jsonb_extract_path_text(metadata, '_stellaPartialObservation', 'isListingOnly') = 'true',
    false
  )
$function$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION derive_case_law_listing_only()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.listing_only := case_law_listing_only(NEW.metadata);
  RETURN NEW;
END
$function$;--> statement-breakpoint

-- Fires on every insert and on every update that names metadata or the
-- column itself, so a write that sets the column directly is re-derived
-- rather than trusted. No trigger on the table rewrites metadata, and the
-- name sorts among the last BEFORE triggers, so it reads the row the write
-- and the earlier triggers leave. An update naming neither column keeps the
-- stored value, which is derived from the unchanged metadata.
CREATE TRIGGER case_law_decisions_zz_listing_only
BEFORE INSERT OR UPDATE OF "metadata", "listing_only" ON "case_law_decisions"
FOR EACH ROW
EXECUTE FUNCTION derive_case_law_listing_only();
