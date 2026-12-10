import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { timestamptz } from "@/api/db/columns";

import { caseLawIngestionOnlyPolicies, safeUuid } from "./common";

export const CASE_LAW_WITHDRAWAL_STATUSES = ["withdrawn"] as const;

/**
 * Each decision row the removal owner deleted, kept so every copy that names
 * the decision stays withdrawn once the row is gone. The id and the time
 * only: nothing the publisher supplied. Written by the removal, in the
 * transaction that deletes the row, and never deleted.
 */
export const caseLawRemovedDecisions = p.pgTable(
  "case_law_removed_decisions",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").primaryKey(),
    removedAt: timestamptz("removed_at").defaultNow().notNull(),
  },
  // Not forced: `case_law_withdrawal_status` reads it as the table's owner.
  () => [...caseLawIngestionOnlyPolicies()],
);

/**
 * Only the withdrawal state crosses the public reader boundary: a redacted
 * decision, or one whose document was taken back, from the moment the
 * withdrawal starts, and a removed decision, from its removal. A removed id
 * stays listed if a row with it is written again; a withdrawn row of its own
 * lists it instead, so each id appears once. An id no decision ever had is
 * not listed.
 */
export const caseLawWithdrawalStatus = p.pgView("case_law_withdrawal_status", {
  decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
  status: p.text("status", { enum: CASE_LAW_WITHDRAWAL_STATUSES }).notNull(),
  withdrawnAt: timestamptz("withdrawn_at").notNull(),
}).as(sql`SELECT id AS decision_id, 'withdrawn'::text AS status,
  coalesce(redacted_at, text_withdrawn_at) AS withdrawn_at
  FROM case_law_decisions
  WHERE redacted_at IS NOT NULL OR text_withdrawn_at IS NOT NULL
  UNION ALL
  SELECT removed.decision_id, 'withdrawn'::text AS status,
  removed.removed_at AS withdrawn_at
  FROM case_law_removed_decisions removed
  WHERE NOT EXISTS (
    SELECT 1 FROM case_law_decisions decision
    WHERE decision.id = removed.decision_id
      AND (decision.redacted_at IS NOT NULL OR decision.text_withdrawn_at IS NOT NULL)
  )`);
