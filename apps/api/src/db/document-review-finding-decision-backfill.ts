import { REVIEW_STATUS_DECISION } from "@stll/api-contract/review-decision";

import { SQL_NULL, sqlCaseExpression } from "@/api/lib/sql-case-expression";

import type { OnlineRepair } from "./online-migration-connection";

const BATCH_SIZE = 500;
const PENDING_DECISIONS = `
  FROM public.document_review_findings finding
  WHERE finding.decision <> 'open'
    AND NOT EXISTS (
      SELECT 1 FROM public.document_review_finding_decisions event
      WHERE event.finding_id = finding.id
    )`;

/** The shared decision for each stored word, from the one map that owns it. */
const DECISION_SQL = sqlCaseExpression({
  branches: Object.entries(REVIEW_STATUS_DECISION.finding).map(
    ([stored, decision]) =>
      `WHEN finding.decision = '${stored}' THEN ${decision === null ? SQL_NULL : `'${decision}'`}`,
  ),
  fallback: SQL_NULL,
});

/** Existing current-state decisions gain their original actor and timestamp.
 * The anti-join is its checkpoint: a committed row cannot be selected again.
 * The baseline event takes its finding's id, as the decide handler's does,
 * so a finding changed while this runs keeps exactly one baseline. */
export const DOCUMENT_REVIEW_FINDING_DECISION_BACKFILL = {
  introducedBy: "20261028130100_document_review_finding_decision_history",
  name: "document-review-finding-decisions",
  needsIndexes: [],
  readCompletion: async (connection) => {
    const pending = await connection.query(
      `SELECT finding.id ${PENDING_DECISIONS} LIMIT 1`,
      [],
    );
    // The anti-join is a durable checkpoint: every committed batch stays
    // done, and the decide handler writes a missing baseline itself when it
    // next changes the finding. So a missing baseline is resumable pending
    // work, never a reason to refuse boot: a live write that decides a
    // finding without its event must not stop every new API task.
    return pending.length === 0
      ? { type: "complete" }
      : {
          type: "pending",
          reason: "Finding decision history is pending",
          cursor: null,
          holdUntil: null,
          heldSince: null,
        };
  },
  repair: async (connection) => {
    for (;;) {
      const rows = await connection.query(
        `WITH batch AS (
            SELECT finding.id ${PENDING_DECISIONS}
            ORDER BY finding.id
            LIMIT $1
          )
          INSERT INTO public.document_review_finding_decisions
            (id, workspace_id, finding_id, decision, reason, actor_id, created_at)
          SELECT
            finding.id, finding.workspace_id, finding.id, ${DECISION_SQL},
            NULL, finding.decided_by, finding.decided_at
          FROM public.document_review_findings finding
          JOIN batch ON batch.id = finding.id
          ON CONFLICT (id) DO NOTHING
          RETURNING finding_id`,
        [BATCH_SIZE],
      );
      if (rows.length === 0) {
        return { type: "complete" } as const;
      }
    }
  },
} satisfies OnlineRepair;
