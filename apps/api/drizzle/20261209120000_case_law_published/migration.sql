-- requires: 20261209090911_case_law_listing_only
-- requires: 20261209110213_case_law_decision_retired_at
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Whether a decision is public, as a typed column: not redacted, not a
-- listing-only observation and not retired. It is derived from those typed
-- columns and never written on its own. NULL while `listing_only` is not yet
-- derived; the listing-only backfill sets that column, and this trigger
-- derives this one in the same row version. Readers move to it once every
-- row holds it.
ALTER TABLE "case_law_decisions" ADD COLUMN "published" boolean;--> statement-breakpoint

-- The one owner of the rule: the trigger and the parity probe call it.
-- Unknown (NULL) while listing_only is unknown, never guessed.
CREATE OR REPLACE FUNCTION case_law_published(
  redacted_at timestamptz,
  listing_only boolean,
  retired_at timestamptz
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $function$
  SELECT CASE
    WHEN listing_only IS NULL THEN NULL
    ELSE redacted_at IS NULL AND NOT listing_only AND retired_at IS NULL
  END
$function$;--> statement-breakpoint

-- Both derivation triggers name their function's schema, so they work under
-- any caller's search_path (a SECURITY DEFINER writer may pin a narrow one).
CREATE OR REPLACE FUNCTION derive_case_law_published()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.published := public.case_law_published(NEW.redacted_at, NEW.listing_only, NEW.retired_at);
  RETURN NEW;
END
$function$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION derive_case_law_listing_only()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.listing_only := public.case_law_listing_only(NEW.metadata);
  RETURN NEW;
END
$function$;--> statement-breakpoint

-- Fires on every insert and on every update that names an input or the
-- column itself, so a direct write is re-derived rather than trusted.
-- `metadata` is named because the listing-only trigger derives
-- `listing_only` from it in the same write. The name sorts right after
-- `case_law_decisions_zz_listing_only`, so it reads the listing-only value
-- that write leaves, and before the parsed-input state trigger, which stays
-- last. No trigger in between writes an input.
CREATE TRIGGER case_law_decisions_zz_listing_only_published
BEFORE INSERT OR UPDATE OF "redacted_at", "listing_only", "retired_at", "metadata", "published" ON "case_law_decisions"
FOR EACH ROW
EXECUTE FUNCTION derive_case_law_published();
