import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import { CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL } from "@/api/db/corpus-schema-lane";
import { rlsDb, rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import { createIngestionDb } from "@/api/db/scoped";
import { restorationPlanReader } from "@/api/handlers/case-law/decision-body-restoration-read";
import {
  caseLawRootHandleUnderCorpusSchemaLane,
  openCaseLawReadOnlySession,
  readOnlyHandles,
} from "@/api/lib/case-law/maintenance-lane";
import { assertDatabaseLoginPosture } from "@/api/lib/db/assert-database-login-posture";
import { runRestorationPlan } from "@/api/scripts/decision-body-restoration-output";
import { restorationDigest } from "@/api/scripts/decision-body-restoration-plan";
import {
  companionId,
  entry,
  observation,
  rootId,
} from "@/api/tests/fixtures/decision-body-restoration";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scriptedProxyTransaction } from "@/api/tests/helpers/test-transaction";

const READ_BUDGET = {
  laneWaitMs: 1000,
  statementTimeoutMs: 2000,
  transactionTimeoutMs: 5000,
  idleInTransactionTimeoutMs: 1000,
  lockTimeoutMs: 1000,
};
/** These cases are about the budgets; the brake has its own tests. */
const unbraked = async <T>(transaction: () => Promise<T>): Promise<T> =>
  await transaction();
afterEach(() => mock.restore());

type RecordedBatch = {
  statements: string[];
  parameters: unknown[][];
  state: "open" | "committed" | "rolled-back";
};

const transport = ({
  postureFailure,
  drift = false,
  emptyLedger = false,
  laneGranted = true,
  beforeLaneTry,
}: {
  postureFailure?: Error;
  drift?: boolean;
  emptyLedger?: boolean;
  laneGranted?: boolean;
  beforeLaneTry?: () => Promise<void>;
} = {}) => {
  const batches: RecordedBatch[] = [];
  let ledgerReads = 0;
  const pool = {
    transaction: async <T>(
      work: (tx: Transaction) => Promise<T>,
    ): Promise<T> => {
      const batch: RecordedBatch = {
        statements: [],
        parameters: [],
        state: "open",
      };
      batches.push(batch);
      // Actual Drizzle query compilation and row mapping; only SQL transport
      // is substituted. No session, posture, reader or planner is mocked.
      const database = drizzle(async (query, params, method) => {
        batch.statements.push(query);
        batch.parameters.push([...params]);
        if (query === "SELECT 1" || query === "SELECT 2") {
          return { rows: [] };
        }
        if (query === CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL) {
          await beforeLaneTry?.();
          return { rows: [{ granted: laneGranted }] };
        }
        if (query.includes("set_config('transaction_read_only'")) {
          return { rows: [] };
        }
        if (
          query === "SET TRANSACTION READ ONLY" ||
          query.includes("set_config('role'")
        ) {
          return { rows: [] };
        }
        if (query.includes("pg_catalog.pg_roles")) {
          if (postureFailure !== undefined) {
            throw postureFailure;
          }
          return {
            rows: [
              {
                loginName: "plan_reader",
                bypassesRls: false,
                isSuperuser: false,
                ownedPolicyTables: 0,
              },
            ],
          };
        }
        if (query.includes("drizzle.__drizzle_migrations")) {
          ledgerReads += 1;
          const ledger = [["1", "0000_fixture", "a".repeat(64), "0"]];
          if (drift && ledgerReads > 1) {
            ledger.push(["2", "0001_changed", "b".repeat(64), "1"]);
          }
          return {
            rows: [
              { database: "plan_fixture", ledger: emptyLedger ? [] : ledger },
            ],
          };
        }
        if (method === "all") {
          if (query.includes("source_document_id")) {
            return {
              rows: [
                [
                  entry.publisher.sourceId,
                  entry.publisher.sourceDocumentId,
                  entry.publisher.caseNumber,
                  "Court One",
                  entry.publisher.language,
                ],
              ],
            };
          }
          if (query.includes("metadata")) {
            return { rows: [] };
          }
        }
        if (query.includes('AS "adapterKey"')) {
          const id = v.parse(
            v.picklist([rootId, companionId]),
            params.find((value) => value === rootId || value === companionId),
          );
          return {
            rows: [
              {
                ...observation(id),
                pointers: [null, null, null],
                rowFingerprint: restorationDigest(id),
              },
            ],
          };
        }
        if (query.includes("SELECT id::text AS id FROM case_law_decisions")) {
          return { rows: [{ id: companionId }] };
        }
        if (query.includes("SELECT fulltext FROM case_law_decisions")) {
          return { rows: [{ fulltext: "Opening ".repeat(100) }] };
        }
        throw new Error(`Unexpected plan statement: ${query}`);
      });
      try {
        const result = await work(scriptedProxyTransaction(database));
        batch.state = "committed";
        return result;
      } catch (error) {
        batch.state = "rolled-back";
        throw error;
      }
    },
  };
  spyOn(rootDb, "transaction").mockImplementation(pool.transaction);
  spyOn(rlsDb, "transaction").mockImplementation(pool.transaction);
  spyOn(rootDb, "execute").mockImplementation(
    asTestRaw<typeof rootDb.execute>(
      async (query: Parameters<Transaction["execute"]>[0]) =>
        await pool.transaction(async (tx) => await tx.execute(query)),
    ),
  );
  return { pool, batches };
};

const assertReadOnly = (batches: RecordedBatch[]) => {
  expect(batches.length).toBeGreaterThan(0);
  for (const batch of batches) {
    expect(batch.statements.at(0)).toContain(
      "set_config('transaction_read_only'",
    );
    expect(batch.statements.at(0)).toContain("transaction_timeout");
    expect(batch.parameters.at(0)).toEqual([
      "2000ms",
      "1000ms",
      "1000ms",
      "5000ms",
    ]);
    expect(
      batch.statements.filter(
        (statement) => statement === CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL,
      ),
    ).toHaveLength(1);
    expect(
      batch.statements.every(
        (statement) =>
          statement === CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL ||
          !/pg_(?:try_)?advisory|\b(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|COPY)\b/iu.test(
            statement,
          ),
      ),
    ).toBe(true);
  }
};

const withPlan = async <T>(
  work: (manifestPath: string, outputDirectory: string) => Promise<T>,
) => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "plan-statement-recorder-"),
  );
  try {
    const manifestPath = path.join(directory, "manifest.json");
    await writeFile(manifestPath, JSON.stringify([entry]));
    return await work(manifestPath, path.join(directory, "receipts"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("the real plan initialises posture, reads evidence and emits only short read-only transactions", async () => {
  const { batches } = transport();
  await withPlan(async (manifestPath, outputDirectory) => {
    const summary = await runRestorationPlan({
      manifestPath,
      outputDirectory,
      codeProvenance: { type: "source-files", digests: {} },
      createReader: async () =>
        restorationPlanReader(
          await openCaseLawReadOnlySession({
            reads: "interactive",
            brake: unbraked,
            boundedRead: READ_BUDGET,
          }),
        ),
    });
    expect(summary.outcomes).toEqual({ "requires-companion-body-review": 1 });
    expect(summary.readConsistency.type).toBe("schema-lane-per-transaction");
    expect(summary.readConsistency.ledgerObservation).toBe("unchanged");
    expect(summary.readConsistency.admission).toEqual({
      type: "nonblocking-try-with-retries",
      retryBudgetMs: 1000,
      hardWallClockDeadline: false,
      slowAttemptMayOutliveRetryBudget: true,
    });
    expect(summary.readConsistency.holderLimit).toEqual({
      perDecision: 32,
      basis: "provisional-unmeasured",
    });
    expect(summary.readConsistency.grantedReadTransactionUpperBound).toBe(109);
    const receipt = v.parse(
      v.object({
        readConsistency: v.object({
          type: v.literal("schema-lane-per-transaction"),
          schemaRevisionStart: v.object({ orderedLedgerSha256: v.string() }),
          schemaRevisionEnd: v.object({ orderedLedgerSha256: v.string() }),
        }),
      }),
      JSON.parse(
        await readFile(path.join(outputDirectory, `${rootId}.json`), "utf-8"),
      ),
    );
    expect(receipt.readConsistency.schemaRevisionStart).toEqual(
      receipt.readConsistency.schemaRevisionEnd,
    );
  });
  assertReadOnly(batches);
  expect(batches.every((batch) => batch.state === "committed")).toBe(true);
  const holderQueries = batches
    .flatMap((batch) =>
      batch.statements.map((statement, index) => ({
        statement,
        parameters: batch.parameters[index],
      })),
    )
    .filter(({ parameters }) => parameters?.includes("documentSupplements"));
  expect(holderQueries).toHaveLength(2);
  for (const query of holderQueries) {
    expect(query.statement).toMatch(/limit \$\d+/u);
    expect(query.parameters?.at(-1)).toBe(33);
  }
  const statements = batches.flatMap((batch) => batch.statements);
  expect(
    statements.some((statement) => statement.includes("pg_catalog.pg_roles")),
  ).toBe(true);
  expect(
    statements.filter((statement) =>
      statement.includes("drizzle.__drizzle_migrations"),
    ),
  ).toHaveLength(2);
  expect(
    statements.some((statement) => statement.includes("stella_ingestion")),
  ).toBe(true);
});

test("a posture probe failure unwinds the real initialisation before evidence or output", async () => {
  const probeFailure = new Error("posture probe unavailable");
  const { batches } = transport({ postureFailure: probeFailure });
  await withPlan(async (manifestPath, outputDirectory) => {
    const failure = await rejectionOf(
      runRestorationPlan({
        manifestPath,
        outputDirectory,
        codeProvenance: { type: "source-files", digests: {} },
        createReader: async () =>
          restorationPlanReader(
            await openCaseLawReadOnlySession({
              reads: "interactive",
              brake: unbraked,
              boundedRead: READ_BUDGET,
            }),
          ),
      }),
    );
    const causes: unknown[] = [];
    let cause: unknown = failure;
    for (let i = 0; i < 8 && cause instanceof Error; i += 1) {
      causes.push(cause);
      cause = cause.cause;
    }
    expect(causes).toContain(probeFailure);
    expect(await rejectionOf(lstat(outputDirectory))).toMatchObject({
      code: "ENOENT",
    });
  });
  assertReadOnly(batches);
  expect(batches).toHaveLength(1);
  expect(batches.at(0)?.state).toBe("rolled-back");
  expect(
    batches
      .flatMap((batch) => batch.statements)
      .some((statement) => statement.includes("case_law_decisions")),
  ).toBe(false);
});

test("a changed actual ledger refuses every collected proposal and records both versions", async () => {
  const { batches } = transport({ drift: true });
  await withPlan(async (manifestPath, outputDirectory) => {
    const summary = await runRestorationPlan({
      manifestPath,
      outputDirectory,
      codeProvenance: { type: "source-files", digests: {} },
      createReader: async () =>
        restorationPlanReader(
          await openCaseLawReadOnlySession({
            reads: "interactive",
            brake: unbraked,
            boundedRead: READ_BUDGET,
          }),
        ),
    });
    expect(summary.outcomes).toEqual({ "schema-drift": 1 });
    expect(summary.distinctAffectedPages).toBe(0);
    expect(summary.readConsistency.ledgerObservation).toBe("changed");
    expect(summary.readConsistency.schemaRevisionStart.rowCount).toBe(1);
    expect(summary.readConsistency.schemaRevisionEnd.rowCount).toBe(2);
    const receipt = v.parse(
      v.object({
        outcome: v.literal("schema-drift"),
        readConsistency: v.object({
          type: v.literal("schema-lane-per-transaction"),
          ledgerObservation: v.literal("changed"),
        }),
      }),
      JSON.parse(
        await readFile(path.join(outputDirectory, `${rootId}.json`), "utf-8"),
      ),
    );
    expect(receipt.outcome).toBe("schema-drift");
  });
  assertReadOnly(batches);
});

test("an empty migration ledger refuses the actual plan before creating receipts", async () => {
  const { batches } = transport({ emptyLedger: true });
  await withPlan(async (manifestPath, outputDirectory) => {
    const failure = await rejectionOf(
      runRestorationPlan({
        manifestPath,
        outputDirectory,
        codeProvenance: { type: "source-files", digests: {} },
        createReader: async () =>
          restorationPlanReader(
            await openCaseLawReadOnlySession({
              reads: "interactive",
              brake: unbraked,
              boundedRead: READ_BUDGET,
            }),
          ),
      }),
    );
    expect(failure).toMatchObject({ _tag: "RestorationPlanError" });
    expect(await rejectionOf(lstat(outputDirectory))).toMatchObject({
      code: "ENOENT",
    });
  });
  assertReadOnly(batches);
});

// Reference is the default door's initialization and composition before this
// change: posture probe, schema wrapper, ingestion role wrapper, READ ONLY.
const previousDefaultSession = async () => {
  await assertDatabaseLoginPosture(rootDb);
  return readOnlyHandles({
    rootDb: caseLawRootHandleUnderCorpusSchemaLane(rootDb),
    ingestionDb: createIngestionDb(rlsDb),
  });
};

test("the self-governed door preserves the old compiled statements and their order", async () => {
  const { batches } = transport();
  const exercise = async (
    session: Awaited<ReturnType<typeof openCaseLawReadOnlySession>>,
  ) => {
    await session.rootDb.execute("SELECT 1");
    await session.ingestionDb(async (tx) => await tx.execute("SELECT 2"));
  };
  await exercise(await previousDefaultSession());
  const reference = batches.map((batch) => ({
    ...batch,
    statements: [...batch.statements],
  }));
  batches.length = 0;
  await exercise(
    await openCaseLawReadOnlySession({
      reads: { listedFor: "src/scripts/link-source-twins.ts" },
    }),
  );
  expect(batches).toEqual(reference);
  expect(reference).toHaveLength(3);
  expect(reference[0]?.statements).toHaveLength(1);
  expect(reference[0]?.statements[0]).toContain("pg_catalog.pg_roles");
  expect(reference[1]?.statements).toEqual([
    CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL,
    "SET TRANSACTION READ ONLY",
    "SELECT 1",
  ]);
  expect(reference[2]?.statements[0]).toBe(
    CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL,
  );
  expect(reference[2]?.statements[1]).toContain("set_config('role'");
  expect(reference[2]?.statements.slice(2)).toEqual([
    "SET TRANSACTION READ ONLY",
    "SELECT 2",
  ]);
});

test("the real plan refuses a held schema lane after its bounded retry budget", async () => {
  const { batches } = transport({ laneGranted: false });
  await withPlan(async (manifestPath, outputDirectory) => {
    expect(
      await rejectionOf(
        runRestorationPlan({
          manifestPath,
          outputDirectory,
          codeProvenance: { type: "source-files", digests: {} },
          createReader: async () =>
            restorationPlanReader(
              await openCaseLawReadOnlySession({
                reads: "interactive",
                brake: unbraked,
                boundedRead: READ_BUDGET,
              }),
            ),
        }),
      ),
    ).toMatchObject({ _tag: "CorpusSchemaLaneUnavailableError" });
    expect(await rejectionOf(lstat(outputDirectory))).toMatchObject({
      code: "ENOENT",
    });
  });
  expect(batches.length).toBeGreaterThan(0);
  for (const batch of batches) {
    expect(batch.statements).toHaveLength(2);
  }
  assertReadOnly(batches);
});

test("a delayed admission attempt can outlive the retry budget without holding a granted lock", async () => {
  const clock = createTestClock();
  spyOn(performance, "now").mockImplementation(() => clock.monotonic());
  const { batches } = transport({
    laneGranted: false,
    beforeLaneTry: async () => await clock.advance(1500),
  });
  await withPlan(async (manifestPath, outputDirectory) => {
    expect(
      await rejectionOf(
        runRestorationPlan({
          manifestPath,
          outputDirectory,
          codeProvenance: { type: "source-files", digests: {} },
          createReader: async () =>
            restorationPlanReader(
              await openCaseLawReadOnlySession({
                reads: "interactive",
                brake: unbraked,
                boundedRead: READ_BUDGET,
              }),
            ),
        }),
      ),
    ).toMatchObject({
      _tag: "CorpusSchemaLaneUnavailableError",
      waitedMs: 1500,
    });
    expect(await rejectionOf(lstat(outputDirectory))).toMatchObject({
      code: "ENOENT",
    });
  });
  expect(clock.monotonic()).toBe(1500);
  expect(batches).toHaveLength(1);
  assertReadOnly(batches);
});
