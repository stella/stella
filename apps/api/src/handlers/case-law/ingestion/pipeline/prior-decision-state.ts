import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  REPLACED_PROOF_COLUMNS,
  REPLACED_ROW_COLUMNS,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-replacer";
import type { SafeId } from "@/api/lib/branded-types";
import {
  currentRowSql,
  decisionStateSql,
  savedDecisionId,
  type SavedDecisionState,
  savedRows,
} from "@/api/lib/case-law/saved-decision-state";
import { executedRows } from "@/api/lib/db/executed-rows";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

/**
 * Every column of a decision's row a replacement writes, which is what a
 * save keeps and a restore writes back. `updated_at` is not among them: a
 * restore modifies the row, so it moves.
 */
export const PRIOR_ROW_COLUMNS = {
  ...REPLACED_ROW_COLUMNS,
  sourceRaw: caseLawDecisions.sourceRaw,
  ...REPLACED_PROOF_COLUMNS,
} as const;

const idsSql = (decisionIds: readonly SafeId<"caseLawDecision">[]): SQL =>
  sql`(SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(decisionIds)}::text::jsonb))`;

const STATE_ROWS = v.array(v.object({ id: v.string(), state: v.string() }));

/** What each of these decisions stores now, as a save keeps it. */
export const readDecisionStatesTx = async (
  tx: Pick<Transaction, "execute">,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, string>> => {
  if (decisionIds.length === 0) {
    return new Map();
  }
  const rows = v.parse(
    STATE_ROWS,
    executedRows(
      await tx.execute(sql`
        SELECT ${caseLawDecisions.id}::text AS id,
               ${decisionStateSql(PRIOR_ROW_COLUMNS)} AS state
        FROM ${caseLawDecisions}
        WHERE ${caseLawDecisions.id} IN ${idsSql(decisionIds)}
      `),
    ),
  );
  return new Map(
    rows.map(({ id, state }) => [brandPersistedCaseLawDecisionId(id), state]),
  );
};

/** A restore is an observation of its own: its order is always a new one. */
const ORDER_KEY =
  "sourceObservationOrder" satisfies keyof typeof PRIOR_ROW_COLUMNS;

/**
 * The database fills this size on every write, so a row last written before
 * the column existed returns with one it did not have.
 */
const DERIVED_SIZE_KEY =
  "fulltextBytes" satisfies keyof typeof PRIOR_ROW_COLUMNS;

const ID_ROWS = v.array(v.object({ id: v.string() }));

/**
 * The decisions whose row holds its saved state, every column of it but the
 * observation order and a text size the save did not know. Both sides are
 * printed by this statement, so neither a session's time zone nor the
 * spelling of a saved value tells them apart.
 */
export const readDecisionsHoldingStateTx = async (
  tx: Pick<Transaction, "execute">,
  states: readonly SavedDecisionState[],
): Promise<ReadonlySet<SafeId<"caseLawDecision">>> => {
  if (states.length === 0) {
    return new Set();
  }
  const { relation, column } = savedRows(states, PRIOR_ROW_COLUMNS);
  const uncompared = sql`CASE
    WHEN ${column(DERIVED_SIZE_KEY)} IS NULL
      THEN ARRAY[${ORDER_KEY}::text, ${DERIVED_SIZE_KEY}::text]
    ELSE ARRAY[${ORDER_KEY}::text]
  END`;
  const rows = v.parse(
    ID_ROWS,
    executedRows(
      await tx.execute(sql`
        SELECT ${caseLawDecisions.id}::text AS id
        FROM ${relation}
        JOIN ${caseLawDecisions} ON ${caseLawDecisions.id} = ${savedDecisionId}
        WHERE to_jsonb(prior) - ${uncompared}
            = ${currentRowSql(PRIOR_ROW_COLUMNS)} - ${uncompared}
      `),
    ),
  );
  return new Set(rows.map(({ id }) => brandPersistedCaseLawDecisionId(id)));
};
