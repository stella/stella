import { Result, TaggedError } from "better-result";
import { expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import { fenceTransactions } from "@/api/lib/db/fenced-transaction";
import type { TransactionRunner } from "@/api/lib/db/fenced-transaction";
import {
  afterCommit,
  openTransactionCommitEffects,
} from "@/api/lib/idempotency/commit-effects";

import {
  queueCitationGraphTransaction,
  runCitationGraphResultTransaction,
  runCitationGraphTransaction,
  runExclusiveCitationGraphResultTransaction,
  runExclusiveCitationGraphTransaction,
  setCitationGraphGateModeForTesting,
  tryCitationGraphTransaction,
} from "./citation-graph-transaction";

const GATE_LOCK =
  "SELECT pg_advisory_xact_lock(hashtext('case_law'), hashtext('citation_resolution_walk'))";
const TRY_LOCK =
  "SELECT pg_try_advisory_xact_lock(hashtext('case_law'), hashtext('citation_resolution_walk')) AS locked";
const READ_TIMEOUTS = `SELECT
      current_setting('statement_timeout') AS statement_timeout,
      current_setting('lock_timeout') AS lock_timeout`;
const SET_WAIT = "SELECT set_config('lock_timeout', $1, true)";
const RESTORE_TIMEOUTS = `SELECT
    set_config('statement_timeout', $1, true),
    set_config('lock_timeout', $2, true)`;

const harness = ({
  locked = true,
  failure,
}: { locked?: boolean; failure?: Error } = {}) => {
  const statements: string[] = [];
  let committed = false;
  let rolledBack = false;
  let aborted = false;
  const dialect = new PgDialect();
  const tx = {
    execute: async (query: SQL) => {
      const statement = dialect
        .sqlToQuery(query)
        .sql.replace(/"stella_scope_[0-9a-f]+"/u, '"savepoint"');
      statements.push(statement);
      if (failure) {
        throw failure;
      }
      if (statement === 'ROLLBACK TO SAVEPOINT "savepoint"') {
        aborted = false;
        return [];
      }
      if (aborted) {
        throw new Error("current transaction is aborted");
      }
      if (statement === READ_TIMEOUTS) {
        return [{ statement_timeout: "0", lock_timeout: "0" }];
      }
      if (statement === TRY_LOCK) {
        return [{ locked }];
      }
      if (statement === GATE_LOCK && !locked) {
        aborted = true;
        throw Object.assign(new Error("lock timeout"), { code: "55P03" });
      }
      return [];
    },
    domainWrite: async () => {
      statements.push("domain-write");
    },
  };
  const transact = async <T>(run: (transaction: typeof tx) => Promise<T>) => {
    try {
      const result = await run(tx);
      committed = true;
      return result;
    } catch (error) {
      rolledBack = true;
      throw error;
    }
  };
  return {
    tx,
    transact,
    statements,
    outcome: () => ({ committed, rolledBack }),
  };
};

test("graph admission precedes domain writes and retains transaction operations", async () => {
  const db = harness();
  const value = await runCitationGraphTransaction(db.transact, async (tx) => {
    await tx.domainWrite();
    return "written";
  });
  expect(value).toBe("written");
  expect(db.statements).toEqual([
    "SELECT pg_advisory_xact_lock(hashtext('case_law'), hashtext('citation_resolution_walk'))",
    "domain-write",
  ]);
  expect(db.outcome()).toEqual({ committed: true, rolledBack: false });
});

test.each([true, false])(
  "an immediate admission runs writes only when the graph is free: %s",
  async (locked) => {
    const db = harness({ locked });
    const value = await tryCitationGraphTransaction(db.transact, async (tx) => {
      await tx.domainWrite();
      return "written";
    });
    expect(value).toBe(locked ? "written" : null);
    expect(db.statements).toEqual([
      TRY_LOCK,
      ...(locked ? ["domain-write"] : []),
    ]);
  },
);

test("a walk waits in the lock queue and restores its lock timeout once admitted", async () => {
  const db = harness();
  const value = await queueCitationGraphTransaction(db.transact, async (tx) => {
    await tx.domainWrite();
    return "written";
  });
  expect(value).toBe("written");
  expect(db.statements).toEqual([
    READ_TIMEOUTS,
    'SAVEPOINT "savepoint"',
    SET_WAIT,
    GATE_LOCK,
    'RELEASE SAVEPOINT "savepoint"',
    RESTORE_TIMEOUTS,
    "domain-write",
  ]);
  expect(db.outcome()).toEqual({ committed: true, rolledBack: false });
});

test("a walk whose wait runs out declines and leaves its transaction usable", async () => {
  const db = harness({ locked: false });
  const value = await queueCitationGraphTransaction(db.transact, async (tx) => {
    await tx.domainWrite();
    return "written";
  });
  expect(value).toBeNull();
  expect(db.statements).toEqual([
    READ_TIMEOUTS,
    'SAVEPOINT "savepoint"',
    SET_WAIT,
    GATE_LOCK,
    'ROLLBACK TO SAVEPOINT "savepoint"',
    'RELEASE SAVEPOINT "savepoint"',
    RESTORE_TIMEOUTS,
  ]);
  expect(db.outcome()).toEqual({ committed: true, rolledBack: false });
});

test.each([true, false])(
  "a walk on a fenced runner enters the fence only once admitted: %s",
  async (locked) => {
    const db = harness({ locked });
    const fenced: TransactionRunner<typeof db.tx> = fenceTransactions({
      open: db.transact,
      enter: async () => {
        db.statements.push("fence");
        await Promise.resolve();
      },
    });
    const value = await queueCitationGraphTransaction(fenced, async (tx) => {
      await tx.domainWrite();
      return "written";
    });
    expect(value).toBe(locked ? "written" : null);
    expect(db.statements).toEqual([
      READ_TIMEOUTS,
      'SAVEPOINT "savepoint"',
      SET_WAIT,
      GATE_LOCK,
      ...(locked ? [] : ['ROLLBACK TO SAVEPOINT "savepoint"']),
      'RELEASE SAVEPOINT "savepoint"',
      RESTORE_TIMEOUTS,
      ...(locked ? ["fence", "domain-write"] : []),
    ]);
    expect(db.outcome()).toEqual({ committed: true, rolledBack: false });
  },
);

test("a transaction admitted shared is never admitted exclusive", async () => {
  const restore = setCitationGraphGateModeForTesting("shared");
  try {
    for (const admit of [
      runExclusiveCitationGraphTransaction,
      queueCitationGraphTransaction,
      tryCitationGraphTransaction,
    ]) {
      const db = harness();
      const inTransaction = async <T>(run: (tx: typeof db.tx) => Promise<T>) =>
        await run(db.tx);
      const upgrade = runCitationGraphTransaction(db.transact, async () => {
        await admit(inTransaction, async (tx) => {
          await tx.domainWrite();
        });
      });
      expect(await rejectionOf(upgrade)).toMatchObject({
        message: expect.stringContaining("asked for exclusive admission"),
      });
      expect(db.statements).not.toContain("domain-write");
      expect(db.outcome()).toEqual({ committed: false, rolledBack: true });
    }
  } finally {
    restore();
  }
});

test("an exclusive transaction admitted again keeps its exclusive hold", async () => {
  const restore = setCitationGraphGateModeForTesting("shared");
  try {
    const db = harness();
    const inTransaction = async <T>(run: (tx: typeof db.tx) => Promise<T>) =>
      await run(db.tx);
    await runExclusiveCitationGraphTransaction(db.transact, async () => {
      await runCitationGraphTransaction(inTransaction, async () => {
        await runExclusiveCitationGraphTransaction(
          inTransaction,
          async (tx) => {
            await tx.domainWrite();
          },
        );
      });
    });
    expect(db.statements).toEqual([GATE_LOCK, GATE_LOCK, "domain-write"]);
  } finally {
    restore();
  }
});

test("a failed graph acquisition never admits domain writes", async () => {
  const failure = new Error("graph acquisition failed");
  for (const admit of [
    runCitationGraphTransaction,
    queueCitationGraphTransaction,
    tryCitationGraphTransaction,
  ]) {
    const db = harness({ failure });
    expect(
      await rejectionOf(
        admit(db.transact, async (tx) => {
          await tx.domainWrite();
        }),
      ),
    ).toBe(failure);
    expect(db.statements).toHaveLength(1);
    expect(db.outcome()).toEqual({ committed: false, rolledBack: true });
  }
});

test("ordinary admission follows the test gate mode; exclusive admission never does", async () => {
  const restore = setCitationGraphGateModeForTesting("shared");
  try {
    const ordinary = harness();
    await runCitationGraphTransaction(ordinary.transact, async (tx) => {
      await tx.domainWrite();
    });
    const exclusive = harness();
    await runExclusiveCitationGraphTransaction(
      exclusive.transact,
      async (tx) => {
        await tx.domainWrite();
      },
    );
    expect([ordinary.statements, exclusive.statements]).toEqual([
      [
        "SELECT pg_advisory_xact_lock_shared(hashtext('case_law'), hashtext('citation_resolution_walk'))",
        "domain-write",
      ],
      [
        "SELECT pg_advisory_xact_lock(hashtext('case_law'), hashtext('citation_resolution_walk'))",
        "domain-write",
      ],
    ]);
  } finally {
    restore();
  }
  const restored = harness();
  await runCitationGraphTransaction(restored.transact, async () => {});
  expect(restored.statements).toEqual([
    "SELECT pg_advisory_xact_lock(hashtext('case_law'), hashtext('citation_resolution_walk'))",
  ]);
});

class GraphWriteRefused extends TaggedError("GraphWriteRefused")<{
  message: string;
}> {}

/**
 * The harness's runner with the commit-effect scope every production
 * transaction opens (`scopeTransactions`): effects wait for its commit and
 * drop with its rollback.
 */
const withCommitEffects =
  (db: ReturnType<typeof harness>): TransactionRunner<typeof db.tx> =>
  async (run) => {
    const effects = openTransactionCommitEffects({ independent: true });
    let durable = false;
    try {
      const value = await effects.run(async () => await db.transact(run));
      durable = true;
      return value;
    } finally {
      effects.settle(durable);
    }
  };

test.each([
  ["ordinary", runCitationGraphResultTransaction],
  ["exclusive", runExclusiveCitationGraphResultTransaction],
] as const)(
  "a typed refusal after writes rolls the %s admission back and keeps the refusal",
  async (_admission, admit) => {
    const db = harness();
    const ran: string[] = [];
    const refusal = new GraphWriteRefused({ message: "No slug left" });
    const outcome = await admit(withCommitEffects(db), async (tx) => {
      await tx.domainWrite();
      afterCommit(() => {
        ran.push("refused effect");
      });
      return Result.err(refusal);
    });
    expect(outcome.isErr() && outcome.error).toBe(refusal);
    expect(db.statements).toEqual([GATE_LOCK, "domain-write"]);
    expect(db.outcome()).toEqual({ committed: false, rolledBack: true });
    expect(ran).toEqual([]);

    const committed = harness();
    const value = await admit(withCommitEffects(committed), async (tx) => {
      await tx.domainWrite();
      afterCommit(() => {
        ran.push("committed effect");
      });
      return Result.ok("written");
    });
    expect(value).toEqual(Result.ok("written"));
    expect(committed.outcome()).toEqual({ committed: true, rolledBack: false });
    expect(ran).toEqual(["committed effect"]);
  },
);

test("a typed admission still rejects with what its transaction failed on", async () => {
  const failure = new Error("graph acquisition failed");
  for (const admit of [
    runCitationGraphResultTransaction,
    runExclusiveCitationGraphResultTransaction,
  ]) {
    const db = harness({ failure });
    expect(
      await rejectionOf(
        admit(db.transact, async (tx) => {
          await tx.domainWrite();
          return Result.ok("written");
        }),
      ),
    ).toBe(failure);
    expect(db.outcome()).toEqual({ committed: false, rolledBack: true });
  }
});

test("a callback failure rolls its admitted transaction back", async () => {
  const db = harness();
  expect(
    await rejectionOf(
      runCitationGraphTransaction(db.transact, async (tx) => {
        await tx.domainWrite();
        throw new Error("domain write failed");
      }),
    ),
  ).toMatchObject({ message: "domain write failed" });
  expect(db.outcome()).toEqual({ committed: false, rolledBack: true });
});
