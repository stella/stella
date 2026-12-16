SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- An absorbed row names the decision a read of its id opens, so that decision
-- is never itself absorbed: one hop is always the last. Absorbing a decision
-- moves the rows that name it first (`supplement-absorption.ts`). At most 64
-- rows name one decision (`DECISION_ABSORBED_ROWS_MAX`), so a read limited to
-- that many returns them all. Two writers can each hold one half of a chain,
-- or the last free place, so both rules are checked under row locks: the row
-- being absorbed FOR UPDATE, the decision it goes into FOR NO KEY UPDATE, so
-- each check reads what the other writer committed. An absorption holds both
-- already, taken in id order with every row it writes
-- (`absorption-row-locks.ts`), so here they are only confirmed and never
-- waited for. The rows that name a decision are read from their partial
-- index.
CREATE FUNCTION public.case_law_decision_absorption_one_hop()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  target uuid := (NEW.metadata -> '_stellaAbsorbedInto' ->> 'decisionId')::uuid;
  target_went_into text;
BEGIN
  PERFORM 1 FROM public.case_law_decisions AS decision
    WHERE decision.id = NEW.id
    FOR UPDATE;
  SELECT decision.metadata -> '_stellaAbsorbedInto' ->> 'decisionId'
    INTO target_went_into
    FROM public.case_law_decisions AS decision
    WHERE decision.id = target
    FOR NO KEY UPDATE;
  IF target = NEW.id OR target_went_into IS NOT NULL THEN
    RAISE EXCEPTION 'decision % cannot be absorbed into absorbed decision %', NEW.id, target
      USING ERRCODE = 'check_violation',
        CONSTRAINT = 'case_law_decision_absorption_one_hop';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.case_law_decisions AS decision
    WHERE (decision.metadata -> '_stellaAbsorbedInto' ->> 'decisionId') = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'decision % cannot be absorbed while another row names it', NEW.id
      USING ERRCODE = 'check_violation',
        CONSTRAINT = 'case_law_decision_absorption_one_hop';
  END IF;
  IF (
    SELECT count(*) FROM (
      SELECT 1 FROM public.case_law_decisions AS decision
      WHERE (decision.metadata -> '_stellaAbsorbedInto' ->> 'decisionId') = target::text
        AND decision.id <> NEW.id
      LIMIT 64
    ) AS absorbed
  ) = 64 THEN
    RAISE EXCEPTION 'decision % already holds as many absorbed decisions as one takes', target
      USING ERRCODE = 'check_violation',
        CONSTRAINT = 'case_law_decision_absorbed_rows_max';
  END IF;
  RETURN NEW;
END;
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_decision_absorption_one_hop() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_decision_absorption_one_hop_insert
BEFORE INSERT ON public.case_law_decisions
FOR EACH ROW
WHEN ((NEW.metadata -> '_stellaAbsorbedInto' ->> 'decisionId') IS NOT NULL)
EXECUTE FUNCTION public.case_law_decision_absorption_one_hop();--> statement-breakpoint

CREATE TRIGGER case_law_decision_absorption_one_hop_update
BEFORE UPDATE OF metadata ON public.case_law_decisions
FOR EACH ROW
WHEN ((NEW.metadata -> '_stellaAbsorbedInto' ->> 'decisionId') IS NOT NULL
  AND (NEW.metadata -> '_stellaAbsorbedInto' ->> 'decisionId')
    IS DISTINCT FROM (OLD.metadata -> '_stellaAbsorbedInto' ->> 'decisionId'))
EXECUTE FUNCTION public.case_law_decision_absorption_one_hop();
