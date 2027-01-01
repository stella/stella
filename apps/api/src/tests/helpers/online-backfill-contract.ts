import { expect } from "bun:test";

import type {
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
  OnlineMigrationParam,
  OnlineRepair,
} from "@/api/db/online-migration-connection";

type OnlineBackfillContractOptions = {
  backfill: Pick<OnlineRepair, "name" | "readCompletion">;
  repair: (
    connection: OnlineMigrationConnection,
  ) => Promise<OnlineMigrationOutcome>;
  maxBatches: number;
  /** Identifies the statement that starts each repair batch or completion page. */
  isBatchStatement: (statement: string) => boolean;
  runStatement: (
    statement: string,
    params: readonly OnlineMigrationParam[],
  ) => Promise<{ rows: readonly unknown[]; affectedRows?: number }>;
  readStoredState: () => Promise<unknown>;
  readPreservedState: () => Promise<unknown>;
  assertRepaired: () => Promise<void>;
};

export const assertOnlineBackfillContract = async ({
  backfill,
  repair,
  maxBatches,
  isBatchStatement,
  runStatement,
  readStoredState,
  readPreservedState,
  assertRepaired,
}: OnlineBackfillContractOptions) => {
  let batches = 0;
  let affectedRows = 0;
  const run = async (
    statement: string,
    params: readonly OnlineMigrationParam[],
  ) => {
    if (isBatchStatement(statement)) {
      batches += 1;
      expect(
        batches,
        `${backfill.name} exceeded its batch budget`,
      ).toBeLessThanOrEqual(maxBatches);
    }
    const result = await runStatement(statement, params);
    affectedRows += result.affectedRows ?? 0;
    return result.rows;
  };
  const connection = {
    execute: async (statement, params = []) => {
      await run(statement, params);
    },
    query: async (statement, params = []) => await run(statement, params),
    release: () => undefined,
  } satisfies OnlineMigrationConnection;

  const before = await readStoredState();
  const preserved = await readPreservedState();
  expect((await backfill.readCompletion(connection)).type).toBe("incomplete");
  expect(affectedRows).toBe(0);

  batches = 0;
  expect(await repair(connection)).toEqual({ type: "complete" });
  expect(batches).toBeGreaterThan(0);
  expect(affectedRows).toBeGreaterThan(0);

  const repaired = await readStoredState();
  expect(repaired).not.toEqual(before);
  expect(await readPreservedState()).toEqual(preserved);
  await assertRepaired();

  batches = 0;
  affectedRows = 0;
  expect(await backfill.readCompletion(connection)).toEqual({
    type: "complete",
  });
  expect(affectedRows).toBe(0);

  batches = 0;
  expect(await repair(connection)).toEqual({ type: "complete" });
  expect(affectedRows).toBe(0);
  expect(await readStoredState()).toEqual(repaired);
};
