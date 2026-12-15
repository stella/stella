SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Keep the same settings row lock as the settings writer and prior workers.
-- stella-migration-safety: reviewed security-definer - Fixed search path, owner-only execution, one queued OCR run and one preference bit. No settings mutation.
CREATE FUNCTION public.stella_lock_ocr_preference(p_run_id uuid, p_organization_id text)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  -- Missing preferences default to off. An ineligible run returns NULL.
  SELECT coalesce((
    SELECT settings.document_processing_mode = 'searchable-text'
    FROM public.organization_settings AS settings
    WHERE settings.organization_id = job.organization_id
    FOR UPDATE OF settings
  ), false)
  FROM public.document_processing_runs AS job
  WHERE job.id = p_run_id
    AND job.organization_id = p_organization_id
    AND job.kind = 'ocr'
    AND job.status = 'queued'
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stella_lock_ocr_preference(uuid, text) FROM PUBLIC;
