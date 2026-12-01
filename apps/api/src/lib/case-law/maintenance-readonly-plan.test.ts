import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { Transaction } from "@/api/db/root";
import { restorationPlanReader } from "@/api/handlers/case-law/decision-body-restoration-read";
import { openCaseLawNonCoordinatingReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { runRestorationPlan } from "@/api/scripts/decision-body-restoration-output";
import { restorationDigest } from "@/api/scripts/decision-body-restoration-plan";
import {
  companionId,
  entry,
  observation,
  rootId,
} from "@/api/tests/fixtures/decision-body-restoration";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type RecordedBatch = {
  statements: string[];
  state: "open" | "committed" | "rolled-back";
};

const transport = ({
  postureFailure,
  drift = false,
  emptyLedger = false,
}: { postureFailure?: Error; drift?: boolean; emptyLedger?: boolean } = {}) => {
  const batches: RecordedBatch[] = [];
  let ledgerReads = 0;
  const pool = {
    transaction: async <T>(
      work: (tx: Transaction) => Promise<T>,
    ): Promise<T> => {
      const batch: RecordedBatch = { statements: [], state: "open" };
      batches.push(batch);
      // Actual Drizzle query compilation and row mapping; only SQL transport
      // is substituted. No session, posture, reader or planner is mocked.
      const database = drizzle(async (query, params, method) => {
        batch.statements.push(query);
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
        const result = await work(asTestRaw<Transaction>(database));
        batch.state = "committed";
        return result;
      } catch (error) {
        batch.state = "rolled-back";
        throw error;
      }
    },
  };
  return { pool, batches };
};

const assertReadOnly = (batches: RecordedBatch[]) => {
  expect(batches.length).toBeGreaterThan(0);
  for (const batch of batches) {
    expect(batch.statements.at(0)).toBe("SET TRANSACTION READ ONLY");
    expect(
      batch.statements.every(
        (statement) =>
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
  const { pool, batches } = transport();
  await withPlan(async (manifestPath, outputDirectory) => {
    const summary = await runRestorationPlan({
      manifestPath,
      outputDirectory,
      sourceDigests: {},
      createReader: async () =>
        restorationPlanReader(
          await openCaseLawNonCoordinatingReadOnlySession({
            rawPools: { root: pool, ingestion: pool },
          }),
        ),
    });
    expect(summary.outcomes).toEqual({ "requires-companion-body-review": 1 });
    expect(summary.readConsistency.type).toBe("not-migration-consistent");
    expect(summary.readConsistency.ledgerObservation).toBe("unchanged");
    const receipt = v.parse(
      v.object({
        readConsistency: v.object({
          type: v.literal("not-migration-consistent"),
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
  const { pool, batches } = transport({ postureFailure: probeFailure });
  await withPlan(async (manifestPath, outputDirectory) => {
    const failure = await rejectionOf(
      runRestorationPlan({
        manifestPath,
        outputDirectory,
        sourceDigests: {},
        createReader: async () =>
          restorationPlanReader(
            await openCaseLawNonCoordinatingReadOnlySession({
              rawPools: { root: pool, ingestion: pool },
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
  const { pool, batches } = transport({ drift: true });
  await withPlan(async (manifestPath, outputDirectory) => {
    const summary = await runRestorationPlan({
      manifestPath,
      outputDirectory,
      sourceDigests: {},
      createReader: async () =>
        restorationPlanReader(
          await openCaseLawNonCoordinatingReadOnlySession({
            rawPools: { root: pool, ingestion: pool },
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
          type: v.literal("not-migration-consistent"),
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
  const { pool, batches } = transport({ emptyLedger: true });
  await withPlan(async (manifestPath, outputDirectory) => {
    const failure = await rejectionOf(
      runRestorationPlan({
        manifestPath,
        outputDirectory,
        sourceDigests: {},
        createReader: async () =>
          restorationPlanReader(
            await openCaseLawNonCoordinatingReadOnlySession({
              rawPools: { root: pool, ingestion: pool },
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
