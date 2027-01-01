SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Roll back reader code first. Existing rows stay unknown until a metadata write.
ALTER TABLE public.legislation_documents ADD COLUMN inline_script_version smallint;--> statement-breakpoint
GRANT SELECT (inline_script_version) ON TABLE public.legislation_documents TO stella_public_law_reader;--> statement-breakpoint

-- Compare jsonb directly so neither strings nor out-of-range numbers need casts.
CREATE FUNCTION public.legislation_inline_script_version()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  NEW.inline_script_version := CASE WHEN NEW.metadata -> 'inlineScriptVersion' = '1'::jsonb THEN 1 END;
  RETURN NEW;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.legislation_inline_script_version() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER legislation_inline_script_version
BEFORE INSERT OR UPDATE OF metadata, inline_script_version ON public.legislation_documents
FOR EACH ROW EXECUTE FUNCTION public.legislation_inline_script_version();
