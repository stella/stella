import { expect } from "bun:test";
import { type SQL, sql } from "drizzle-orm";

import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

type PlanTransaction = {
  execute: (query: SQL) => Promise<unknown>;
};

/**
 * Turns off every way the planner can order rows other than reading an
 * index, for the rest of the transaction. Incremental Sort has its own
 * switch: with it on, an index that orders by a prefix of the key qualifies
 * too, and which index the planner then picks depends on costs.
 */
export const disableSortedPlansOtherThanIndexes = async (
  tx: PlanTransaction,
): Promise<void> => {
  await tx.execute(sql`SET LOCAL enable_seqscan = off`);
  await tx.execute(sql`SET LOCAL enable_sort = off`);
  await tx.execute(sql`SET LOCAL enable_incremental_sort = off`);
};

/**
 * Asserts the plan of the document canary query reads one source's decisions
 * from an index, newest first, so its order needs no sort of any kind. The
 * index scan alone does not prove it: an index ordered by a prefix of the key
 * also scans by source, so the absence of every Sort node is the check that
 * rejects it.
 */
export const expectSourceLedCanaryPlan = (explained: unknown): void => {
  const lines = executedRows(explained).map((row) =>
    isRecord(row) ? String(row["QUERY PLAN"]) : String(row),
  );
  const decisionsScan = lines.findIndex((line) =>
    /Index (?:Only )?Scan Backward using \w+ on case_law_decisions\b/u.test(
      line,
    ),
  );
  expect(decisionsScan).toBeGreaterThanOrEqual(0);
  expect(lines[decisionsScan + 1]).toMatch(/^\s*Index Cond: \(+source_id = /u);
  const plan = lines.join("\n");
  expect(plan).not.toContain("Seq Scan");
  expect(plan).not.toContain("Sort");
};
