/**
 * A citation's resolution lifecycle, owned by the transitions owner: the
 * resolver answers a pending row, and a change to what a decision is puts
 * the citations resolved to it back in the queue.
 */
import { sql } from "drizzle-orm";

import { caseLawCitations } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  defineScopedTransitions,
  transitionScopedSample,
} from "@/api/lib/db/transitions";
import { brandPersistedCaseLawCitationId } from "@/api/lib/safe-id-boundaries";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export const CASE_LAW_CITATION_RESOLUTION_TRANSITIONS = defineScopedTransitions(
  {
    table: caseLawCitations,
    key: "id",
    scope: [],
    stateColumn: "resolutionStatus",
    edges: {
      pending: ["resolved", "unmatched", "ambiguous"],
      // The resolver also re-answers a resolved row whose target was deleted.
      resolved: ["pending", "unmatched", "ambiguous"],
      unmatched: ["pending"],
      ambiguous: ["pending"],
    },
    // Ingestion classifies a citation before it is written.
    initial: ["pending", "resolved", "unmatched", "ambiguous"],
  },
);

/**
 * How many reopened citations a write answers itself.
 *
 * A reopened citation is one indexed candidate lookup to answer, and the write
 * that reopened it already holds the graph. So the write answers them, and a
 * citation is linked when the decision it names is stored rather than when the
 * standing walk next comes round. The bound keeps one write's cost independent
 * of how often its decision is cited: the rows past it stay pending, which is
 * what the walk is for.
 */
export const CITATION_ARRIVAL_SETTLE_CAP = 200;

/** What a reopen put back in the queue. */
export type ReopenedCitations = {
  /** Every row reopened. */
  reopened: number;
  /** At most the arrival cap of them, for the write to settle itself. */
  citationIds: readonly SafeId<"caseLawCitation">[];
};

/**
 * Re-queue every edge drawn to decisions whose identity just changed.
 *
 * A refresh rewriting the case number, the jurisdiction or the date changes
 * what a decision is, and each is a filter in the candidate join; an
 * identifier withdrawn from a decision removes a key a citation may have
 * matched it by. These edges must be re-decided. The link stays until the
 * resolver answers: clearing it empties the decision's incoming citations for
 * as long as the queue takes, and most rows resolve to the same decision.
 *
 * One statement through the cited-decision index, so the cost is these
 * decisions' incoming citations rather than the table. `recordReopened`
 * receives the count in the same transaction.
 */
export const reopenCitationsResolvedTo = async <
  TTx extends CitationGraphTransaction,
>(
  tx: TTx,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  recordReopened: (tx: TTx, count: number) => void | Promise<void>,
): Promise<ReopenedCitations> => {
  if (decisionIds.length === 0) {
    return { reopened: 0, citationIds: [] };
  }
  const { count, sampled } = await transitionScopedSample({
    tx,
    spec: CASE_LAW_CITATION_RESOLUTION_TRANSITIONS,
    // One scalar parameter, so the statement text does not vary with the
    // number of decisions and binds on the migrate connection too. The
    // explicit IS NOT NULL lets the planner use the partial cited-decision
    // index, which it cannot infer from an array it does not know is
    // non-empty.
    where: sql`${caseLawCitations.citedDecisionId} IS NOT NULL
      AND ${caseLawCitations.citedDecisionId} = ANY(string_to_array(${[
        ...new Set(decisionIds),
      ].join(",")}, ',')::uuid[])`,
    sample: CITATION_ARRIVAL_SETTLE_CAP,
    options: {
      from: ["resolved"],
      to: "pending",
      set: { resolutionRuleId: null },
    },
    recordTransitionAuditEvent: recordReopened,
  });
  return {
    reopened: count,
    citationIds: sampled.map((id) => brandPersistedCaseLawCitationId(id)),
  };
};

/**
 * Record one reopen as its own run, for a write that has no run record to
 * carry the count.
 */
export const recordCitationReopenRun = async (
  tx: CitationGraphTransaction,
  count: number,
): Promise<void> => {
  await recordSystemAudit(tx, "system:case-law-citation-reopen", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { reopenedCitations: count },
  });
};
