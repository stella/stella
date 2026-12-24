import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { childExitStatus } from "@stll/scripts/src/child-exit-status";

import packageJson from "../package.json" with { type: "json" };
import {
  type ApiTestNetwork,
  apiTestNetwork,
} from "../src/tests/test-network-policy";
import { buildApiTestCommand } from "./api-test-command";
import { discoverGatedTestFiles } from "./gated-test-files";
import { parseGatedTestSelection } from "./gated-test-selection";
import {
  mergeJunitReports,
  planBatchReporterArguments,
} from "./junit-batch-report";
import { isolateSharedTableDdlTests } from "./postgres-test-plan";
import {
  normalizeAbsoluteTestPatterns,
  partitionRunnerArguments,
  selectTestPaths,
} from "./test-path-filters";
import { API_TEST_PRELOADS, type ApiTestPreload } from "./test-preloads";

export { discoverGatedTestFiles } from "./gated-test-files";

type GatedTestScript = keyof typeof packageJson.ciGateTestRunners;

type RunGatedTestsOptions = {
  script: GatedTestScript;
  preload?: ApiTestPreload | undefined;
  selection?: string | undefined;
  exclusiveTestPaths?: ReadonlySet<string> | undefined;
  spawnTestProcess?: RunTestBatchesOptions["spawn"];
  runnerArguments?: readonly string[] | undefined;
  runTestFiles?:
    | ((options: {
        bunArguments: readonly string[];
        files: readonly string[];
        gate: string;
        gateValue: string;
        network: ApiTestNetwork;
        preload?: ApiTestPreload | undefined;
      }) => Promise<number>)
    | undefined;
  shardTestFiles?:
    ((testFiles: readonly string[]) => readonly string[]) | undefined;
  validateTestPlan?:
    | ((apiRoot: string, testPaths: readonly string[]) => Promise<void>)
    | undefined;
  withTestRun?:
    | ((
        testPaths: readonly string[],
        run: () => Promise<number>,
      ) => Promise<number>)
    | undefined;
  prepare?: (() => Promise<void>) | undefined;
};

const apiRoot = path.resolve(import.meta.dir, "..");

type RunTestBatchesOptions = {
  batches: readonly (readonly string[])[];
  bunArguments: readonly string[];
  cwd: string;
  gate: string;
  gateValue: string;
  network: ApiTestNetwork;
  preload?: ApiTestPreload | undefined;
  spawn?: (options: {
    cmd: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    stdin: "inherit";
    stdout: "inherit";
    stderr: "inherit";
  }) => {
    exited: Promise<number>;
    exitCode: number | null;
    signalCode: string | number | null;
  };
};

export const runTestBatches = async ({
  batches,
  bunArguments,
  cwd,
  gate,
  gateValue,
  network,
  preload,
  spawn = (options) => Bun.spawn(options),
}: RunTestBatchesOptions): Promise<number> => {
  const hasReporterOutfile = bunArguments.some(
    (argument) =>
      argument === "--reporter-outfile" ||
      argument.startsWith("--reporter-outfile="),
  );
  const temporaryDirectory = hasReporterOutfile
    ? await mkdtemp(path.join(os.tmpdir(), "stella-junit-"))
    : "";
  const reporterPlan = planBatchReporterArguments(
    bunArguments,
    batches.length,
    temporaryDirectory,
  );
  let firstFailure = 0;

  try {
    for (const [index, testBatch] of batches.entries()) {
      const testProcess = spawn({
        cmd: buildApiTestCommand({
          bunExecutable: process.execPath,
          bunRuntimeArguments: [],
          network,
          testArguments: [
            // Keep suites isolated from one another's connection pools. Tests
            // that exercise concurrency still do so internally, without
            // runner-load races.
            "--max-concurrency=1",
            "--preload",
            API_TEST_PRELOADS.environment,
            ...(preload ? ["--preload", API_TEST_PRELOADS[preload]] : []),
            ...(reporterPlan.argumentsByBatch.at(index) ?? []),
          ],
          testFiles: testBatch,
        }),
        cwd,
        env: { ...process.env, [gate]: gateValue },
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      await testProcess.exited;
      const status = childExitStatus(testProcess);
      if (firstFailure === 0 && status !== 0) {
        firstFailure = status;
      }
    }

    if (reporterPlan.type === "file") {
      const reports = await Promise.all(
        reporterPlan.batchOutfiles.map(async (batchOutfile) => ({
          source: batchOutfile,
          xml: await Bun.file(batchOutfile).text(),
        })),
      );
      // The test processes resolved a relative outfile against their cwd.
      await Bun.write(
        path.resolve(cwd, reporterPlan.requestedOutfile),
        mergeJunitReports(reports),
      );
    }
    return firstFailure;
  } finally {
    if (temporaryDirectory !== "") {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
};

/**
 * Runs every test file that declares the script's gate, with the gate set.
 * Discovery reads the same `ciGateTestRunners` declaration the CI coverage
 * guard reads, so a gated suite cannot be left out of its runner. The same
 * declaration names the service connection variables the suites read: the
 * run fails fast without them instead of waiting on a service that is not
 * there, and the guard requires every workflow step that runs the script to
 * set them. It also says what the suites may connect to (`network`).
 */
export const runGatedTests = async ({
  script,
  preload,
  selection,
  exclusiveTestPaths = new Set(),
  spawnTestProcess,
  runnerArguments = Bun.argv.slice(2),
  runTestFiles,
  validateTestPlan,
  prepare,
  shardTestFiles,
  withTestRun,
}: RunGatedTestsOptions): Promise<number> => {
  const runner = packageJson.ciGateTestRunners[script];
  const requiredEnv: readonly string[] = runner.requiredEnv;
  const missing = requiredEnv.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`${missing.join(", ")} required for ${script}.`);
    return 1;
  }

  const discoveredGatedFiles = await discoverGatedTestFiles({
    apiRoot,
    gate: runner.gate,
    testFileGlob: runner.testFileGlob,
  });

  const plan = parseGatedTestSelection(selection, discoveredGatedFiles);
  if (plan.mode === "none") {
    console.log(`No affected ${runner.gate} test files.`);
    return 0;
  }
  const plannedFiles =
    plan.mode === "selected" ? plan.files : discoveredGatedFiles;
  await validateTestPlan?.(apiRoot, discoveredGatedFiles);

  const { bunArguments, patterns } = partitionRunnerArguments(runnerArguments);
  const selectedPaths = selectTestPaths(
    plannedFiles,
    normalizeAbsoluteTestPatterns(patterns, apiRoot),
  );
  const matchingFiles = plannedFiles.filter(
    (testFile) => selectedPaths === null || selectedPaths.has(testFile),
  );

  if (matchingFiles.length === 0) {
    console.error(
      `No test files declaring ${runner.gate} matched the selection.`,
    );
    return 1;
  }

  const testFiles = shardTestFiles?.(matchingFiles) ?? matchingFiles;
  if (testFiles.length === 0) {
    console.log(
      `Empty ${runner.gate} shard; other shards cover this selection.`,
    );
    return 0;
  }

  await prepare?.();

  // The same derived sources the package `test` script generates first: the
  // suites import the capability runtime, which is never committed.
  for (const { generator, cwd } of [
    {
      generator: "codegen:runtime",
      cwd: path.resolve(apiRoot, "../../packages/cli"),
    },
    { generator: "generate:capability-runtime", cwd: apiRoot },
  ]) {
    const generationProcess = Bun.spawn({
      cmd: [process.execPath, "run", generator],
      cwd,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    await generationProcess.exited;
    const generationStatus = childExitStatus(generationProcess);
    if (generationStatus !== 0) {
      return generationStatus;
    }
  }

  const network = apiTestNetwork(runner.network);
  const run = async () => {
    if (runTestFiles !== undefined) {
      return await runTestFiles({
        bunArguments,
        files: testFiles,
        gate: runner.gate,
        gateValue: runner.gateValue,
        network,
        preload,
      });
    }
    const batches = isolateSharedTableDdlTests(testFiles, exclusiveTestPaths);
    console.log(
      `Running ${String(testFiles.length)} ${runner.gate} test files in ${String(batches.length)} process batches.`,
    );
    return await runTestBatches({
      batches,
      bunArguments,
      cwd: apiRoot,
      gate: runner.gate,
      gateValue: runner.gateValue,
      network,
      ...(spawnTestProcess === undefined ? {} : { spawn: spawnTestProcess }),
      preload,
    });
  };
  return withTestRun === undefined
    ? await run()
    : await withTestRun(testFiles, run);
};
