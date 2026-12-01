SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Each decision mirrors its source's redistribution policy, so the public
-- listing's indexes can hold only the rows it may show instead of walking a
-- withheld source's decisions and dropping them one by one. A constant
-- default rewrites no stored row: every existing decision starts `allowed`,
-- and the mirror job rewrites the decisions of the sources that are not
-- (`src/lib/scheduler/tasks/case-law-source-redistribution-mirror.ts`).
-- Readers keep joining the source's own policy, so a row the mirror has not
-- reached yet is still never served.
ALTER TABLE "case_law_decisions"
  ADD COLUMN "source_redistribution" varchar(16) DEFAULT 'allowed' NOT NULL;--> statement-breakpoint

-- Validated online (`constraints-case-law-decision-source-redistribution`).
ALTER TABLE "case_law_decisions"
  ADD CONSTRAINT "case_law_decisions_source_redistribution_values"
  CHECK ("source_redistribution" IN ('allowed', 'withheld')) NOT VALID;--> statement-breakpoint

-- The policy's epoch: the trigger below advances it on every change of the
-- policy, and the mirror job records the epoch it has walked a source's
-- decisions to. Every source starts at epoch 1 with nothing mirrored. At
-- epoch 1 a source whose policy allows redistribution holds only `allowed`
-- decisions (the default, or what the trigger derived), so the job settles
-- it without a walk; a withheld one is walked.
ALTER TABLE "case_law_sources"
  ADD COLUMN "redistribution_epoch" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "case_law_sources"
  ADD COLUMN "redistribution_mirrored_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint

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

-- Every writer, whichever role and code version, gets the value from the
-- source row: a writer cannot set it. The mirror job's rewrite names the
-- column, so it is derived again from the policy current at that moment.
-- stella-migration-safety: reviewed security-definer - reads one case_law_sources row by primary key to derive the written row's column; fixed search path, no dynamic SQL, exposes nothing to the caller
CREATE FUNCTION public.derive_case_law_decision_source_redistribution()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  policy varchar(16);
BEGIN
  SELECT CASE
      WHEN source.descriptor IS NULL
        OR (source.descriptor ->> 'allowsRedistribution') = 'true'
      THEN 'allowed'
      ELSE 'withheld'
    END
  INTO policy
  FROM public.case_law_sources AS source
  WHERE source.id = NEW.source_id;
  -- A missing source fails the foreign key right after this trigger.
  IF FOUND THEN
    NEW.source_redistribution := policy;
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.derive_case_law_decision_source_redistribution() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_decisions_source_redistribution
BEFORE INSERT OR UPDATE OF source_id, source_redistribution ON "case_law_decisions"
FOR EACH ROW
EXECUTE FUNCTION public.derive_case_law_decision_source_redistribution();--> statement-breakpoint

-- A writer cannot move the epoch: only a change of the policy advances it,
-- and the mirror job only ever raises the mirrored epoch to it.
CREATE FUNCTION public.advance_case_law_source_redistribution_epoch()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.redistribution_epoch := 1;
    NEW.redistribution_mirrored_epoch := 0;
    RETURN NEW;
  END IF;
  NEW.redistribution_epoch := OLD.redistribution_epoch;
  IF (OLD.descriptor IS NULL OR (OLD.descriptor ->> 'allowsRedistribution') = 'true')
    IS DISTINCT FROM (NEW.descriptor IS NULL OR (NEW.descriptor ->> 'allowsRedistribution') = 'true')
  THEN
    NEW.redistribution_epoch := OLD.redistribution_epoch + 1;
  END IF;
  IF NEW.redistribution_mirrored_epoch > NEW.redistribution_epoch
    OR NEW.redistribution_mirrored_epoch < OLD.redistribution_mirrored_epoch
  THEN
    NEW.redistribution_mirrored_epoch := OLD.redistribution_mirrored_epoch;
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.advance_case_law_source_redistribution_epoch() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_sources_redistribution_epoch
BEFORE INSERT OR UPDATE OF descriptor, redistribution_epoch, redistribution_mirrored_epoch ON "case_law_sources"
FOR EACH ROW
EXECUTE FUNCTION public.advance_case_law_source_redistribution_epoch();--> statement-breakpoint

-- The listing indexes are built concurrently after deploy by their online
-- migration entry in src/db/online-migration-entries/.
