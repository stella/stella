SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Two columns derived from metadata.publisherEvidence.dates of EU acts: the days an act or a part
-- of it applies from, and the days it ends. Both are read by one rule. NULL means not known: any
-- malformed entry, non-string annotation/rawLocator, date outside 1950-01-01..2100-12-31 or bound
-- overflow yields NULL for the entire column rather than a partial list or write error. The
-- publisher's open end (9999-12-31) states no end and is left out.
-- text_changed_on is the day a changed publisher text was noticed; a withdrawn version has none.
-- Also widens the withdrawal disposition basis pairing check to admit "taken-down".
-- Existing rows stay NULL until a metadata write; no backfill is needed because
-- national sources do not write publisherEvidence.dates.
CREATE FUNCTION public.legislation_applicability_dates()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  wanted text;
  max_entries integer;
  derived jsonb;
  raw_dates jsonb;
  elem jsonb;
  meaning_type text;
  norm text;
  scope_type text;
  raw_part text;
  part_text text;
  entries jsonb;
  seen_keys text[];
  entry_key text;
BEGIN
  IF NEW.window_disposition = 'withdrawn' THEN
    NEW.text_changed_on := NULL;
  END IF;

  FOREACH wanted IN ARRAY ARRAY['applicability', 'end-of-validity']
  LOOP
    derived := NULL;
    entries := '[]'::jsonb;
    seen_keys := ARRAY[]::text[];
    max_entries := CASE wanted WHEN 'applicability' THEN 64 ELSE 128 END;
    <<derive>>
    BEGIN
      IF NEW.country IS DISTINCT FROM 'EU'
         OR NEW.metadata IS NULL
         OR pg_catalog.jsonb_typeof(NEW.metadata) IS DISTINCT FROM 'object' THEN
        EXIT derive;
      END IF;

      raw_dates := NEW.metadata -> 'publisherEvidence' -> 'dates';
      IF raw_dates IS NULL THEN
        EXIT derive;
      END IF;
      IF pg_catalog.jsonb_typeof(raw_dates) IS DISTINCT FROM 'array'
         OR pg_catalog.jsonb_array_length(raw_dates) > 128 THEN
        EXIT derive;
      END IF;

      FOR elem IN SELECT value FROM pg_catalog.jsonb_array_elements(raw_dates)
      LOOP
        IF pg_catalog.jsonb_typeof(elem) IS DISTINCT FROM 'object' THEN
          EXIT derive;
        END IF;
        IF pg_catalog.jsonb_typeof(elem -> 'meaning') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(elem -> 'meaning' -> 'type') IS DISTINCT FROM 'string' THEN
          EXIT derive;
        END IF;

        meaning_type := elem -> 'meaning' ->> 'type';
        IF meaning_type NOT IN ('applicability', 'publication', 'adoption', 'entry-into-force', 'end-of-validity', 'other') THEN
          EXIT derive;
        END IF;

        IF meaning_type IS DISTINCT FROM wanted THEN
          CONTINUE;
        END IF;
        IF wanted = 'end-of-validity'
           AND COALESCE(elem ->> 'normalizedDate', elem ->> 'lexicalValue') = '9999-12-31' THEN
          CONTINUE;
        END IF;

        IF pg_catalog.jsonb_typeof(elem -> 'normalizedDate') IS DISTINCT FROM 'string' THEN
          EXIT derive;
        END IF;
        norm := elem ->> 'normalizedDate';
        IF norm !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
           OR NOT pg_catalog.pg_input_is_valid(norm, 'date')
           OR norm < '1950-01-01' COLLATE "C"
           OR norm > '2100-12-31' COLLATE "C" THEN
          EXIT derive;
        END IF;

        IF pg_catalog.jsonb_typeof(elem -> 'scope') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(elem -> 'scope' -> 'type') IS DISTINCT FROM 'string' THEN
          EXIT derive;
        END IF;
        scope_type := elem -> 'scope' ->> 'type';
        IF scope_type IS DISTINCT FROM 'work' AND scope_type IS DISTINCT FROM 'provision' THEN
          EXIT derive;
        END IF;

        IF (elem ? 'annotation')
           AND (elem -> 'annotation') IS DISTINCT FROM 'null'::jsonb
           AND pg_catalog.jsonb_typeof(elem -> 'annotation') IS DISTINCT FROM 'string' THEN
          EXIT derive;
        END IF;
        IF ((elem -> 'scope') ? 'rawLocator')
           AND (elem -> 'scope' -> 'rawLocator') IS DISTINCT FROM 'null'::jsonb
           AND pg_catalog.jsonb_typeof(elem -> 'scope' -> 'rawLocator') IS DISTINCT FROM 'string' THEN
          EXIT derive;
        END IF;

        raw_part := NULL;
        IF scope_type = 'provision' AND pg_catalog.jsonb_typeof(elem -> 'scope' -> 'rawLocator') = 'string' THEN
          raw_part := elem -> 'scope' ->> 'rawLocator';
        END IF;
        IF (raw_part IS NULL OR pg_catalog.btrim(raw_part) = '') AND pg_catalog.jsonb_typeof(elem -> 'annotation') = 'string' THEN
          raw_part := elem ->> 'annotation';
        END IF;

        part_text := NULL;
        IF raw_part IS NOT NULL THEN
          part_text := NULLIF(pg_catalog.btrim(raw_part), '');
          IF part_text IS NOT NULL AND pg_catalog.char_length(part_text) > 1024 THEN
            EXIT derive;
          END IF;
        END IF;

        entry_key := norm || '|' || scope_type || '|' || COALESCE(part_text, '');
        IF NOT (entry_key = ANY(seen_keys)) THEN
          IF pg_catalog.array_length(seen_keys, 1) >= max_entries THEN
            EXIT derive;
          END IF;
          seen_keys := pg_catalog.array_append(seen_keys, entry_key);
          entries := entries || pg_catalog.jsonb_build_array(
            CASE
              WHEN part_text IS NULL THEN pg_catalog.jsonb_build_object('on', norm, 'scope', scope_type)
              ELSE pg_catalog.jsonb_build_object('on', norm, 'scope', scope_type, 'part', part_text)
            END
          );
        END IF;
      END LOOP;

      IF pg_catalog.jsonb_array_length(entries) = 0 THEN
        EXIT derive;
      END IF;

      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          item ORDER BY (item ->> 'on') COLLATE "C" ASC, (item ->> 'scope') COLLATE "C" ASC, (item ->> 'part') COLLATE "C" ASC NULLS LAST
        ),
        '[]'::jsonb
      )
      INTO entries
      FROM pg_catalog.jsonb_array_elements(entries) AS item;

      derived := entries;
    END derive;

    IF wanted = 'applicability' THEN
      NEW.applicability_dates := derived;
    ELSE
      NEW.validity_end_dates := derived;
    END IF;
  END LOOP;
  RETURN NEW;
END
$function$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public.legislation_applicability_dates() FROM PUBLIC;--> statement-breakpoint

-- Single ALTER TABLE holds ACCESS EXCLUSIVE once for the nullable columns and the NOT VALID checks.
-- stella-migration-safety: reviewed drop-constraint - replaced in this statement by a check that admits every existing pair and adds 'taken-down' under 'withdrawn'. A failed statement keeps the former check.
ALTER TABLE public.legislation_documents
  ADD COLUMN applicability_dates jsonb,
  ADD COLUMN validity_end_dates jsonb,
  ADD COLUMN text_changed_on date,
  ADD CONSTRAINT "legislation_documents_applicability_dates_shape"
  CHECK (
    applicability_dates IS NULL
    OR CASE
      WHEN pg_catalog.jsonb_typeof(applicability_dates) = 'array'
      THEN pg_catalog.jsonb_array_length(applicability_dates) BETWEEN 1 AND 64
      ELSE false
    END
  )
  NOT VALID,
  ADD CONSTRAINT "legislation_documents_validity_end_dates_shape"
  CHECK (
    validity_end_dates IS NULL
    OR CASE
      WHEN pg_catalog.jsonb_typeof(validity_end_dates) = 'array'
      THEN pg_catalog.jsonb_array_length(validity_end_dates) BETWEEN 1 AND 128
      ELSE false
    END
  )
  NOT VALID,
  DROP CONSTRAINT IF EXISTS "legislation_documents_window_disposition_basis_pairing",
  ADD CONSTRAINT "legislation_documents_window_disposition_basis_pairing"
  CHECK (
    (window_disposition = 'effective' AND window_disposition_basis IS NULL)
    OR (window_disposition = 'never-in-force' AND (window_disposition_basis IS NOT NULL AND window_disposition_basis IN ('publisher-flag','replaced-same-day')))
    OR (window_disposition = 'invalid-window' AND (window_disposition_basis IS NOT NULL AND window_disposition_basis IN ('zero-length-window','reversed','missing-start','missing-end')))
    OR (window_disposition = 'withdrawn' AND (window_disposition_basis IS NOT NULL AND window_disposition_basis IN ('publisher-unlisted','listed-not-stored','deferred-promulgated','taken-down')))
  )
  NOT VALID;--> statement-breakpoint

CREATE TRIGGER legislation_applicability_dates
BEFORE INSERT OR UPDATE OF country, metadata, applicability_dates, validity_end_dates, window_disposition, text_changed_on
ON public.legislation_documents
FOR EACH ROW
EXECUTE FUNCTION public.legislation_applicability_dates();
