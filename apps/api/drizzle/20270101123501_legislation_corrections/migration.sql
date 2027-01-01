SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Corrections an act's publisher printed beside it, and the places in its text
-- they concern. The stored text and its hash do not change.
CREATE TABLE "legislation_corrigenda" (
  "source_id" uuid NOT NULL,
  "eli" varchar(512) NOT NULL,
  "language" varchar(16) NOT NULL,
  "corrigendum" varchar(128) NOT NULL,
  "published_on" date,
  "url" varchar(2048) NOT NULL,
  "state" text NOT NULL,
  "recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "legislation_corrigenda_pk" PRIMARY KEY ("source_id", "eli", "language", "corrigendum"),
  CONSTRAINT "legislation_corrigenda_source_fk" FOREIGN KEY ("source_id") REFERENCES "legislation_sources"("id") ON DELETE CASCADE,
  CONSTRAINT "legislation_corrigenda_values" CHECK (btrim("eli") <> '' AND btrim("language") <> '' AND btrim("corrigendum") <> '' AND "url" ~ '^https://[^/[:space:]]+[^[:space:]]*$' AND "state" IN ('not-read','read-in-part','no-amount-or-date','amount-or-date-unplaced','amount-or-date-placed'))
);--> statement-breakpoint
CREATE TABLE "legislation_correction_places" (
  "source_id" uuid NOT NULL,
  "eli" varchar(512) NOT NULL,
  "language" varchar(16) NOT NULL,
  "ordinal" integer NOT NULL,
  "number_kind" text NOT NULL,
  "printed" varchar(256) NOT NULL,
  "words_before" text NOT NULL,
  "words_after" text NOT NULL,
  "anchor" varchar(256),
  "corrigendum" varchar(128),
  "corrected" varchar(256),
  "corrected_phrase" varchar(300),
  "other_readings" jsonb,
  "read_unit" text,
  "read_number" varchar(32),
  "read_value" varchar(256),
  CONSTRAINT "legislation_correction_places_pk" PRIMARY KEY ("source_id", "eli", "language", "ordinal"),
  CONSTRAINT "legislation_correction_places_source_fk" FOREIGN KEY ("source_id") REFERENCES "legislation_sources"("id") ON DELETE CASCADE,
  CONSTRAINT "legislation_correction_places_corrigendum_fk" FOREIGN KEY ("source_id", "eli", "language", "corrigendum") REFERENCES "legislation_corrigenda"("source_id", "eli", "language", "corrigendum") ON DELETE CASCADE,
  CONSTRAINT "legislation_correction_places_basis" CHECK (CASE WHEN "corrigendum" IS NOT NULL THEN "corrected" IS NOT NULL AND "other_readings" IS NULL AND num_nonnulls("read_unit", "read_number", "read_value") = 0 WHEN "other_readings" IS NOT NULL THEN CASE WHEN jsonb_typeof("other_readings") = 'array' THEN jsonb_array_length("other_readings") > 0 AND jsonb_array_length("other_readings") = jsonb_array_length(jsonb_path_query_array("other_readings", '$[*] ? (@.language like_regex "[^ ]" && @.reading like_regex "[^ ]")')) ELSE false END AND num_nonnulls("corrected", "corrected_phrase", "read_unit", "read_number", "read_value") = 0 ELSE num_nonnulls("read_unit", "read_number", "read_value") = 3 AND num_nonnulls("corrected", "corrected_phrase") = 0 END),
  CONSTRAINT "legislation_correction_places_values" CHECK ("ordinal" >= 0 AND btrim("anchor") IS DISTINCT FROM '' AND btrim("printed") <> '' AND btrim("corrected") IS DISTINCT FROM '' AND btrim("corrected_phrase") IS DISTINCT FROM '' AND btrim("read_number") IS DISTINCT FROM '' AND btrim("read_value") IS DISTINCT FROM '' AND "read_unit" IN ('article','paragraph','point','table') AND btrim("words_before" || "words_after") <> '' AND length("words_before") <= 400 AND length("words_after") <= 400 AND "number_kind" IN ('money','percent','date','deadline','reference','other'))
);--> statement-breakpoint
ALTER TABLE "legislation_corrigenda" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "legislation_corrigenda" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- stella-migration-safety: reviewed permissive-policy - Forced RLS owner access; the request role has no table privileges.
CREATE POLICY "legislation_corrigenda_owner_access" ON "legislation_corrigenda" AS PERMISSIVE FOR ALL TO public USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "legislation_corrigenda" AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "legislation_corrigenda" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "legislation_corrigenda" TO stella_ingestion;--> statement-breakpoint
ALTER TABLE "legislation_correction_places" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "legislation_correction_places" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- stella-migration-safety: reviewed permissive-policy - Forced RLS owner access; the request role has no table privileges.
CREATE POLICY "legislation_correction_places_owner_access" ON "legislation_correction_places" AS PERMISSIVE FOR ALL TO public USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "legislation_correction_places" AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "legislation_correction_places" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "legislation_correction_places" TO stella_ingestion;--> statement-breakpoint

-- One act's corrections in one language, until the transaction ends. Whoever
-- writes them, or takes a version of the act away, holds this lock before it
-- asks what is left, so the second sees what the first decided. It is taken
-- after the source and the version rows, never before them.
CREATE FUNCTION public.lock_legislation_corrections(source_id uuid, eli text, language text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT pg_advisory_xact_lock(hashtextextended('legislation-corrections:' || source_id::text || ':' || language || ':' || eli, 0))
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.lock_legislation_corrections(uuid, text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.lock_legislation_corrections(uuid, text, text) TO stella_ingestion;--> statement-breakpoint

-- The words around a place are a piece of the act's text. They go in the
-- transaction that withdraws or deletes the last version carrying them, or
-- makes it a version of another act, whichever writer runs it. A corrigendum
-- that had its place then has none. Only a country that corrects beside the
-- text can have places, so a row of any other country never reaches the
-- function. A snapshot older than the lock could not see what another
-- transaction decided, so it is refused.
CREATE FUNCTION public.erase_legislation_correction_places()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'withdrawing or deleting an act whose corrections stand beside its text requires a read committed transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM public.lock_legislation_corrections(OLD.source_id, OLD.eli, OLD.language);
  IF EXISTS (
    SELECT 1
      FROM public.legislation_documents AS kept
     WHERE kept.source_id = OLD.source_id
       AND kept.eli = OLD.eli
       AND kept.language = OLD.language
       AND kept.id <> OLD.id
       AND kept.window_disposition <> 'withdrawn'
  ) THEN
    RETURN NULL;
  END IF;
  DELETE FROM public.legislation_correction_places AS place
   WHERE place.source_id = OLD.source_id
     AND place.eli = OLD.eli
     AND place.language = OLD.language;
  UPDATE public.legislation_corrigenda AS listed
     SET state = 'amount-or-date-unplaced'
   WHERE listed.source_id = OLD.source_id
     AND listed.eli = OLD.eli
     AND listed.language = OLD.language
     AND listed.state = 'amount-or-date-placed';
  RETURN NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.erase_legislation_correction_places() FROM PUBLIC;--> statement-breakpoint

-- A place written while its act is being withdrawn waits for that transaction
-- and is then refused; a withdrawal that comes second erases it.
CREATE FUNCTION public.require_readable_act_for_correction_place()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'writing a correction place requires a read committed transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM public.lock_legislation_corrections(NEW.source_id, NEW.eli, NEW.language);
  IF NOT EXISTS (
    SELECT 1
      FROM public.legislation_documents AS act
     WHERE act.source_id = NEW.source_id
       AND act.eli = NEW.eli
       AND act.language = NEW.language
       AND act.country IN ('EU')
       AND act.window_disposition <> 'withdrawn'
  ) THEN
    RAISE EXCEPTION 'a correction place requires a version of its act that is not withdrawn, in a country that corrects beside the text'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.require_readable_act_for_correction_place() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER legislation_correction_places_readable_act
BEFORE INSERT OR UPDATE ON public.legislation_correction_places
FOR EACH ROW
EXECUTE FUNCTION public.require_readable_act_for_correction_place();--> statement-breakpoint
CREATE TRIGGER legislation_correction_places_withdrawn
AFTER UPDATE OF window_disposition, source_id, eli, language, country ON public.legislation_documents
FOR EACH ROW
WHEN (OLD.country IN ('EU') AND ((NEW.window_disposition = 'withdrawn' AND OLD.window_disposition <> 'withdrawn') OR (NEW.source_id, NEW.eli, NEW.language, NEW.country) IS DISTINCT FROM (OLD.source_id, OLD.eli, OLD.language, OLD.country)))
EXECUTE FUNCTION public.erase_legislation_correction_places();--> statement-breakpoint
CREATE TRIGGER legislation_correction_places_deleted
AFTER DELETE ON public.legislation_documents
FOR EACH ROW
WHEN (OLD.country IN ('EU'))
EXECUTE FUNCTION public.erase_legislation_correction_places();
