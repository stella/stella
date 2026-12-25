import { describe, expect, test } from "bun:test";
import { TransactionRollbackError } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import { stella, WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import {
  createTenantlessDb,
  markRlsDatabase,
  setScopedTransactionSettings,
} from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  aggregateExecutionRows,
  aggregateFences,
} from "@/api/tests/fixtures/aggregate-lock-order";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { savepointDouble } from "@/api/tests/helpers/test-transaction";

import {
  AGGREGATE_LOCKS,
  withAggregateLock,
  withAggregateSavepoint,
} from "./aggregate-lock";

const REFUSAL = "Take a row only the owner can lock in an owner transaction";

const recorder = () => {
  const statements: string[] = [];
  const open = (): Transaction =>
    savepointDouble({
      rollback: () => {
        throw new TransactionRollbackError();
      },
      execute: async (statement: SQL) => {
        await Promise.resolve();
        statements.push(new PgDialect().sqlToQuery(statement).sql);
        return aggregateExecutionRows(statement);
      },
      transaction: async (run) => await run(open()),
    });
  return { open, statements };
};

const enterScope = async (tx: Transaction) => {
  await setScopedTransactionSettings({
    tx,
    organizationId: mintAuthProviderId<"organization">(),
    userId: mintAuthProviderId<"user">(),
    workspaceScope: { type: WORKSPACE_ACCESS_MODE.explicit, workspaceIds: [] },
    featureIds: [],
  });
};

const rowFences = Object.values(aggregateFences()).filter(
  ({ aggregate }) => AGGREGATE_LOCKS[aggregate].kind === "row",
);
const heldBy = (holder: "application" | "owner") =>
  rowFences.filter((fence) => {
    const definition = AGGREGATE_LOCKS[fence.aggregate];
    return definition.kind === "row" && definition.holder === holder;
  });

describe("row locks and the role of their transaction", () => {
  test.each(heldBy("owner"))(
    "$aggregate is refused on the application role before any statement",
    async (fence) => {
      const { open, statements } = recorder();
      const tx = open();
      await enterScope(tx);
      const before = statements.length;
      for (const wait of ["block", "nowait"] as const) {
        expect(
          await rejectionOf(withAggregateLock({ ...fence, wait, tx })),
        ).toMatchObject({ message: REFUSAL });
      }
      expect(statements).toHaveLength(before);
    },
  );

  test.each(heldBy("owner"))(
    "$aggregate is refused after a released savepoint entered a scope",
    async (fence) => {
      const tx = recorder().open();
      await withAggregateSavepoint(tx, enterScope);
      expect(
        await rejectionOf(withAggregateLock({ ...fence, tx })),
      ).toMatchObject({ message: REFUSAL });
    },
  );

  test.each(heldBy("owner"))(
    "$aggregate is taken after the savepoint that entered a scope rolled back",
    async (fence) => {
      const tx = recorder().open();
      const stopped = new TypeError("stop the savepoint");
      expect(
        await rejectionOf(
          withAggregateSavepoint(tx, async (nested: Transaction) => {
            await enterScope(nested);
            throw stopped;
          }),
        ),
      ).toBe(stopped);
      expect(await withAggregateLock({ ...fence, tx })).toMatchObject({
        status: "locked",
      });
    },
  );

  test("a savepoint keeps the role of its transaction", async () => {
    const [fence] = heldBy("owner");
    expect(fence).toBeDefined();
    if (fence === undefined) {
      return;
    }
    const tx = recorder().open();
    await enterScope(tx);
    expect(
      await rejectionOf(
        withAggregateSavepoint(
          tx,
          async (nested: Transaction) =>
            await withAggregateLock({ ...fence, tx: nested }),
        ),
      ),
    ).toMatchObject({ message: REFUSAL });
  });

  test("a transaction without a tenant is on the application role", async () => {
    const [fence] = heldBy("owner");
    expect(fence).toBeDefined();
    if (fence === undefined) {
      return;
    }
    const { open, statements } = recorder();
    const database = markRlsDatabase({
      transaction: async <T>(run: (tx: Transaction) => Promise<T>) =>
        await run(open()),
    });
    expect(
      await rejectionOf(
        createTenantlessDb(database)(
          async (tx) => await withAggregateLock({ ...fence, tx }),
        ),
      ),
    ).toMatchObject({ message: REFUSAL });
    expect(statements.join("\n")).toContain(`'role', '${stella.name}'`);
  });

  test("the owner takes the rows of the application too", async () => {
    for (const fence of heldBy("application")) {
      expect(
        await withAggregateLock({ ...fence, tx: recorder().open() }),
      ).toMatchObject({ status: "locked" });
    }
  });
});
