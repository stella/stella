import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { stella, WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import {
  runScopedWorkInTransaction,
  setScopedTransactionSettings,
} from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { aggregateFences } from "@/api/tests/fixtures/aggregate-lock-order";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  AGGREGATE_LOCKS,
  withAggregateLock,
  withAggregateSavepoint,
  withExecutorSavepoint,
} from "./aggregate-lock";

// timeout: PGlite database bootstrap and fixture seeding
setDefaultTimeout(30_000);

const REFUSAL = "Take a row only the owner can lock in an owner transaction";

const ownerFences = Object.values(aggregateFences()).filter(({ aggregate }) => {
  const definition = AGGREGATE_LOCKS[aggregate];
  return definition.kind === "row" && definition.holder === "owner";
});

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

const currentRole = async (tx: Transaction) => {
  const [row] = await tx
    .select({ role: sql<string>`current_user` })
    .from(sql`(SELECT 1) AS current_role_source`);
  return row?.role;
};

/** Enters a scope and says which role PostgreSQL reports in it. */
const enterScope = async (tx: Transaction) => {
  await setScopedTransactionSettings({
    tx,
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    workspaceScope: { type: WORKSPACE_ACCESS_MODE.explicit, workspaceIds: [] },
    featureIds: [],
  });
  return await currentRole(tx);
};

// Each case answers the role inside its scope and leaves the transaction on
// the role PostgreSQL reports; the lock owner has to agree with it.
const nestedScopes = [
  {
    name: "a released savepoint that entered a scope",
    role: "application",
    run: async (tx: Transaction) =>
      await withAggregateSavepoint(tx, enterScope),
  },
  {
    name: "two released savepoints, the inner one in a scope",
    role: "application",
    run: async (tx: Transaction) =>
      await withAggregateSavepoint(
        tx,
        async (outer: Transaction) =>
          await withAggregateSavepoint(outer, enterScope),
      ),
  },
  {
    name: "a savepoint rolled back after it entered a scope",
    role: "owner",
    run: async (tx: Transaction) => {
      const inside: { role: string | undefined } = { role: undefined };
      await rejectionOf(
        withAggregateSavepoint(tx, async (nested: Transaction) => {
          inside.role = await enterScope(nested);
          throw new TypeError("stop the savepoint");
        }),
      );
      return inside.role;
    },
  },
  {
    name: "an execute-only scope that committed",
    role: "application",
    run: async (tx: Transaction) => {
      const scope = await withExecutorSavepoint(tx, async () => ({
        type: "commit",
        value: await enterScope(tx),
      }));
      return scope.unwrap();
    },
  },
  {
    name: "an execute-only scope that rolled back",
    role: "owner",
    run: async (tx: Transaction) => {
      const scope = await withExecutorSavepoint(tx, async () => ({
        type: "rollback",
        value: await enterScope(tx),
      }));
      return scope.unwrap();
    },
  },
  {
    name: "an execute-only scope that failed",
    role: "owner",
    run: async (tx: Transaction) => {
      const inside: { role: string | undefined } = { role: undefined };
      await withExecutorSavepoint(tx, async () => {
        inside.role = await enterScope(tx);
        throw new TypeError("stop the scope");
      });
      return inside.role;
    },
  },
  {
    name: "scoped work that ended",
    role: "owner",
    run: async (tx: Transaction) =>
      await runScopedWorkInTransaction({
        tx,
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        workspaceScope: {
          type: WORKSPACE_ACCESS_MODE.explicit,
          workspaceIds: [],
        },
        fn: currentRole,
      }),
  },
] as const;

describe("the role a nested scope leaves behind", () => {
  test.each(nestedScopes)("$name: $role", async ({ role, run }) => {
    expect(ownerFences.length).toBeGreaterThan(0);
    for (const fence of ownerFences) {
      await testDb.transaction(async (driverTx) => {
        const tx = testTransaction(driverTx);
        const owner = await currentRole(tx);
        expect(owner).not.toBe(stella.name);
        expect(await run(tx)).toBe(stella.name);
        expect(await currentRole(tx)).toBe(
          role === "application" ? stella.name : owner,
        );
        const taken = withAggregateLock({ ...fence, tx });
        if (role === "application") {
          expect(await rejectionOf(taken)).toMatchObject({ message: REFUSAL });
        } else {
          expect((await taken).status).toBeOneOf(["locked", "missing"]);
        }
      });
    }
  });
});
