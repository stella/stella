import { panic, Result } from "better-result";
import { SQL } from "bun";
import { expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  BackfillFailedError,
  BackfillHeldError,
  BackfillStoppedError,
} from "@stll/db-load-gate/backfill-pass";
import type { Signal, Verdict } from "@stll/db-load-gate/health";
import {
  defaultConfig,
  initialBatchState,
  STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP,
} from "@stll/db-load-gate/health";
import {
  AUTOVACUUM_SQL,
  LONG_TRANSACTION_SQL,
} from "@stll/db-load-gate/indicators";
import { rejectionOf } from "@stll/property-testing/rejection";

import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import {
  admitScriptPage,
  BACKFILL_TABLE_CONTENTION,
  type BackfillTableContention,
  createBackfillRuntime,
  createDatabaseLoadVerdictReader,
  createScriptBackfillRuntime,
  decodeCheckpoint,
  onSuppliedSlot,
} from "./backfill-runtime";
import type { OnlineMigrationConnection } from "./online-migration-connection";

test.each([
  BACKFILL_TABLE_CONTENTION.WRITE,
  BACKFILL_TABLE_CONTENTION.SHARED_READ,
])(
  "population pressure gates %s work and releases after folding",
  async (tableContention) => {
    const config = {
      ...defaultConfig,
      minSize: 1,
      maxSize: 1,
      busyWindows: [],
    };
    let pending = 8193;
    let checkpoint: {
      cursor: string | null;
      batch: ReturnType<typeof initialBatchState>;
    } = {
      cursor: null,
      batch: initialBatchState(config),
    };
    let now = 0;
    let workCalls = 0;
    const runtime = createBackfillRuntime({
      slotPriority: { kind: "backfill" },
      name: "decision-reparse",
      tableName: "case_law_decisions",
      tableContention,
      initialSize: 1,
      config,
      clock: () => now,
      readVerdict: async () => ({ kind: "normal", signals: [] }),
      log: () => {},
      connection: {
        execute: async () => {},
        query: async (statement, parameters = []) => {
          if (statement.includes("transaction_isolation")) {
            return [{ isolation: "read committed" }];
          }
          if (
            statement.includes(
              "public.case_law_population_maintenance_backlog(",
            )
          ) {
            return [{ pending }];
          }
          if (statement.startsWith("SELECT cursor, batch")) {
            return [checkpoint];
          }
          if (statement.startsWith("UPDATE database_backfill_states")) {
            checkpoint = {
              cursor: parameters.at(1)?.toString() ?? null,
              batch: JSON.parse(String(parameters.at(2))),
            };
          }
          return [{ acquired: true }];
        },
      },
    });
    const work = async () => {
      workCalls += 1;
      return { cursor: "next", done: false, value: 1 };
    };
    try {
      if (tableContention === BACKFILL_TABLE_CONTENTION.WRITE) {
        expect(await rejectionOf(runtime.step(work))).toBeInstanceOf(
          BackfillHeldError,
        );
        expect(workCalls).toBe(0);
      } else {
        await runtime.step(work);
        expect(workCalls).toBe(1);
      }
      pending = 0;
      now = 60_000;
      await runtime.step(work);
      expect(workCalls).toBe(
        tableContention === BACKFILL_TABLE_CONTENTION.WRITE ? 1 : 2,
      );
    } finally {
      await runtime.close();
    }
  },
);

test.each([undefined, null, "unknown", {}, 4])(
  "an unrecognized checkpoint cause %p uses the legacy hold policy",
  (holdCause) => {
    const batch = { ...initialBatchState(defaultConfig), holdCause };
    expect(
      decodeCheckpoint({ cursor: "cursor", batch }).batch.holdCause,
    ).toBeNull();
    expect(
      decodeCheckpoint({ cursor: null, batch: { ...batch, heldSince: 10 } })
        .batch.holdCause,
    ).toBe("other");
  },
);

test.each([undefined, {}, 4, false])(
  "an invalid checkpoint cursor %p is rejected at the boundary",
  (cursor) => {
    expect(() =>
      decodeCheckpoint({ cursor, batch: initialBatchState(defaultConfig) }),
    ).toThrow("Invalid backfill checkpoint cursor");
  },
);

test.each(["load", "other", "statement_timeout"] as const)(
  "a recognized checkpoint cause %s is preserved",
  (holdCause) => {
    expect(
      decodeCheckpoint({
        cursor: "cursor",
        batch: {
          ...initialBatchState(defaultConfig),
          heldSince: 10,
          holdCause,
          minSizeTimeouts: 3,
        },
      }),
    ).toMatchObject({
      cursor: "cursor",
      batch: { holdCause, minSizeTimeouts: 3 },
    });
  },
);

test.each([-1, 1.5, "2", null, Number.NaN])(
  "an invalid minimum-size timeout count %p is rejected at the boundary",
  (minSizeTimeouts) => {
    expect(() =>
      decodeCheckpoint({
        cursor: "cursor",
        batch: { ...initialBatchState(defaultConfig), minSizeTimeouts },
      }),
    ).toThrow("Invalid backfill batch state");
  },
);

test.each([
  { size: 1, sleepMs: 1, expectedSize: 2, expectedSleepMs: 10 },
  { size: 20, sleepMs: 100, expectedSize: 10, expectedSleepMs: 20 },
])(
  "resuming size $size and sleep $sleepMs clamps the checkpoint before work",
  async ({ size, sleepMs, expectedSize, expectedSleepMs }) => {
    const config = {
      ...defaultConfig,
      minSize: 2,
      maxSize: 10,
      minSleepMs: 10,
      maxSleepMs: 20,
      busyWindows: [],
    };
    const records: unknown[] = [];
    let persisted: unknown;
    const checkpoint = {
      cursor: "resumed-cursor",
      batch: { ...initialBatchState(config), size, sleepMs },
    };
    const connection: OnlineMigrationConnection = {
      execute: async () => {},
      release: () => {},
      query: async (statement, parameters = []) => {
        if (statement.includes("transaction_isolation")) {
          return [{ isolation: "read committed" }];
        }
        if (statement.startsWith("SELECT cursor, batch")) {
          return [checkpoint];
        }
        if (statement.startsWith("UPDATE database_backfill_states")) {
          persisted = parameters.at(2);
        }
        return [{ acquired: true }];
      },
    };
    const runtime = createBackfillRuntime({
      slotPriority: { kind: "backfill" },
      connection,
      name: "resume-bounds",
      tableName: "rows",
      initialSize: 5,
      config,
      clock: () => 0,
      readVerdict: async () => ({ kind: "normal", signals: [] }),
      log: (record) => {
        records.push(record);
      },
    });
    try {
      const result = await runtime.step(async (batch) => {
        expect(batch.size).toBe(expectedSize);
        expect(batch.cursor).toBe("resumed-cursor");
        return { cursor: "next-cursor", done: false, value: batch.size };
      });
      expect(result.value).toBe(expectedSize);
      expect(result.cursor).toBe("next-cursor");
      expect(records).toContainEqual({
        action: "checkpoint_clamped",
        previous: { size, sleepMs },
        size: expectedSize,
        sleepMs: expectedSleepMs,
        config,
      });
      expect(typeof persisted).toBe("string");
      if (typeof persisted !== "string") {
        throw new TypeError("Expected a serialized persisted checkpoint");
      }
      expect(JSON.parse(persisted)).toMatchObject({
        size: expectedSize,
        sleepMs: config.minSleepMs,
      });
    } finally {
      await runtime.close();
    }
  },
);

test("observed completion clears a durable hold without reading load or running another batch", async () => {
  const config = { ...defaultConfig, minSize: 1, maxSize: 1, busyWindows: [] };
  const checkpoint = {
    cursor: "finished",
    batch: {
      ...initialBatchState(config),
      heldSince: 0,
      holdUntil: 30_000,
      holdCount: 1,
      holdCause: "load" as const,
    },
  };
  let persisted: unknown;
  const records: unknown[] = [];
  const runtime = createBackfillRuntime({
    slotPriority: { kind: "backfill" },
    name: "completed",
    reporting: "changes",
    tableName: "rows",
    initialSize: 1,
    config,
    clock: () => 60_000,
    readVerdict: async () => {
      throw new TypeError("completed work must not read load");
    },
    log: () => {},
    observeStatus: (record) => {
      records.push(record);
    },
    connection: {
      execute: async () => {},
      query: async (statement, parameters = []) => {
        if (statement.includes("transaction_isolation")) {
          return [{ isolation: "read committed" }];
        }
        if (statement.startsWith("SELECT cursor, batch")) {
          return [checkpoint];
        }
        if (statement.startsWith("UPDATE database_backfill_states")) {
          persisted = {
            cursor: parameters.at(1),
            batch: JSON.parse(String(parameters.at(2))),
          };
        }
        if (statement.includes("pg_try_advisory")) {
          throw new TypeError("completed work must not acquire a heavy slot");
        }
        return [];
      },
    },
  });
  try {
    await runtime.recordCompletion(async () => false);
    expect(persisted).toBeUndefined();
    expect(records).toEqual([]);
    await runtime.recordCompletion(async () => true);
    expect(persisted).toEqual({
      cursor: null,
      batch: initialBatchState(config),
    });
    expect(records).toEqual([]);
    await runtime.close();
    expect(records).toContainEqual(
      expect.objectContaining({
        event: "backfill.resumed",
        BackfillYielded: 0,
        heldSince: null,
      }),
    );
  } finally {
    await runtime.close();
  }
});

test("a legacy checkpoint without a hold cause decodes without inventing a load latch", () => {
  const legacy = {
    size: 100,
    sleepMs: 100,
    smoothedDurationMs: null,
    stableBatches: 0,
    holdCount: 1,
    heldSince: 10,
    holdUntil: 20,
  };
  expect(legacy).not.toHaveProperty("holdCause");
  expect(decodeCheckpoint({ cursor: "legacy", batch: legacy })).toEqual({
    cursor: "legacy",
    batch: { ...legacy, holdCause: "other", minSizeTimeouts: 0 },
  });
  expect(
    decodeCheckpoint({
      cursor: null,
      batch: { ...legacy, holdCount: 0, heldSince: null, holdUntil: null },
    }).batch.holdCause,
  ).toBeNull();
});

test.each(["default", "changes"] as const)(
  "%s reporting preserves its per-batch or quiet contract",
  async (reporting) => {
    const config = {
      ...defaultConfig,
      minSize: 1,
      maxSize: 2,
      busyWindows: [],
    };
    let checkpoint = decodeCheckpoint({
      cursor: null,
      batch: initialBatchState(config),
    });
    let now = 0;
    let verdict: Verdict = { kind: "normal", signals: [] };
    const decisions: unknown[] = [];
    const summaries: unknown[] = [];
    const runtime = createBackfillRuntime({
      slotPriority: { kind: "backfill" },
      name: "changing-policy",
      ...(reporting === "changes" ? { reporting } : {}),
      tableName: "rows",
      initialSize: 1,
      config,
      clock: () => now,
      readVerdict: async () => verdict,
      log: (record) => {
        decisions.push(record);
      },
      observeStatus: (record) => {
        summaries.push(record);
      },
      connection: {
        execute: async () => {},
        query: async (statement, parameters = []) => {
          if (statement.includes("transaction_isolation")) {
            return [{ isolation: "read committed" }];
          }
          if (statement.startsWith("SELECT cursor, batch")) {
            return [checkpoint];
          }
          if (statement.startsWith("UPDATE database_backfill_states")) {
            checkpoint = decodeCheckpoint({
              cursor: parameters.at(1),
              batch: JSON.parse(String(parameters.at(2))),
            });
          }
          return [{ acquired: true }];
        },
      },
    });
    const batch = async () => {
      now += 10;
      return { cursor: "next", done: false, value: 1 };
    };
    try {
      await runtime.step(batch);
      await runtime.step(batch);
      expect(decisions).toHaveLength(reporting === "changes" ? 1 : 6);
      if (reporting === "default") {
        expect(decisions).toContainEqual(
          expect.objectContaining({
            action: "run",
            lastDurationMs: 10,
            state: expect.objectContaining({
              size: 1,
              sleepMs: config.minSleepMs,
            }),
          }),
        );
      }
      verdict = { kind: "unknown", signals: [] };
      const firstHold = await Result.tryPromise({
        try: async () => await runtime.step(batch),
        catch: (cause) => cause,
      });
      expect(firstHold.isErr()).toBe(true);
      if (firstHold.isErr()) {
        expect(firstHold.error).toBeInstanceOf(BackfillHeldError);
      }
      const held = checkpoint;
      const secondHold = await Result.tryPromise({
        try: async () => await runtime.step(batch),
        catch: (cause) => cause,
      });
      expect(secondHold.isErr()).toBe(true);
      if (secondHold.isErr()) {
        expect(secondHold.error).toBeInstanceOf(BackfillHeldError);
      }
      expect(decisions).toHaveLength(reporting === "changes" ? 2 : 10);
      expect(summaries).toHaveLength(reporting === "changes" ? 0 : 4);
      await runtime.recordCompletion(async () => false);
      expect(checkpoint).toEqual(held);
      await runtime.recordCompletion(async () => true);
      expect(checkpoint.cursor).toBeNull();
      expect(checkpoint.batch.heldSince).toBeNull();
      await runtime.close();
      expect(summaries).toHaveLength(reporting === "changes" ? 1 : 5);
      expect(summaries.at(-1)).toMatchObject({
        BackfillYielded: 0,
        heldSince: null,
      });
      if (reporting === "changes") {
        expect(summaries.at(-1)).toMatchObject({
          transitionEvent: "backfill.yielded",
        });
      }
      await runtime.close();
      expect(summaries).toHaveLength(reporting === "changes" ? 1 : 5);
    } finally {
      await runtime.close();
    }
  },
);

test("a quiet multi-unit run retains its first resume transition in the final status", async () => {
  const config = { ...defaultConfig, minSize: 1, maxSize: 1, busyWindows: [] };
  let checkpoint = decodeCheckpoint({
    cursor: "held-cursor",
    batch: {
      ...initialBatchState(config),
      heldSince: 0,
      holdUntil: 1,
      holdCount: 1,
      holdCause: "other",
    },
  });
  const summaries: unknown[] = [];
  const runtime = createBackfillRuntime({
    slotPriority: { kind: "backfill" },
    name: "resuming-pass",
    tableName: "rows",
    initialSize: 1,
    reporting: "changes",
    config,
    clock: () => 100,
    readVerdict: async () => ({ kind: "normal", signals: [] }),
    log: () => {},
    observeStatus: (record) => {
      summaries.push(record);
    },
    connection: {
      execute: async () => {},
      query: async (statement, parameters = []) => {
        if (statement.includes("transaction_isolation")) {
          return [{ isolation: "read committed" }];
        }
        if (statement.startsWith("SELECT cursor, batch")) {
          return [checkpoint];
        }
        if (statement.startsWith("UPDATE database_backfill_states")) {
          checkpoint = decodeCheckpoint({
            cursor: parameters.at(1),
            batch: JSON.parse(String(parameters.at(2))),
          });
        }
        return [{ acquired: true }];
      },
    },
  });
  try {
    const batch = async () => ({ cursor: "continued", done: false, value: 1 });
    await runtime.step(batch);
    expect(checkpoint.batch.heldSince).toBeNull();
    await runtime.step(batch);
    await runtime.recordCompletion(async () => true);
    expect(summaries).toEqual([]);
    await runtime.close();
    expect(summaries).toEqual([
      expect.objectContaining({
        event: "backfill.resumed",
        transitionEvent: "backfill.resumed",
        BackfillYielded: 0,
        heldSince: null,
      }),
    ]);
  } finally {
    await runtime.close();
  }
});

for (const mode of ["database", "script"] as const) {
  test.each([undefined, "fail"] as const)(
    `${mode} timeout policy %p preserves its consumer contract`,
    async (statementTimeoutPolicy) => {
      const config = {
        ...defaultConfig,
        minSize: 1,
        maxSize: 1,
        busyWindows: [],
      };
      let now = 0;
      let checkpoint: unknown;
      const query = async (
        statement: string,
        parameters: readonly unknown[] = [],
      ) => {
        if (statement.includes("transaction_isolation")) {
          return [{ isolation: "read committed" }];
        }
        // The seed inserts only a missing row (ON CONFLICT DO NOTHING).
        if (
          (statement.startsWith("INSERT INTO database_backfill_states") &&
            checkpoint === undefined) ||
          statement.startsWith("UPDATE database_backfill_states")
        ) {
          const batchParameter = statement.startsWith(
            "INSERT INTO database_backfill_states",
          )
            ? 3
            : Number(/batch = \$(\d+)/u.exec(statement)?.at(1));
          const cursorParameter = statement.startsWith(
            "INSERT INTO database_backfill_states",
          )
            ? 2
            : Number(/cursor = \$(\d+)/u.exec(statement)?.at(1));
          const serialized = parameters.at(batchParameter - 1);
          if (
            !Number.isSafeInteger(batchParameter) ||
            !Number.isSafeInteger(cursorParameter) ||
            typeof serialized !== "string"
          ) {
            panic("Invalid checkpoint fixture parameter binding");
          }
          const batch: unknown = JSON.parse(serialized);
          checkpoint = { cursor: parameters.at(cursorParameter - 1), batch };
        }
        if (statement.startsWith("SELECT cursor, batch")) {
          return [checkpoint];
        }
        return [{ acquired: true }];
      };
      const options = {
        slotPriority: { kind: "backfill" as const },
        name: `timeout-contract-${mode}`,
        tableName: "rows",
        initialSize: 1,
        initialCursor: "saved",
        config,
        clock: () => now,
        readVerdict: async () => ({ kind: "normal" as const, signals: [] }),
        log: () => undefined,
        ...(statementTimeoutPolicy === undefined
          ? {}
          : { statementTimeoutPolicy }),
      };
      const dialect = new PgDialect();
      const transaction = transactionDouble({
        execute: async (
          statement: Parameters<typeof dialect.sqlToQuery>[0],
        ) => {
          const rendered = dialect.sqlToQuery(statement);
          return await query(rendered.sql, rendered.params);
        },
      });
      const runtime =
        mode === "database"
          ? createBackfillRuntime({
              ...options,
              connection: { query, execute: async () => {} },
            })
          : createScriptBackfillRuntime({
              ...onSuppliedSlot(options, {
                tryAcquire: async () => true,
                release: () => undefined,
              }),
              db: {
                transaction: async (work) => await work(transaction),
                execute: transaction.execute,
              },
            });
      const cause = new SQL.PostgresError("batch statement timeout", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "57014",
        detail: "",
        hint: "",
        severity: "ERROR",
      });
      const timeOut = async () => {
        let ran = 0;
        const outcome = await Result.tryPromise({
          try: async () =>
            await runtime.step(async () => {
              ran += 1;
              throw cause;
            }),
          catch: (error: unknown) => error,
        });
        expect(ran).toBe(1);
        return outcome.isErr() ? outcome.error : panic("A timed-out step ran");
      };
      try {
        // At the minimum size every timeout holds with a doubling backoff.
        for (
          let timeout = 1;
          timeout <= STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP;
          timeout++
        ) {
          const error = await timeOut();
          expect(error).toBeInstanceOf(
            statementTimeoutPolicy === "fail"
              ? BackfillFailedError
              : BackfillHeldError,
          );
          const backoff = config.holdBackoffMs * 2 ** (timeout - 1);
          expect(error).toMatchObject({
            holdUntil: now + backoff,
            heldSince: 0,
          });
          if (error instanceof BackfillFailedError) {
            expect(error.cause).toBe(cause);
          }
          now += backoff;
        }
        // Past the holds the governor stops, whatever the policy.
        const stopped = await timeOut();
        expect(stopped).toBeInstanceOf(BackfillStoppedError);
        // The stop quarantines the checkpoint durably for the backoff cap.
        const quarantineEnd = now + config.holdBackoffCapMs;
        expect(stopped).toEqual(
          expect.objectContaining({
            reason: "statement_timeout_at_min_size",
            timeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
            holdUntil: quarantineEnd,
            cause,
          }),
        );
        expect(checkpoint).toMatchObject({
          cursor: "saved",
          batch: {
            holdCause: "statement_timeout",
            holdUntil: quarantineEnd,
            minSizeTimeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
          },
        });
        // Nothing runs until the quarantine ends.
        const quarantined = await Result.tryPromise({
          try: async () =>
            await runtime.step(async () => panic("A quarantined step ran")),
          catch: (error: unknown) => error,
        });
        expect(quarantined.isErr() && quarantined.error).toBeInstanceOf(
          BackfillHeldError,
        );
      } finally {
        await runtime.close();
      }
    },
  );
}

const LOAD_OBSERVED_AT = 1_000_000;

/** One script runtime over a fake connection whose table is busy in every lock-shaped way. */
const runAgainstBusyTable = async ({
  tableContention,
  ioBalance,
}: {
  tableContention: BackfillTableContention | undefined;
  ioBalance: Signal;
}) => {
  const observedAt = new Date(LOAD_OBSERVED_AT).toISOString();
  const query = async (statement: string) => {
    if (statement === LONG_TRANSACTION_SQL) {
      // A writer on the table has held its lock for ten minutes.
      return await Promise.resolve([{ ageMs: 10 * 60_000, observedAt }]);
    }
    if (statement === AUTOVACUUM_SQL) {
      return await Promise.resolve([{ active: true, observedAt }]);
    }
    if (statement.startsWith("SELECT cursor, batch")) {
      return await Promise.resolve([
        { cursor: null, batch: initialBatchState(defaultConfig) },
      ]);
    }
    return await Promise.resolve([{ acquired: true }]);
  };
  const dialect = new PgDialect();
  const transaction = transactionDouble({
    execute: async (statement: Parameters<typeof dialect.sqlToQuery>[0]) =>
      await query(dialect.sqlToQuery(statement).sql),
  });
  const runtime = createScriptBackfillRuntime({
    name: "table-contention",
    tableName: "rows",
    tableContention,
    initialSize: 1,
    config: { ...defaultConfig, minSize: 1, maxSize: 1, busyWindows: [] },
    clock: () => LOAD_OBSERVED_AT,
    readEbsSignal: async () => await Promise.resolve(ioBalance),
    log: () => undefined,
    db: {
      transaction: async (work) => await work(transaction),
      execute: transaction.execute,
    },
    slot: { tryAcquire: async () => true, release: () => undefined },
  });
  const state = { worked: false };
  try {
    const outcome = await Result.tryPromise({
      try: async () =>
        await runtime.step(async () => {
          state.worked = true;
          return await Promise.resolve({
            cursor: null,
            done: true,
            value: "ran",
          });
        }),
      catch: (error: unknown) => error,
    });
    return {
      worked: state.worked,
      held: outcome.isErr() && outcome.error instanceof BackfillHeldError,
    };
  } finally {
    await runtime.close();
  }
};

const ioBalanceSignal = (value: number): Signal => ({
  indicator: "ebs_balance",
  kind: value < defaultConfig.hardFloor ? "stop" : "normal",
  value,
  threshold: defaultConfig.hardFloor,
  observedAt: new Date(LOAD_OBSERVED_AT).toISOString(),
  reason: "Minimum byte and IO balance",
});

test.each([
  { tableContention: undefined, held: true },
  { tableContention: BACKFILL_TABLE_CONTENTION.WRITE, held: true },
  { tableContention: BACKFILL_TABLE_CONTENTION.SHARED_READ, held: false },
])(
  "a long lock holder and autovacuum on the table hold $tableContention work only when it writes there",
  async ({ tableContention, held }) => {
    expect(
      await runAgainstBusyTable({
        tableContention,
        ioBalance: ioBalanceSignal(100),
      }),
    ).toEqual({ worked: !held, held });
  },
);

test.each([
  BACKFILL_TABLE_CONTENTION.WRITE,
  BACKFILL_TABLE_CONTENTION.SHARED_READ,
])(
  "a low IO and byte balance holds %s work, whatever its table contention",
  async (tableContention) => {
    expect(
      await runAgainstBusyTable({
        tableContention,
        ioBalance: ioBalanceSignal(defaultConfig.hardFloor - 1),
      }),
    ).toEqual({ worked: false, held: true });
  },
);

test.each([
  { balance: ioBalanceSignal(100), busyWindows: [], kind: "normal" },
  {
    balance: ioBalanceSignal(defaultConfig.hardFloor - 1),
    busyWindows: [],
    kind: "stop",
  },
  {
    balance: { ...ioBalanceSignal(100), kind: "unknown", value: null },
    busyWindows: [],
    kind: "unknown",
  },
  {
    balance: ioBalanceSignal(100),
    busyWindows: [{ start: "00:00", end: "23:59", timeZone: "UTC" }],
    kind: "stop",
  },
] as const)(
  "ordinary saves read $kind from the database's own load and name no table",
  async ({ balance, busyWindows, kind }) => {
    const readVerdict = createDatabaseLoadVerdictReader({
      tableContention: BACKFILL_TABLE_CONTENTION.ORDINARY_SAVES,
      config: { ...defaultConfig, busyWindows },
      clock: () => LOAD_OBSERVED_AT,
      readEbsSignal: async () => await Promise.resolve(balance),
      warn: () => {},
    });
    const verdict = await readVerdict();
    expect(verdict.kind).toBe(kind);
    expect(verdict.signals.map(({ indicator }) => indicator)).toEqual([
      "ebs_balance",
      "busy_window",
    ]);
  },
);

test("a script's page waits out a holding verdict and reads on any other", async () => {
  const now = 1_000_000;
  const admit = async (kind: Verdict["kind"]) => {
    const calls: string[] = [];
    const admission = await Result.tryPromise({
      try: async () =>
        await admitScriptPage({
          health: {
            readVerdict: async () => {
              calls.push("asked");
              return await Promise.resolve({ kind, signals: [] });
            },
            settle: async () => {
              calls.push("settled");
              await Promise.resolve();
            },
          },
          config: defaultConfig,
          clock: () => now,
          signal: new AbortController().signal,
        }),
      catch: (cause) => cause,
    });
    expect(calls).toEqual(["asked", "settled"]);
    return admission;
  };
  for (const kind of ["normal", "degraded"] as const) {
    // db-await-in-loop: no database, each verdict is asked on its own
    expect((await admit(kind)).unwrap("the page is admitted")).toEqual({
      sleepMs: defaultConfig.minSleepMs,
    });
  }
  for (const kind of ["stop", "unknown"] as const) {
    // db-await-in-loop: no database, each verdict is asked on its own
    const held = await admit(kind);
    expect(held.isErr() ? held.error : "admitted").toMatchObject({
      _tag: "BackfillHeldError",
      holdUntil: now + defaultConfig.holdBackoffMs,
    });
  }
});
