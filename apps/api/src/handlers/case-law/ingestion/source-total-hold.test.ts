import { panic } from "better-result";
import { SQL } from "bun";
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { eq, isNotNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import { databaseRelations } from "@/api/db/database-relations";
import type { ScopedDb } from "@/api/db/safe-db";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { startCycleDeadline } from "@/api/lib/legal-search/cycle-deadline";
import { logger } from "@/api/lib/observability/logger";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  emitSourceStoredTotalHoldHeartbeats,
  SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS,
  sourceStoredTotalHoldHeartbeat,
} from "./source-total-hold";
import {
  createSourceStoredTotalMaintenanceRuntime,
  invalidateSourceStoredTotalTx,
  recordSourceStoredTotalHold,
  refreshNextSourceStoredTotal,
  refreshSourceStoredTotal,
  sourceStoredTotalRefreshClaim,
} from "./source-totals";

const NOW = new Date("2026-10-02T12:00:00Z");
const roomyDeadline = () => startCycleDeadline({ budgetMs: 10 * 60_000 });
let client: Awaited<ReturnType<typeof createTestPglite>>;
const connect = (
  databaseClient: Awaited<ReturnType<typeof createTestPglite>>,
) => drizzle({ client: databaseClient, relations: databaseRelations });
let db: ReturnType<typeof connect>;
const scopedDb: ScopedDb = async (fn) =>
  await db.transaction(async (tx) => await fn(testTransaction(tx)));
beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);
beforeEach(async () => {
  // Each test owns the global spacing window and the hold census.
  await db
    .update(caseLawSources)
    .set({ storedTotalAttemptedAt: null, storedTotalHeldSince: null })
    .where(
      or(
        isNotNull(caseLawSources.storedTotalAttemptedAt),
        isNotNull(caseLawSources.storedTotalHeldSince),
      ),
    );
});
afterAll(async () => {
  await client.close();
});
const seed = async () => {
  const id = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id,
    adapterKey: `unknown-hold-${id}`,
    name: "Unknown hold fixture",
    createdAt: NOW,
    storedTotalNextRefreshAt: NOW,
  });
  return id;
};
const read = async (sourceId: SafeId<"caseLawSource">) => {
  const row = (
    await db
      .select({
        heldSince: caseLawSources.storedTotalHeldSince,
        warnedSlot: caseLawSources.storedTotalWarnedSlot,
        due: caseLawSources.storedTotalNextRefreshAt,
        attemptedAt: caseLawSources.storedTotalAttemptedAt,
        total: caseLawSources.storedTotal,
        asOf: caseLawSources.storedTotalAsOf,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return panic("Missing source hold fixture");
  }
  return row;
};
const unknownRefresh = async (sourceId: SafeId<"caseLawSource">, now: Date) =>
  await refreshSourceStoredTotal({
    scopedDb,
    deadline: roomyDeadline(),
    sourceId,
    readDatabaseNow: async () => now,
    acquireAdmission: async () => "unknown",
    countSource: async () => panic("UNKNOWN admission must not count"),
  });

test("UNKNOWN holds persist, move the slot back, and warn once per source and slot", async () => {
  const first = await seed();
  const second = await seed();
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  const firstRetry = new Date(
    NOW.getTime() + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS,
  );
  try {
    expect(await unknownRefresh(first, NOW)).toBe("held");
    // Not due again before its backoff ends: nothing is read or warned.
    expect(await unknownRefresh(first, new Date(NOW.getTime() + 1000))).toBe(
      "fresh",
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await read(first)).toEqual({
      heldSince: NOW,
      warnedSlot: NOW,
      due: firstRetry,
      attemptedAt: null,
      total: null,
      asOf: null,
    });
    expect(warn).toHaveBeenCalledWith(
      "case_law.source_stored_total.held_unknown",
      {
        sourceId: first,
        holdCause: "indicators_unavailable",
        slot: NOW.toISOString(),
      },
    );
    const secondHeldAt = new Date(NOW.getTime() + 3000);
    expect(await unknownRefresh(second, secondHeldAt)).toBe("held");
    expect(warn).toHaveBeenCalledTimes(2);
    expect((await read(second)).heldSince).toEqual(secondHeldAt);
    // The retry finds the moved slot due, holds it, and warns for it once.
    expect(await unknownRefresh(first, firstRetry)).toBe("held");
    expect(warn).toHaveBeenCalledTimes(3);
    // A late UNKNOWN for the slot already moved on records nothing.
    await recordSourceStoredTotalHold({
      scopedDb,
      sourceId: first,
      now: firstRetry,
      slot: firstRetry,
      admission: "unknown",
    });
    expect(warn).toHaveBeenCalledTimes(3);
    const firstAfter = await read(first);
    expect(firstAfter.heldSince).toEqual(NOW);
    expect(firstAfter.warnedSlot).toEqual(firstRetry);
    expect(firstAfter.due).toEqual(
      new Date(firstRetry.getTime() + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS),
    );
    expect(firstAfter.attemptedAt).toBeNull();
    expect((await read(second)).warnedSlot).toEqual(NOW);
  } finally {
    warn.mockRestore();
  }
});

test("an ordinary gate hold persists the yielded gauge and UNKNOWN warns once in the slot it moved to", async () => {
  const sourceId = await seed();
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  const holdAt = new Date(NOW.getTime() + 1000);
  const retry = new Date(
    holdAt.getTime() + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS,
  );
  try {
    expect(
      await refreshSourceStoredTotal({
        scopedDb,
        deadline: roomyDeadline(),
        sourceId,
        readDatabaseNow: async () => holdAt,
        acquireAdmission: async () => "held",
        countSource: async () => panic("Held admission must not count"),
      }),
    ).toBe("held");
    const held = await read(sourceId);
    expect(held).toEqual({
      heldSince: holdAt,
      warnedSlot: null,
      due: retry,
      attemptedAt: null,
      total: null,
      asOf: null,
    });
    expect(
      sourceStoredTotalHoldHeartbeat({
        heldSince: held.heldSince,
        now: holdAt.getTime(),
      }).BackfillYielded,
    ).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    // UNKNOWN warns once in the slot the hold moved to, however often it
    // recurs there, including from the refresh that then moves it again.
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await recordSourceStoredTotalHold({
        scopedDb,
        sourceId,
        now: retry,
        slot: retry,
        admission: "unknown",
      });
    }
    expect(await unknownRefresh(sourceId, retry)).toBe("held");
    expect(warn).toHaveBeenCalledTimes(1);
    expect((await read(sourceId)).heldSince).toEqual(holdAt);
    expect((await read(sourceId)).warnedSlot).toEqual(retry);
    await recordSourceStoredTotalHold({
      scopedDb,
      sourceId,
      now: new Date(retry.getTime() + 1000),
      slot: retry,
      admission: "held",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect((await read(sourceId)).heldSince).toEqual(holdAt);
  } finally {
    warn.mockRestore();
  }
});

test("a gate hold answered as the turn's deadline ends is still recorded for the hold gauge", async () => {
  const sourceId = await seed();
  const controller = new AbortController();
  // Refuses work under an aborted cycle signal, as the real lane does.
  const signalledDb: IngestionScopedDb = async (fn, options) => {
    options?.signal?.throwIfAborted();
    return await scopedDb(fn);
  };
  const holdAt = new Date(NOW.getTime() + 1000);
  expect(
    await refreshSourceStoredTotal({
      scopedDb: signalledDb,
      deadline: startCycleDeadline({
        budgetMs: 10 * 60_000,
        abortEarlyOn: [controller.signal],
      }),
      sourceId,
      readDatabaseNow: async () => holdAt,
      acquireAdmission: async () => {
        controller.abort(new DOMException("turn budget spent", "TimeoutError"));
        return "held";
      },
      countSource: async () => panic("Held admission must not count"),
    }),
  ).toBe("held");
  expect(await read(sourceId)).toEqual({
    heldSince: holdAt,
    warnedSlot: null,
    due: new Date(holdAt.getTime() + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS),
    attemptedAt: null,
    total: null,
    asOf: null,
  });
});

test("a source that is no longer due cannot acquire a durable gate hold", async () => {
  const sourceId = await seed();
  const futureSlot = new Date(NOW.getTime() + 60_000);
  await db
    .update(caseLawSources)
    .set({ storedTotalNextRefreshAt: futureSlot })
    .where(eq(caseLawSources.id, sourceId));
  for (const admission of ["held", "unknown"] as const) {
    await recordSourceStoredTotalHold({
      scopedDb,
      sourceId,
      now: NOW,
      slot: futureSlot,
      admission,
    });
    expect((await read(sourceId)).heldSince).toBeNull();
    expect((await read(sourceId)).warnedSlot).toBeNull();
  }
});

test("a granted refresh clears the durable hold and a stale UNKNOWN result cannot restore it", async () => {
  const sourceId = await seed();
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  let finishUnknown: (() => void) | undefined;
  let enteredUnknown: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredUnknown = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finishUnknown = resolve;
  });
  let oldUnknown: ReturnType<typeof refreshSourceStoredTotal> | undefined;
  try {
    expect(await unknownRefresh(sourceId, NOW)).toBe("held");
    // This stands for the hold backoff ending: the slot is due again.
    await db
      .update(caseLawSources)
      .set({ storedTotalNextRefreshAt: NOW })
      .where(eq(caseLawSources.id, sourceId));
    oldUnknown = refreshSourceStoredTotal({
      scopedDb,
      deadline: roomyDeadline(),
      sourceId,
      readDatabaseNow: async () => NOW,
      acquireAdmission: async () => {
        enteredUnknown?.();
        await release;
        return "unknown";
      },
      countSource: async () => panic("UNKNOWN admission must not count"),
    });
    await entered;
    const grantedAt = new Date(NOW.getTime() + 1000);
    expect(
      await refreshSourceStoredTotal({
        scopedDb,
        deadline: roomyDeadline(),
        sourceId,
        readDatabaseNow: async () => grantedAt,
        acquireAdmission: async () => "granted",
        countSource: async () => 17,
      }),
    ).toBe("refreshed");
    const granted = await read(sourceId);
    expect(granted.heldSince).toBeNull();
    expect(granted.total).toBe(17);
    expect(granted.asOf).toEqual(grantedAt);
    expect(granted.attemptedAt).toEqual(grantedAt);
    expect(granted.due?.getTime()).toBeGreaterThan(grantedAt.getTime());
    finishUnknown?.();
    expect(await oldUnknown).toBe("held");
    expect(await read(sourceId)).toEqual(granted);
    await recordSourceStoredTotalHold({
      scopedDb,
      sourceId,
      now: new Date(grantedAt.getTime() + 1000),
      slot: NOW,
      admission: "unknown",
    });
    expect(await read(sourceId)).toEqual(granted);
    await recordSourceStoredTotalHold({
      scopedDb,
      sourceId,
      now: new Date(grantedAt.getTime() + 1000),
      slot: NOW,
      admission: "held",
    });
    expect(await read(sourceId)).toEqual(granted);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    finishUnknown?.();
    await oldUnknown;
    warn.mockRestore();
  }
});

test.each(["worker crash", "failed outcome write"])(
  "a claim ends the hold before a %s",
  async (interruption) => {
    const sourceId = await seed();
    const midnight = new Date("2026-10-03T00:00:00Z");
    const now = new Date("2026-10-03T05:30:00Z");
    await db
      .update(caseLawSources)
      .set({
        createdAt: midnight,
        storedTotalHeldSince: midnight,
        storedTotalNextRefreshAt: now,
      })
      .where(eq(caseLawSources.id, sourceId));

    if (interruption === "worker crash") {
      await scopedDb(async (tx) =>
        sourceStoredTotalRefreshClaim({ tx, sourceId, now }),
      );
    } else {
      let countFailed = false;
      let writeRefused = false;
      expect(
        await refreshSourceStoredTotal({
          scopedDb: async (fn) => {
            if (countFailed) {
              writeRefused = true;
              return panic("Outcome storage unavailable");
            }
            return await scopedDb(fn);
          },
          sourceId,
          deadline: roomyDeadline(),
          readDatabaseNow: async () => now,
          acquireAdmission: async () => "granted",
          countSource: async () => {
            countFailed = true;
            return -1;
          },
        }),
      ).toBe("unavailable");
      expect(writeRefused).toBe(true);
    }

    const { attemptedAt, due, heldSince } = await read(sourceId);
    expect(attemptedAt).toEqual(now);
    expect(due).toEqual(new Date("2026-10-03T13:30:00Z"));
    expect(
      sourceStoredTotalHoldHeartbeat({
        heldSince,
        now: Date.parse("2026-10-03T13:00:00Z"),
      }).heldTooLong,
    ).toBe(false);
    expect(heldSince).toBeNull();
  },
);

test("alternating pre-claim and post-claim refusals reach the six-hour alarm", async () => {
  const sourceId = await seed();
  const halfHour = 30 * 60_000;
  // db-await-in-loop: each refusal must observe the previous committed slot.
  for (let step = 0; step <= 12; step += 1) {
    const now = new Date(NOW.getTime() + step * halfHour);
    let starts = 0;
    expect(
      await refreshSourceStoredTotal({
        scopedDb,
        sourceId,
        deadline: roomyDeadline(),
        readDatabaseNow: async () => now,
        acquireAdmission: async (phase) =>
          step % 2 === 0 || (phase === "start" && ++starts === 2)
            ? "held"
            : "granted",
        countSource: async () => panic("Refused admission must not count"),
      }),
    ).toBe("held");
    const { heldSince, attemptedAt, due } = await read(sourceId);
    if (step % 2 === 1) {
      expect(attemptedAt).toEqual(now);
    }
    expect(due).toEqual(new Date(now.getTime() + halfHour));
    expect(heldSince).toEqual(NOW);
    expect(
      sourceStoredTotalHoldHeartbeat({ heldSince, now: now.getTime() })
        .heldTooLong,
    ).toBe(step === 12);
  }
  expect(
    await refreshSourceStoredTotal({
      scopedDb,
      sourceId,
      deadline: roomyDeadline(),
      readDatabaseNow: async () => new Date(NOW.getTime() + 13 * halfHour),
      acquireAdmission: async () => "granted",
      countSource: async () => -1,
    }),
  ).toBe("unavailable");
  expect((await read(sourceId)).heldSince).toBeNull();
});

test("without a durable invalidation date an old source retries from creation after 24 hours", async () => {
  const sourceId = await seed();
  const refresh = async (now: Date, total: number) =>
    await refreshSourceStoredTotal({
      scopedDb,
      sourceId,
      deadline: roomyDeadline(),
      readDatabaseNow: async () => now,
      acquireAdmission: async () => "granted",
      countSource: async () => total,
    });
  expect(await refresh(NOW, 7)).toBe("refreshed");
  await scopedDb(
    async (tx) => await invalidateSourceStoredTotalTx(tx, sourceId),
  );
  const { due } = await read(sourceId);
  if (!due) {
    return panic("Invalidation must schedule a recount");
  }
  const now = new Date(due.getTime() + 1);
  expect(await refresh(now, -1)).toBe("unavailable");
  expect((await read(sourceId)).due).toEqual(
    new Date(now.getTime() + 24 * 60 * 60_000),
  );
});

test("the EMF hold gauge exposes the yielded alarm contract and clears after a grant", () => {
  const now = NOW.getTime() + 7 * 60 * 60_000;
  const held = sourceStoredTotalHoldHeartbeat({ heldSince: NOW, now });
  expect(held).toEqual({
    _aws: {
      Timestamp: now,
      CloudWatchMetrics: [
        {
          Namespace: "Stella/Backfill",
          Dimensions: [["Backfill"]],
          Metrics: [{ Name: "BackfillYielded", Unit: "Count" }],
        },
      ],
    },
    Backfill: "caseLaw.sourceStoredTotal",
    BackfillYielded: 1,
    heldSince: NOW.getTime(),
    heldTooLong: true,
    holdCause: "admission_held",
  });
  expect(
    sourceStoredTotalHoldHeartbeat({
      heldSince: NOW,
      now: NOW.getTime() + 60_000,
    }).heldTooLong,
  ).toBe(false);
  expect(sourceStoredTotalHoldHeartbeat({ heldSince: null, now })).toEqual({
    _aws: held._aws,
    Backfill: held.Backfill,
    BackfillYielded: 0,
    heldSince: null,
    heldTooLong: false,
    holdCause: "none",
  });
});

test("a selection permission failure is observed and leaves the ingestion cycle's outcome recoverable", async () => {
  const denied = new SQL.PostgresError("selection permission denied", {
    code: "ERR_POSTGRES_SERVER_ERROR",
    errno: "42501",
    detail: "",
    hint: "",
    severity: "ERROR",
  });
  const errorLog = spyOn(logger, "error").mockImplementation(() => {});
  let admissions = 0;
  let counts = 0;
  try {
    expect(
      await refreshNextSourceStoredTotal({
        deadline: roomyDeadline(),
        scopedDb: async () => {
          throw denied;
        },
        acquireAdmission: async () => {
          admissions += 1;
          return "granted";
        },
        countSource: async () => {
          counts += 1;
          return 5;
        },
      }),
    ).toBe("unavailable");
    expect(admissions).toBe(0);
    expect(counts).toBe(0);
    expect(errorLog).toHaveBeenCalledWith(
      "case_law.source_stored_total.selection_unavailable",
      expect.objectContaining({
        "error.sqlstate": "42501",
        "failure.grade": "defect",
      }),
    );
  } finally {
    errorLog.mockRestore();
  }
});

test("a selection the corpus schema lane turns away holds without observing a failure", async () => {
  const errorLog = spyOn(logger, "error").mockImplementation(() => {});
  let admissions = 0;
  try {
    expect(
      await refreshNextSourceStoredTotal({
        deadline: roomyDeadline(),
        scopedDb: async () => {
          throw new CorpusSchemaLaneUnavailableError({
            message: "The corpus schema lane stayed unavailable",
            waitedMs: 1000,
          });
        },
        acquireAdmission: async () => {
          admissions += 1;
          return "granted";
        },
      }),
    ).toBe("held");
    expect(admissions).toBe(0);
    expect(errorLog).not.toHaveBeenCalled();
  } finally {
    errorLog.mockRestore();
  }
});

test("a selection cut short by the cycle signal holds without observing a failure", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("cycle budget spent", "TimeoutError"));
  const errorLog = spyOn(logger, "error").mockImplementation(() => {});
  let admissions = 0;
  try {
    expect(
      await refreshNextSourceStoredTotal({
        scopedDb: async () => {
          controller.signal.throwIfAborted();
          return panic("Aborted selection fixture reached the database");
        },
        deadline: startCycleDeadline({
          budgetMs: 10 * 60_000,
          abortEarlyOn: [controller.signal],
        }),
        acquireAdmission: async () => {
          admissions += 1;
          return "granted";
        },
      }),
    ).toBe("held");
    expect(admissions).toBe(0);
    expect(errorLog).not.toHaveBeenCalled();
  } finally {
    errorLog.mockRestore();
  }
});

test("the emitted fixed-dimension gauge includes only held sources due within the hold backoff on the database clock", async () => {
  const clock = await db.execute(
    sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS epoch_ms`,
  );
  const epoch = clock.rows.at(0)?.["epoch_ms"];
  if (typeof epoch !== "number") {
    panic("Missing database clock in hold fixture");
  }
  const due = await seed();
  const future = await seed();
  const dueHeldSince = new Date(epoch - 2 * 60 * 60_000);
  const futureSlot = new Date(epoch + 24 * 60 * 60_000);
  await db
    .update(caseLawSources)
    .set({
      storedTotalNextRefreshAt: new Date(epoch - 60_000),
      storedTotalHeldSince: dueHeldSince,
    })
    .where(eq(caseLawSources.id, due));
  await db
    .update(caseLawSources)
    .set({
      storedTotalNextRefreshAt: futureSlot,
      storedTotalHeldSince: new Date(epoch - 7 * 60 * 60_000),
    })
    .where(eq(caseLawSources.id, future));
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await emitSourceStoredTotalHoldHeartbeats(scopedDb);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.at(0)))).toMatchObject({
      Backfill: "caseLaw.sourceStoredTotal",
      BackfillYielded: 1,
      heldSince: dueHeldSince.getTime(),
      heldTooLong: false,
      holdCause: "admission_held",
      _aws: { CloudWatchMetrics: [{ Dimensions: [["Backfill"]] }] },
    });
    // A hold that moved its slot back by the backoff still counts.
    await db
      .update(caseLawSources)
      .set({
        storedTotalNextRefreshAt: new Date(
          epoch + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS - 60_000,
        ),
      })
      .where(eq(caseLawSources.id, due));
    await emitSourceStoredTotalHoldHeartbeats(scopedDb);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.at(0)))).toMatchObject({
      BackfillYielded: 1,
      heldSince: dueHeldSince.getTime(),
    });
    await db
      .update(caseLawSources)
      .set({ storedTotalNextRefreshAt: futureSlot })
      .where(eq(caseLawSources.id, due));
    await emitSourceStoredTotalHoldHeartbeats(scopedDb);
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.at(0)))).toMatchObject({
      Backfill: "caseLaw.sourceStoredTotal",
      BackfillYielded: 0,
      heldSince: null,
      heldTooLong: false,
      holdCause: "none",
    });
    expect((await read(due)).heldSince).toEqual(dueHeldSince);
  } finally {
    stdout.mockRestore();
  }
});

test("the maintenance runtime shares its database with heartbeat and observes database lifecycle failures", async () => {
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    const runtime = createSourceStoredTotalMaintenanceRuntime(scopedDb);
    expect(
      await runtime.acquireAdmission({
        deadline: { expiresAt: 0, signal: new AbortController().signal },
      }),
    ).toBe("out_of_time");
    await runtime.emitHoldHeartbeat();
    expect(JSON.parse(String(stdout.mock.calls.at(-1)?.at(0)))).toMatchObject({
      Backfill: "caseLaw.sourceStoredTotal",
    });
    const failure = new SQL.PostgresError("database connection closed", {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57P01",
      detail: "",
      hint: "",
      severity: "ERROR",
    });
    runtime.observeHeartbeatFailure(failure);
    expect(warn.mock.calls.at(-1)).toMatchObject([
      "case_law.source_stored_total.heartbeat_failed",
      {
        "failure.grade": "transient",
        "failure.reason": "pg_connection_lifecycle",
      },
    ]);
  } finally {
    stdout.mockRestore();
    warn.mockRestore();
  }
});
