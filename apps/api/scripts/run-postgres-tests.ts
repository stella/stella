import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  isSharedWorker,
  trackClones,
} from "@stll/scripts/src/shared-test-clones";

import { createSqlClient } from "../src/db/sql-client";
import { forceClosePool } from "../src/db/sql-close";
import { buildApiTestCommand } from "./api-test-command";
import {
  mergeJunitReports,
  missingBatchReport,
  planBatchReporterArguments,
} from "./junit-batch-report";
import { loadTestEnv } from "./load-test-env";
import { spawnPostgresTestProcess } from "./postgres-lock-diagnostics";
import {
  anyBootsPgliteTestDatabase,
  assertTemplateDatabaseTestsAreExclusive,
  classifyPostgresTestIsolation,
  EXCLUSIVE_SHARED_TABLE_DDL_TEST_PATHS,
  needsTemplateDatabase,
} from "./postgres-test-plan";
import { postgresTestSelectionFromEnv } from "./postgres-test-selection-env";
import {
  planPostgresTestShards,
  selectPostgresTestShard,
} from "./postgres-test-shards";
import {
  parsePostgresWorkerCount,
  runPostgresWorkers,
} from "./postgres-test-workers";
import { preparePostgresTests } from "./prepare-postgres-tests";
import { runGatedTests } from "./run-gated-tests";
import { parseApiTestShard } from "./test-file-shards";
import { API_TEST_PRELOADS } from "./test-preloads";
import { durationSeconds } from "./test-timings";

const shardValue = process.env["CI_POSTGRES_TEST_SHARD"];
const durationPath = process.env["POSTGRES_TEST_DURATIONS_FILE"];
const measured = durationPath
  ? Result.try(() =>
      durationSeconds(JSON.parse(readFileSync(durationPath, "utf-8"))),
    )
  : undefined;
if (measured === undefined || measured.isErr()) {
  console.log(
    "::notice::Postgres duration cache unavailable; using conservative estimates",
  );
}
const durations = measured?.unwrapOr({}) ?? {};

loadTestEnv(path.resolve(import.meta.dir, "../.env.test"));
const parsedWorkers = parsePostgresWorkerCount(Bun.argv.slice(2));
let isolation: Awaited<ReturnType<typeof classifyPostgresTestIsolation>>;

const withMigratedTemplate = async (
  testPaths: readonly string[],
  run: () => Promise<number>,
): Promise<number> => {
  if (!needsTemplateDatabase(testPaths)) {
    return await run();
  }

  const databaseUrl = process.env["DATABASE_URL"];
  if (databaseUrl === undefined) {
    panic("DATABASE_URL required for migrated template selection");
  }
  const sourceUrl = new URL(databaseUrl);
  const sourceDatabase = decodeURIComponent(sourceUrl.pathname.slice(1));
  if (sourceDatabase.length === 0) {
    panic("DATABASE_URL must name the migrated database");
  }
  // The worker runner keeps this migrated source idle and connects tests
  // only to worker clones. Repair scratch databases must use the same source,
  // never the worker database whose setup has already opened connections.
  process.env["STELLA_TEST_TEMPLATE_DATABASE"] = sourceDatabase;
  try {
    return await run();
  } finally {
    delete process.env["STELLA_TEST_TEMPLATE_DATABASE"];
  }
};

const apiPackageRoot = path.resolve(import.meta.dir, "..");
// Mirrors PGLITE_TEST_SNAPSHOT_ENV in src/tests/pglite-test-db.ts; a literal
// keeps the runner from importing the whole API schema graph.
const PGLITE_TEST_SNAPSHOT_ENV = "PGLITE_TEST_SNAPSHOT";

/**
 * Some gated suites also use the PGlite fixtures. Without a snapshot, each one
 * builds the whole PGlite schema in-process inside its setup hook, alongside
 * the other workers, and a loaded runner can stretch that past the hook
 * timeout. Build it once here so every worker boots PGlite from the dump, as
 * the PGlite runner's batches do.
 */
const preparePgliteSnapshot = async (
  files: readonly string[],
  directory: string,
): Promise<{ exitCode: number; environment: Record<string, string> }> => {
  const inherited = process.env[PGLITE_TEST_SNAPSHOT_ENV];
  if (
    (inherited !== undefined && inherited.length > 0) ||
    !(await anyBootsPgliteTestDatabase(apiPackageRoot, files))
  ) {
    return { exitCode: 0, environment: {} };
  }
  const snapshotPath = path.join(directory, "pglite-test-snapshot.tar");
  console.log("Building the PGlite test-database snapshot ...");
  const builder = Bun.spawn({
    cmd: [
      process.execPath,
      path.join(import.meta.dir, "build-pglite-snapshot.ts"),
      snapshotPath,
    ],
    cwd: apiPackageRoot,
    env: process.env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await builder.exited;
  if (exitCode !== 0) {
    console.error(`PGlite snapshot build failed with exit code ${exitCode}.`);
    return { exitCode, environment: {} };
  }
  return {
    exitCode,
    environment: { [PGLITE_TEST_SNAPSHOT_ENV]: snapshotPath },
  };
};

process.exitCode = await runGatedTests({
  script: "test:postgres",
  preload: "postgres",
  selection: postgresTestSelectionFromEnv(
    process.env["CI_POSTGRES_TEST_SELECTION_ENCODED"],
  ),
  exclusiveTestPaths: EXCLUSIVE_SHARED_TABLE_DDL_TEST_PATHS,
  runnerArguments: parsedWorkers.arguments,
  spawnTestProcess: spawnPostgresTestProcess,
  prepare: async () => {
    await preparePostgresTests({ childEnvironment: {} });
  },
  validateTestPlan: async (apiRoot, files) => {
    assertTemplateDatabaseTestsAreExclusive();
    isolation = await classifyPostgresTestIsolation(apiRoot, files);
    const shard = parseApiTestShard(shardValue);
    if (shard !== null) {
      planPostgresTestShards({ files, durations, count: shard.count });
    }
  },
  shardTestFiles: shardValue
    ? (files) => selectPostgresTestShard({ files, durations, shardValue })
    : undefined,
  withTestRun: withMigratedTemplate,
  runTestFiles: async ({
    bunArguments,
    files,
    gate,
    gateValue,
    network,
    preload,
  }) => {
    const databaseUrl = process.env["DATABASE_URL"] ?? "";
    const templateUrl = new URL(databaseUrl);
    const adminUrl = new URL(templateUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.searchParams.set(
      "application_name",
      `stella-postgres-runner-${process.pid}`,
    );
    const sql = createSqlClient({ url: adminUrl.toString(), max: 1 });
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "stella-postgres-junit-"),
    );
    const reporterPlan = planBatchReporterArguments(
      bunArguments,
      files.length,
      temporaryDirectory,
    );
    // A separate pool keeps a lost cleanup connection out of the test admin path.
    const registry = isSharedWorker(templateUrl)
      ? createSqlClient({
          url: adminUrl.toString(),
          max: 1,
          connectionTimeout: 5,
        })
      : undefined;
    let invocation = 0;
    try {
      const pgliteSnapshot = await preparePgliteSnapshot(
        files,
        temporaryDirectory,
      );
      if (pgliteSnapshot.exitCode !== 0) {
        return pgliteSnapshot.exitCode;
      }
      const registration = registry
        ? await Result.tryPromise(async () =>
            trackClones(
              await registry.reserve(),
              templateUrl.pathname.slice(1),
            ),
          )
        : undefined;
      if (registration?.isErr()) {
        console.warn(
          "Shared clone tracking unavailable. Only normal runner cleanup applies.",
        );
      }
      const onClone = registration?.unwrapOr(undefined);
      const status = await runPostgresWorkers({
        ...(onClone ? { onClone } : {}),
        files,
        durations,
        ...isolation,
        workers: parsedWorkers.workers,
        databaseUrl,
        admin: {
          query: async (query, parameters = []) =>
            sql.unsafe(query, [...parameters]),
          close: async () => {
            await sql.close();
          },
        },
        runWorker: ({ files: workerFiles, databaseUrl: workerUrl }) => {
          const reporterArguments =
            reporterPlan.argumentsByBatch.at(invocation++) ?? [];
          return spawnPostgresTestProcess({
            cmd: buildApiTestCommand({
              bunExecutable: process.execPath,
              bunRuntimeArguments: [],
              network,
              testArguments: [
                "--max-concurrency=1",
                "--preload",
                API_TEST_PRELOADS.environment,
                ...(preload ? ["--preload", API_TEST_PRELOADS[preload]] : []),
                ...reporterArguments,
              ],
              testFiles: workerFiles,
            }),
            cwd: apiPackageRoot,
            env: {
              ...process.env,
              ...pgliteSnapshot.environment,
              [gate]: gateValue,
              DATABASE_URL: workerUrl,
              // Clones read the immutable template, not an active test database.
              STELLA_POSTGRES_TEST_TEMPLATE_URL: databaseUrl,
            },
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          });
        },
      });
      let missingReport = false;
      if (reporterPlan.type === "file") {
        const reports = await Promise.all(
          reporterPlan.batchOutfiles
            .slice(0, invocation)
            .map(async (source) => {
              const report = Bun.file(source);
              if (await report.exists()) {
                return { source, xml: await report.text(), missing: false };
              }
              return {
                source,
                xml: missingBatchReport(source),
                missing: true,
              };
            }),
        );
        missingReport = reports.some(({ missing }) => missing);
        await Bun.write(
          path.resolve(import.meta.dir, "..", reporterPlan.requestedOutfile),
          mergeJunitReports(reports),
        );
      }
      // A batch without a report failed even if its process exited cleanly.
      return status === 0 && missingReport ? 1 : status;
    } finally {
      if (registry) {
        const closed = await Result.tryPromise(async () =>
          forceClosePool(registry),
        );
        if (closed.isErr()) {
          console.warn(
            "Shared clone tracking connection did not close cleanly.",
          );
        }
      }
      await sql.close();
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  },
});
