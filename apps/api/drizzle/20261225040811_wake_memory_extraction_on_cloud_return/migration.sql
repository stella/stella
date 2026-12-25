SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The trigger derives the tenant solely from the updated thread row.
-- SECURITY DEFINER lets ordinary tenant writes wake the root-only scheduler
-- queue without granting application code cross-tenant access.
-- stella-migration-safety: reviewed security-definer - wakes the tenant's own memory extraction queue using NEW.organization_id only; search_path is pinned to pg_catalog, pg_temp and execute is revoked from PUBLIC
CREATE FUNCTION public."stella_wake_memory_extraction_on_cloud_return"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
	IF NEW.organization_id IS NOT NULL
		AND NEW.used_anonymization = false
		AND NEW.chat_local_run_target IS NULL
	THEN
		-- Always take the settings row so a wake-up waits for a running settlement
		-- and a claim skips the organization until the wake-up commits.
		UPDATE public.organization_settings AS settings
		SET memory_extraction_scheduled_at = CASE
			WHEN settings.memory_extraction_scheduled_at IS NULL
				OR settings.memory_extraction_scheduled_at > pg_catalog.now()
			THEN pg_catalog.now()
			ELSE settings.memory_extraction_scheduled_at
		END
		WHERE settings.organization_id = NEW.organization_id
			AND settings.memory_extraction_enabled = true
			AND settings.memory_extraction_enabled_at IS NOT NULL
			AND EXISTS (
				SELECT 1
				FROM public.chat_thread_compactions AS compaction
				WHERE compaction.thread_id = NEW.id
					AND compaction.memory_extraction_organization_id = settings.organization_id
					AND compaction.memory_extraction_consent_at = settings.memory_extraction_enabled_at
					AND compaction.memory_extracted_at IS NULL
					AND compaction.status = 'active'
					AND compaction.created_at >= settings.memory_extraction_enabled_at
			);
	END IF;

	RETURN NULL;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."stella_wake_memory_extraction_on_cloud_return"() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER "chat_threads_wake_memory_extraction_on_cloud_return"
AFTER UPDATE OF "chat_local_run_target"
ON public."chat_threads"
FOR EACH ROW
WHEN (
	OLD."chat_local_run_target" IS NOT NULL
	AND NEW."chat_local_run_target" IS NULL
	AND NEW."used_anonymization" = false
)
EXECUTE FUNCTION public."stella_wake_memory_extraction_on_cloud_return"();
