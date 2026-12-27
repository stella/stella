import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { defaultConfig } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";

import * as backfillRuntime from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  type CaseLawScriptHandles,
  openCaseLawReadOnlySession,
  withCaseLawReadTurn,
} from "@/api/lib/case-law/maintenance-lane";
import { createCaseLawReadBrake } from "@/api/lib/case-law/read-brake";
import * as brakeSignals from "@/api/lib/case-law/read-brake-signals";
import { executedRows } from "@/api/lib/db/executed-rows";
import { withPayloadDeadline } from "@/api/lib/legal-search/payload-deadline";
import { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

let client: Awaited<ReturnType<typeof createTestPglite>>;
beforeAll(async () => {
  client = await createTestPglite();
});
afterAll(async () => {
  await client.close();
});

afterEach(() => {
  mock.restore();
});

/** Handles over one connection: a second transaction beside an open one fails. */
const oneConnection = () => {
  const db = drizzle({ client });
  const state = { open: 0, transactions: 0 };
  const alone =
    (run: ScopedDb): ScopedDb =>
    async (work) => {
      if (state.open > 0) {
        return expect.unreachable("The only connection is taken");
      }
      state.open += 1;
      state.transactions += 1;
      try {
        return await run(work);
      } finally {
        state.open -= 1;
      }
    };
  const handles: CaseLawScriptHandles = {
    rootDb: {
      transaction: alone(
        async (work) =>
          await db.transaction(async (tx) => await work(testTransaction(tx))),
      ),
      execute: async () => expect.unreachable("A read outside a transaction"),
    },
    ingestionDb: alone(createIngestionRoleScopedDb(db)),
  };
  return { handles, state };
};

const SELF_GOVERNED = {
  listedFor: "src/scripts/link-source-twins.ts",
} as const;

const STATEMENT_TIMEOUT = sql`SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'`;

test("every read of both handles goes through the one brake; a self-governed session has none", async () => {
  for (const [reads, admitted] of [
    ["interactive", 3],
    [SELF_GOVERNED, 0],
  ] as const) {
    const { handles } = oneConnection();
    let passes = 0;
    const session = await openCaseLawReadOnlySession({
      reads,
      handles,
      brake: async (transaction) => {
        passes += 1;
        return await transaction();
      },
    });
    await session.rootDb.execute(sql`SELECT 1`);
    await session.rootDb.transaction(
      async (tx) => await tx.execute(sql`SELECT 1`),
    );
    await session.ingestionDb(async (tx) => await tx.execute(sql`SELECT 1`));
    expect({ reads, passes }).toEqual({ reads, passes: admitted });
  }
});

test("a kind only tightens the connection's own limit, and leaves nothing behind", async () => {
  const own = async () =>
    (await client.query<{ ms: number }>("SHOW statement_timeout")).rows;
  const limitMs = async (
    reads: Parameters<typeof openCaseLawReadOnlySession>[0]["reads"],
  ) => {
    const { handles } = oneConnection();
    const { rootDb, ingestionDb } = await openCaseLawReadOnlySession({
      reads,
      handles,
      brake: async (transaction) => await transaction(),
    });
    const root = executedRows(
      await rootDb.transaction(
        async (tx) => await tx.execute(STATEMENT_TIMEOUT),
      ),
    );
    const ingestion = executedRows(
      await ingestionDb(async (tx) => await tx.execute(STATEMENT_TIMEOUT)),
    );
    expect(ingestion).toEqual(root);
    const [row] = root;
    return isRecord(row) ? row["ms"] : undefined;
  };
  try {
    for (const [setting, expected] of [
      ["5s", { interactive: 5000, "whole-table": 5000, "self-governed": 5000 }],
      [
        "60s",
        { interactive: 30_000, "whole-table": 60_000, "self-governed": 60_000 },
      ],
      [
        "0",
        { interactive: 30_000, "whole-table": 240_000, "self-governed": 0 },
      ],
    ] as const) {
      await client.exec(`SET statement_timeout = '${setting}'`);
      const before = await own();
      expect({
        interactive: await limitMs("interactive"),
        "whole-table": await limitMs({
          listedFor: "src/scripts/adapter-health.ts",
        }),
        "self-governed": await limitMs(SELF_GOVERNED),
      }).toEqual(expected);
      expect(await own()).toEqual(before);
    }
  } finally {
    await client.exec("RESET statement_timeout");
  }
});

const signalSource = (type: "configured" | "unmetered" | "local") => {
  spyOn(brakeSignals, "readBrakeSignalSource").mockResolvedValue({ type });
};

type VerdictReaderOptions = Parameters<
  typeof backfillRuntime.createDatabaseLoadVerdictReader
>[0];

test("the verdict is read beside no open transaction, for a reader that shares the table", async () => {
  signalSource("configured");
  const { handles, state } = oneConnection();
  const built: VerdictReaderOptions[] = [];
  spyOn(backfillRuntime, "createDatabaseLoadVerdictReader").mockImplementation(
    (options) => {
      built.push(options);
      return async () => {
        // Through the brake this would wait for the read that asked it.
        const { db } =
          options.db === undefined
            ? expect.unreachable("The reader names no table")
            : options;
        await db.transaction(async (tx) => await tx.execute(sql`SELECT 1`));
        return { kind: "normal", signals: [] };
      };
    },
  );
  const session = await openCaseLawReadOnlySession({
    reads: "interactive",
    handles,
  });
  await Promise.all([
    session.rootDb.execute(sql`SELECT 1`),
    session.ingestionDb(async (tx) => await tx.execute(sql`SELECT 1`)),
  ]);
  expect(built).toHaveLength(1);
  expect(built.at(0)).toMatchObject({
    tableName: "case_law_decisions",
    tableContention: backfillRuntime.BACKFILL_TABLE_CONTENTION.SHARED_READ,
  });
  // One verdict for both reads.
  expect(state.transactions).toBe(3);
});

test("a local database is not held, and still runs one transaction at a time", async () => {
  signalSource("local");
  const build = spyOn(backfillRuntime, "createDatabaseLoadVerdictReader");
  const { handles, state } = oneConnection();
  const { rootDb, ingestionDb } = await openCaseLawReadOnlySession({
    reads: "paged",
    handles,
  });
  // The one connection fails the second of two that overlap.
  await Promise.all([
    rootDb.execute(sql`SELECT 1`),
    ingestionDb(async (tx) => await tx.execute(sql`SELECT 1`)),
    rootDb.execute(sql`SELECT 1`),
  ]);
  expect(state.transactions).toBe(3);
  expect(build).not.toHaveBeenCalled();
  // One rule over both handles.
  expect(
    await rejectionOf(
      ingestionDb(async () => await rootDb.execute(sql`SELECT 1`)),
    ),
  ).toMatchObject({
    message: expect.stringContaining("one transaction at a time"),
  });
});

test("a managed database without metrics holds the read and says why", async () => {
  signalSource("unmetered");
  spyOn(backfillRuntime, "createDatabaseLoadVerdictReader").mockImplementation(
    ({ readEbsSignal }) =>
      async () => {
        const signal = await (readEbsSignal ?? expect.unreachable())();
        return {
          kind:
            signal.kind === "not_configured"
              ? expect.unreachable("A held read needs a verdict")
              : signal.kind,
          signals: [signal],
        };
      },
  );
  const stop = new AbortController();
  const held: unknown[][] = [];
  spyOn(logger, "info").mockImplementation((...entry) => {
    held.push(entry);
    stop.abort();
  });
  const { handles, state } = oneConnection();
  const { rootDb } = await openCaseLawReadOnlySession({
    reads: "interactive",
    handles,
    boundedRead: {
      laneWaitMs: 1000,
      statementTimeoutMs: 1000,
      transactionTimeoutMs: 1000,
      idleInTransactionTimeoutMs: 1000,
      lockTimeoutMs: 1000,
      signal: stop.signal,
    },
  });
  expect(await rejectionOf(rootDb.execute(sql`SELECT 1`))).toMatchObject({
    name: "AbortError",
  });
  expect(state.transactions).toBe(0);
  expect(held).toEqual([
    [
      "case_law.read_brake.held",
      expect.objectContaining({ reads: "interactive", verdict: "unknown" }),
    ],
  ]);
});

test("a stop the script passes on its own ends the wait for the load", async () => {
  signalSource("configured");
  spyOn(backfillRuntime, "createDatabaseLoadVerdictReader").mockReturnValue(
    async () => await Promise.resolve({ kind: "stop", signals: [] }),
  );
  const stop = new AbortController();
  spyOn(logger, "info").mockImplementation(() => {
    stop.abort();
  });
  const { handles, state } = oneConnection();
  const { rootDb } = await openCaseLawReadOnlySession({
    reads: "interactive",
    handles,
    signal: stop.signal,
  });
  expect(await rejectionOf(rootDb.execute(sql`SELECT 1`))).toMatchObject({
    name: "AbortError",
  });
  expect(state.transactions).toBe(0);
});

test("a turn answers with the refusal its work swallowed, and the next turn reads again", async () => {
  signalSource("local");
  const { handles, state } = oneConnection();
  const exitHandlers = process.listenerCount("exit");
  let nowMs = 0;
  const held = await withCaseLawReadTurn(
    {
      handles,
      openBrake: (onEnded) =>
        createCaseLawReadBrake({
          reads: "turn",
          config: defaultConfig,
          clock: () => nowMs,
          readVerdict: async () =>
            await Promise.resolve({ kind: "stop", signals: [] }),
          sleep: async (milliseconds) => {
            nowMs += milliseconds;
            await Promise.resolve();
          },
          onHold: () => undefined,
          onEnded,
        }),
    },
    async ({ rootDb }) => {
      await Promise.allSettled([rootDb.execute(sql`SELECT 1`)]);
      return "complete";
    },
  );
  expect(held.isErr() && held.error).toMatchObject({
    _tag: "CaseLawReadHeldError",
  });
  expect(state.transactions).toBe(0);
  // The process lives on: nothing waits for its exit.
  expect(process.listenerCount("exit")).toBe(exitHandlers);

  const next = await withCaseLawReadTurn(
    { handles },
    async ({ rootDb, ingestionDb }) => {
      await rootDb.execute(sql`SELECT 1`);
      await ingestionDb(async (tx) => await tx.execute(sql`SELECT 1`));
      return "complete";
    },
  );
  expect(next.isOk() && next.value).toBe("complete");
  expect(state.transactions).toBe(2);
});

test("a turn passes on the failure of its own work", async () => {
  signalSource("local");
  const { handles } = oneConnection();
  const failure = new TypeError("the census failed");
  expect(
    await rejectionOf(
      withCaseLawReadTurn(
        { handles },
        async () => await Promise.reject(failure),
      ),
    ),
  ).toBe(failure);
});

test("a refusal a test asserts leaves its runner's exit alone", async () => {
  signalSource("local");
  const { handles } = oneConnection();
  const exitHandlers = process.listenerCount("exit");
  const { rootDb } = await openCaseLawReadOnlySession({
    reads: "interactive",
    handles,
  });
  expect(
    await rejectionOf(
      withPayloadDeadline(async () => await rootDb.execute(sql`SELECT 1`), {
        label: "a payload",
        timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      }),
    ),
  ).toMatchObject({ _tag: "PayloadDeadlineWaitError" });
  expect(process.listenerCount("exit")).toBe(exitHandlers);
});
