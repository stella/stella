SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Template use is counted in library_usage_items, whatever its age, and the
-- online repair library-usage-all-time-template-counters moved each
-- template's former lifetime counter there and zeroed it. A counter it has
-- not moved stops the migration instead of being dropped.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "templates"
     WHERE "use_count" <> 0 OR "last_used_at" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'templates.use_count or templates.last_used_at still holds a value: deploy the previous release and let its pending online repairs finish first';
  END IF;
END
$$;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-column - the all-time carry moved every value into library_usage_items, and the release before this one no longer reads or writes it.
ALTER TABLE "templates" DROP COLUMN IF EXISTS "use_count";--> statement-breakpoint
-- stella-migration-safety: reviewed drop-column - the all-time carry moved every value into library_usage_items, and the release before this one no longer reads or writes it.
ALTER TABLE "templates" DROP COLUMN IF EXISTS "last_used_at";
