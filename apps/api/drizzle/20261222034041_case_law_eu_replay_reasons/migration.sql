-- requires: 20261003123500_case_law_replay_receipts
-- requires: 20261022120000_case_law_batch_slots
-- requires: 20261206070849_shared_text_rule_replay_identity
-- requires: 20261209110213_case_law_decision_retired_at
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Why the latest replay of each named EU decision did not parse its stored
-- payload. A decision the function does not return has no such answer: its
-- latest replay was written, or none has read this payload yet.
-- - A receipt speaks only for the payload it read, so one for an earlier
--   payload of the decision is not an answer.
-- - The newest parser version answers, and at one version the newest shared
--   text rule epoch. At one epoch the terminal receipt stands over a failed
--   attempt, also where the receipt says it was written.
-- - A batch that ends held writes no receipt; its outcome is the reason,
--   returned as a literal because the column itself is not constrained.
-- - A redacted or listing-only decision is not answered for, nor one retired
--   into a canonical copy: the copy answers.
-- Every named id is an index lookup in both tables, and their number is
-- capped.
-- stella-migration-safety: reviewed security-definer - fixed search path, at most 1000 named EU decisions, and only the decision id, parser version and enumerated reason exposed
CREATE FUNCTION public.case_law_eu_replay_reasons(decision_ids uuid[])
RETURNS TABLE (decision_id uuid, parser_version integer, reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF decision_ids IS NULL OR cardinality(decision_ids) > 1000 THEN
    RAISE EXCEPTION 'Replay reasons are read for at most 1000 decisions';
  END IF;
  RETURN QUERY
  SELECT decision.id, latest.version, latest.reason
  FROM public.case_law_decisions AS decision
  CROSS JOIN LATERAL (
    SELECT attempt.version, attempt.reason
    FROM (
      SELECT receipt.parser_version_to AS version,
        receipt.shared_text_rule_epoch AS epoch, receipt.reason,
        0 AS precedence, receipt.created_at
      FROM public.case_law_replay_blocked AS receipt
      WHERE receipt.decision_id = decision.id
        AND receipt.source_id = decision.source_id
        AND receipt.source_raw_s3_key = decision.source_raw_s3_key
      UNION ALL
      SELECT batch.parser_version_to, batch.shared_text_rule_epoch,
        CASE WHEN batch.status <> 'blocked' THEN batch.failure_code
          WHEN batch.outcome = 'held-until-complete' THEN 'held-until-complete'
        END,
        1, batch.created_at
      FROM public.case_law_replay_batches AS batch
      WHERE batch.source_id = decision.source_id
        AND batch.first_decision_id = decision.id
        AND batch.last_decision_id = decision.id
        AND batch.source_raw_s3_key = decision.source_raw_s3_key
        AND batch.superseded_at IS NULL
        AND right(batch.id, 8) <> ':dry-run'
        AND (
          (batch.status = 'blocked' AND batch.outcome = 'held-until-complete')
          OR (
            batch.status IN ('reserved', 'failed', 'retry-exhausted', 'retry-terminal')
            AND batch.failure_code IS NOT NULL
          )
        )
    ) AS attempt
    ORDER BY attempt.version DESC, attempt.epoch DESC, attempt.precedence,
      attempt.created_at DESC
    LIMIT 1
  ) AS latest
  WHERE decision.id = ANY (decision_ids)
    AND decision.country = 'EU'
    AND decision.redacted_at IS NULL
    AND decision.retired_at IS NULL
    AND jsonb_extract_path_text(decision.metadata, '_stellaPartialObservation', 'isListingOnly') IS DISTINCT FROM 'true'
    AND latest.reason IS NOT NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_eu_replay_reasons(uuid[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_eu_replay_reasons(uuid[]) TO stella_ingestion;
