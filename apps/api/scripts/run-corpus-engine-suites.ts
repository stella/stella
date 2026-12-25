import { panic, Result, TaggedError } from "better-result";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { printError } from "@stll/errors";
import { childExitStatus } from "@stll/scripts/src/child-exit-status";

import packageJson from "../package.json" with { type: "json" };
import { CORPUS_INDEX_CONFIG_VERSION } from "../src/lib/legal-search/corpus-index-config";
import {
  QUICKWIT_V09_RUNTIME,
  QUICKWIT_V093_RUNTIME,
} from "../src/lib/legal-search/corpus-index-engine-version";
import { apiTestNetwork } from "../src/tests/test-network-policy";
import { buildApiTestCommand } from "./api-test-command";
import {
  dockerContainerName,
  dockerImageRef,
  dockerVolumeName,
} from "./lib/docker-volume-name";
import { discoverGatedTestFiles } from "./run-gated-tests";
import { TEST_BATCH_KIND } from "./test-batch-plan";
import { runInLanes } from "./test-lanes";
import { API_TEST_PRELOADS } from "./test-preloads";

const corpusRunner = packageJson.ciGateTestRunners["test:corpus"];
export const CORPUS_ENGINE_GATE = corpusRunner.gate;
const TEMPLATE_CONTAINER = "corpus-engine";
// A suite mostly waits: the engine polls for deletes about once a minute, so
// more lanes than cores shorten the run instead of slowing each suite down.
export const ENGINE_TEST_LANES = 6;
/** PGlite keeps more than one core busy and takes the most memory of a run. */
export const ENGINE_HEAVY_LIMIT = 2;
const COMMAND_TIMEOUT_MS = 90_000;
const ENGINE_STARTUP_TIMEOUT_MS = 60_000;
const SUITE_TIMEOUT_MS = 40 * 60_000;

/** Where a suite's engine node keeps its metastore. */
export const CORPUS_ENGINE_METASTORE = {
  /** The node's own file-backed metastore, in its data volume. */
  file: "file",
  /**
   * A Postgres metastore in a container of its own beside the node, on a
   * network the two share. The suite reaches it on loopback, and can run more
   * engine processes in the node's container against the same metastore.
   */
  postgres: "postgres",
} as const;

type CorpusEngineMetastore =
  (typeof CORPUS_ENGINE_METASTORE)[keyof typeof CORPUS_ENGINE_METASTORE];

/** The engine builds suites run against, by what the runtime constants name. */
export const CORPUS_ENGINE_RUNTIMES = {
  v09: QUICKWIT_V09_RUNTIME,
  v093: QUICKWIT_V093_RUNTIME,
} as const;

type CorpusEngineBuild = keyof typeof CORPUS_ENGINE_RUNTIMES;

/** The build every suite runs against unless it lists its own. */
const DEFAULT_ENGINE_BUILD = "v093" satisfies CorpusEngineBuild;

/** The builds that take over one index from each other, in order. */
type CorpusEngineStages = readonly [CorpusEngineBuild, ...CorpusEngineBuild[]];

type CorpusEngineTestSuite = {
  file: string;
  /** Measured on CI, per run; the longest run starts first. */
  seconds: number;
  /** Heavy when the run builds a PGlite schema of its own. */
  kind?: typeof TEST_BATCH_KIND.heavyDb;
} & (
  | {
      metastore: CorpusEngineMetastore;
      /** One run per build, each with an engine of its own. */
      builds?: readonly CorpusEngineBuild[];
      handover?: undefined;
    }
  | {
      metastore: typeof CORPUS_ENGINE_METASTORE.postgres;
      builds?: undefined;
      /**
       * One run that passes a single metastore and data volume from build to
       * build. The file runs once per stage, in a process of its own, and
       * learns which from `STELLA_CORPUS_ENGINE_TEST_STAGE`.
       */
      handover: CorpusEngineStages;
    }
);

// Every file owns its engine, index storage and process.
export const CORPUS_ENGINE_TEST_SUITES = [
  {
    file: "src/lib/legal-search/corpus-index-split-pruning.contract.test.ts",
    seconds: 116,
    metastore: CORPUS_ENGINE_METASTORE.file,
    builds: ["v09", "v093"],
  },
  {
    file: "src/lib/legal-search/corpus-index-engine-handover.contract.test.ts",
    seconds: 120,
    metastore: CORPUS_ENGINE_METASTORE.postgres,
    handover: ["v09", "v093", "v09"],
  },
  {
    file: "src/lib/legal-search/corpus-index-config-attestation.contract.test.ts",
    seconds: 79,
    metastore: CORPUS_ENGINE_METASTORE.postgres,
    handover: ["v09", "v093"],
  },
  {
    file: "src/lib/legal-search/corpus-index-replacement-gap.contract.test.ts",
    seconds: 92,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-projection-late-publication-ranked.contract.test.ts",
    seconds: 101,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-projection-late-publication-named.contract.test.ts",
    seconds: 101,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-delete-survivor.contract.test.ts",
    seconds: 221,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-append-beside-committed-delete.contract.test.ts",
    seconds: 145,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-offline-indexer.contract.test.ts",
    seconds: 121,
    metastore: CORPUS_ENGINE_METASTORE.postgres,
  },
  {
    file: "src/lib/legal-search/corpus-index-projection-offline-build.contract.test.ts",
    seconds: 17,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.postgres,
  },
  {
    file: "src/lib/legal-search/legislation-index.contract.test.ts",
    seconds: 47,
    metastore: CORPUS_ENGINE_METASTORE.file,
    builds: ["v09", "v093"],
  },
  {
    file: "src/handlers/legislation/search-relaxed.contract.test.ts",
    seconds: 20,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/handlers/legislation/statute-recall.contract.test.ts",
    seconds: 37,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
    builds: ["v09", "v093"],
  },
  {
    file: "src/handlers/case-law/decisions/search-applied-copy.contract.test.ts",
    seconds: 18,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-scored-scan.contract.test.ts",
    seconds: 69,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-query-features.contract.test.ts",
    seconds: 8,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-projection-refused-persisted.contract.test.ts",
    seconds: 87,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-ingest-refusal.contract.test.ts",
    seconds: 18,
    metastore: CORPUS_ENGINE_METASTORE.file,
    // The refusal text it binds is read from whichever build answers.
    builds: ["v09", "v093"],
  },
  {
    file: "src/lib/legal-search/corpus-index-projection-queued-append.contract.test.ts",
    seconds: 85,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-index-incarnation.contract.test.ts",
    seconds: 4,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/lib/legal-search/corpus-ranked-decision-query.contract.test.ts",
    seconds: 7,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/handlers/case-law/decisions/search-ranked.contract.test.ts",
    seconds: 16,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/handlers/case-law/decisions/search-diacritics.contract.test.ts",
    seconds: 16,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
  {
    file: "src/handlers/case-law/decisions/search-provision-key.contract.test.ts",
    seconds: 12,
    kind: TEST_BATCH_KIND.heavyDb,
    metastore: CORPUS_ENGINE_METASTORE.file,
  },
] as const satisfies readonly CorpusEngineTestSuite[];

export const CORPUS_ENGINE_TEST_FILES = CORPUS_ENGINE_TEST_SUITES.map(
  ({ file }) => file,
);

export const assertCorpusEngineTestCoverage = async (apiRoot: string) => {
  const discovered = await discoverGatedTestFiles({
    apiRoot,
    gate: CORPUS_ENGINE_GATE,
    testFileGlob: corpusRunner.testFileGlob,
  });
  const listed = new Set<string>(CORPUS_ENGINE_TEST_FILES);
  const missing = discovered.filter((file) => !listed.has(file));
  const stale = CORPUS_ENGINE_TEST_FILES.filter(
    (file) => !discovered.includes(file),
  );
  if (missing.length > 0 || stale.length > 0) {
    panic(
      `Corpus engine suite coverage drift: unlisted=${missing.join(", ")}; stale=${stale.join(", ")}`,
    );
  }
};

type PlannedEngine =
  | { type: typeof CORPUS_ENGINE_METASTORE.file; dataVolume: string }
  | {
      type: typeof CORPUS_ENGINE_METASTORE.postgres;
      network: string;
      metastoreContainerName: string;
      /** Holds the data of a node that hands over to the next stage's. */
      dataVolume: string | null;
    };

// The Postgres topology mounts a named volume only for a handover. Otherwise
// the node's data directory stays in its container's writable layer and the
// metastore's in an anonymous volume, both removed with their containers.
const plannedEngine = (
  { metastore, handover }: CorpusEngineTestSuite,
  containerName: string,
): PlannedEngine => {
  switch (metastore) {
    case CORPUS_ENGINE_METASTORE.file:
      return { type: metastore, dataVolume: `${containerName}-data` };
    case CORPUS_ENGINE_METASTORE.postgres:
      return {
        type: metastore,
        network: `${containerName}-net`,
        metastoreContainerName: `${containerName}-metastore`,
        dataVolume: handover === undefined ? null : `${containerName}-data`,
      };
    default:
      metastore satisfies never;
      return panic(`Unhandled corpus engine metastore: ${String(metastore)}`);
  }
};

type PlanCorpusEngineSuitesOptions = {
  outputRoot: string;
  runId: string;
};

export const planCorpusEngineSuites = ({
  outputRoot,
  runId,
}: PlanCorpusEngineSuitesOptions) =>
  CORPUS_ENGINE_TEST_SUITES.flatMap((suite: CorpusEngineTestSuite) =>
    stagesOf(suite).map((stages) => ({ suite, stages })),
  )
    .toSorted((left, right) => right.suite.seconds - left.suite.seconds)
    .map(({ suite, stages }, index) => {
      const containerName = `corpus-suite-${runId}-${index}`;
      const outputDir = path.join(outputRoot, containerName);
      const engines = stages
        .map((build) => CORPUS_ENGINE_RUNTIMES[build].version)
        .join(" to ");
      return {
        file: suite.file,
        seconds: suite.seconds,
        stages,
        label:
          stages.length === 1 && stages[0] === DEFAULT_ENGINE_BUILD
            ? suite.file
            : `${suite.file} [engine ${engines}]`,
        kind: suite.kind ?? TEST_BATCH_KIND.regular,
        containerName,
        outputDir,
        engine: plannedEngine(suite, containerName),
      };
    });

/** The stages of each run a suite gets: one build, or a handover of several. */
const stagesOf = (suite: CorpusEngineTestSuite): CorpusEngineStages[] =>
  suite.handover === undefined
    ? (suite.builds ?? [DEFAULT_ENGINE_BUILD]).map((build) => [build] as const)
    : [suite.handover];

export const corpusSuiteReportPath = (
  { outputDir }: Pick<CorpusEngineSuite, "outputDir">,
  stage: number,
): string =>
  path.join(outputDir, stage === 0 ? "tests.xml" : `tests-${stage}.xml`);

type CorpusEngineSuite = ReturnType<typeof planCorpusEngineSuites>[number];

type SuiteTermination = {
  exitCode: number | null;
  signalCode?: string | number | null;
};

type RunCorpusEngineSuitesOptions = {
  suites: readonly CorpusEngineSuite[];
  execute: (suite: CorpusEngineSuite) => Promise<SuiteTermination>;
  signal: AbortSignal;
  report: (message: string) => void;
};

export const runCorpusEngineSuites = async ({
  suites,
  execute,
  signal,
  report,
}: RunCorpusEngineSuitesOptions) => {
  const outcomes = await runInLanes({
    batches: suites,
    lanes: ENGINE_TEST_LANES,
    heavyLimit: ENGINE_HEAVY_LIMIT,
    failurePolicy: "complete",
    signal,
    runBatch: async (suite) => {
      const started = performance.now();
      const result = await Result.tryPromise(async () => await execute(suite));
      const exitCode = result.isErr() ? 1 : childExitStatus(result.value);
      const detail = result.isErr()
        ? result.error.message
        : `exit=${String(result.value.exitCode)}, signal=${String(result.value.signalCode ?? "none")}`;
      report(
        `${exitCode === 0 ? "PASS" : "FAIL"} ${suite.label}: ${((performance.now() - started) / 1000).toFixed(1)}s (${detail})`,
      );
      return exitCode;
    },
  });
  const failed = outcomes.filter(({ exitCode }) => exitCode !== 0);
  for (const { batch, exitCode } of failed) {
    report(
      `Failed corpus engine suite: ${batch.label}${exitCode === null ? " (interrupted before starting)" : ""}`,
    );
  }
  return { outcomes, exitCode: signal.aborted || failed.length > 0 ? 1 : 0 };
};

// Preserve the workflow's execution guard, including malformed/missing reports.
export const CORPUS_ENGINE_REPORT_CHECK = `import sys, xml.etree.ElementTree as E
r = E.parse(sys.argv[1]).getroot()
n = len(list(r.iter("testcase")))
assert n > 0 and not any(list(r.iter(t)) for t in ("skipped", "failure", "error")) and not any(int(e.get(k, "0")) for e in r.iter() for k in ("skipped", "disabled", "failures", "errors")), "Engine tests must execute without skips or failures"
print(f"Executed {n} engine tests")`;

class CorpusSuiteCommandError extends TaggedError("CorpusSuiteCommandError")<{
  message: string;
}> {}

type CommandOptions = {
  command: string[];
  cwd: string;
  signal?: AbortSignal;
  output?: number;
  environment?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

const runCommand = async ({
  command,
  cwd,
  signal,
  output,
  environment = process.env,
  timeoutMs = COMMAND_TIMEOUT_MS,
}: CommandOptions) => {
  signal?.throwIfAborted();
  const child = Bun.spawn({
    cmd: command,
    cwd,
    env: environment,
    ...(signal === undefined ? {} : { signal }),
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    stdin: "ignore",
    stdout: output ?? "pipe",
    stderr: output ?? "inherit",
  });
  const [stdout] = await Promise.all([
    typeof child.stdout === "number" ? "" : new Response(child.stdout).text(),
    child.exited,
  ]);
  if (childExitStatus(child) !== 0) {
    throw new CorpusSuiteCommandError({
      message: `${String(command.at(0))} failed: exit=${String(child.exitCode)}, signal=${String(child.signalCode)}`,
    });
  }
  return stdout.trim();
};

type CorpusEngineReadinessOptions = {
  apiRoot: string;
  endpoint: string;
  signal: AbortSignal;
  run?: (options: CommandOptions) => Promise<string>;
};

export const waitForCorpusEngineReadiness = async ({
  apiRoot,
  endpoint,
  signal,
  run = runCommand,
}: CorpusEngineReadinessOptions) => {
  const deadline = performance.now() + ENGINE_STARTUP_TIMEOUT_MS;
  const command = async (args: string[]) => {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) {
      throw new CorpusSuiteCommandError({
        message: "Corpus engine startup deadline exceeded",
      });
    }
    return await run({
      command: args,
      cwd: apiRoot,
      signal,
      timeoutMs: remainingMs,
    });
  };
  const retry = [
    "--retry",
    "30",
    "--retry-connrefused",
    "--retry-all-errors",
    "--retry-delay",
    "1",
  ];
  await command([
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    ...retry,
    "--max-time",
    "2",
    `${endpoint}/health/readyz`,
  ]);
  // readyz precedes control-plane ingestion-pool registration. Admit a write
  // in an owned disposable index before any contract-test writes execute.
  const indexId = `corpus_suite_readiness_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  await command([
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    "--request",
    "POST",
    "--header",
    "content-type: application/json",
    "--data-binary",
    JSON.stringify({
      version: CORPUS_INDEX_CONFIG_VERSION,
      index_id: indexId,
      doc_mapping: { field_mappings: [{ name: "probe", type: "text" }] },
    }),
    `${endpoint}/api/v1/indexes`,
  ]);
  await command([
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    ...retry,
    "--request",
    "POST",
    "--header",
    "content-type: application/x-ndjson",
    "--data-binary",
    '{"probe":"ready"}\n',
    `${endpoint}/api/v1/${indexId}/ingest?commit=force`,
  ]);
  await command([
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    "--request",
    "DELETE",
    `${endpoint}/api/v1/indexes/${indexId}`,
  ]);
};

const METASTORE_DATABASE = "metastore";

const loopbackBinding = (binding: string, what: string) => {
  if (/^127\.0\.0\.1:\d+$/u.exec(binding) === null) {
    panic(`Unexpected ${what} port binding: ${binding}`);
  }
  return binding;
};

/** In CI, images are pre-pulled; locally a developer run may pull. */
export const corpusDockerPullPolicy = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): "never" | "missing" => (environment["CI"] === "true" ? "never" : "missing");

type StartCorpusMetastoreOptions = {
  apiRoot: string;
  metastoreImage: string;
  pullPolicy: "never" | "missing";
  signal: AbortSignal;
  suite: CorpusEngineSuite;
  run: (options: CommandOptions) => Promise<string>;
};

/**
 * A node merges only the splits written under its own id, and a container's
 * default is its own host name, so one id spans the stages.
 */
const HANDOVER_NODE_ID = "corpus-suite-node";
/** How long a node is given to stop before it is killed. */
const HANDOVER_STOP_SECONDS = 60;

/** What the suite's test process learns about its engine, beside the endpoint. */
type EngineTestEnvironment = {
  STELLA_CORPUS_ENGINE_TEST_CONTAINER: string | undefined;
  STELLA_CORPUS_METASTORE_TEST_URL: string | undefined;
};

/** Everything of a suite's engine that outlives one node of it. */
const startCorpusMetastore = async ({
  apiRoot,
  metastoreImage,
  pullPolicy,
  signal,
  suite,
  run,
}: StartCorpusMetastoreOptions): Promise<EngineTestEnvironment> => {
  const command = async (args: string[]) =>
    await run({ command: args, cwd: apiRoot, signal });
  const { engine } = suite;
  switch (engine.type) {
    case CORPUS_ENGINE_METASTORE.file:
      await command([
        "docker",
        "volume",
        "create",
        dockerVolumeName(engine.dataVolume),
      ]);
      return {
        STELLA_CORPUS_ENGINE_TEST_CONTAINER: undefined,
        STELLA_CORPUS_METASTORE_TEST_URL: undefined,
      };
    case CORPUS_ENGINE_METASTORE.postgres: {
      await command(["docker", "network", "create", engine.network]);
      if (engine.dataVolume !== null) {
        await command([
          "docker",
          "volume",
          "create",
          dockerVolumeName(engine.dataVolume),
        ]);
      }
      await command([
        "docker",
        "run",
        "--pull",
        pullPolicy,
        "--detach",
        "--name",
        dockerContainerName(engine.metastoreContainerName),
        "--network",
        engine.network,
        "--env",
        "POSTGRES_HOST_AUTH_METHOD=trust",
        "--env",
        `POSTGRES_DB=${METASTORE_DATABASE}`,
        "--publish",
        "127.0.0.1::5432",
        dockerImageRef(metastoreImage),
      ]);
      // The image's first start serves only its socket while it initializes,
      // so a TCP probe holds until the database the node connects to exists.
      await run({
        command: [
          "docker",
          "exec",
          engine.metastoreContainerName,
          "sh",
          "-c",
          `until pg_isready --quiet --host 127.0.0.1 --username postgres --dbname ${METASTORE_DATABASE}; do sleep 0.2; done`,
        ],
        cwd: apiRoot,
        signal,
        timeoutMs: ENGINE_STARTUP_TIMEOUT_MS,
      });
      const metastore = loopbackBinding(
        await command([
          "docker",
          "port",
          engine.metastoreContainerName,
          "5432/tcp",
        ]),
        "metastore",
      );
      return {
        STELLA_CORPUS_ENGINE_TEST_CONTAINER: suite.containerName,
        STELLA_CORPUS_METASTORE_TEST_URL: `postgres://postgres@${metastore}/${METASTORE_DATABASE}`,
      };
    }
    default:
      engine satisfies never;
      return panic(`Unhandled corpus engine: ${String(engine)}`);
  }
};

/**
 * The command that starts a suite's node. Each form is written out whole: the
 * host mount guard accepts only run options it can read from the command.
 */
const corpusEngineNodeCommand = (
  { containerName, engine }: CorpusEngineSuite,
  image: string,
  pullPolicy: "never" | "missing",
): string[] => {
  switch (engine.type) {
    case CORPUS_ENGINE_METASTORE.file:
      return [
        "docker",
        "run",
        "--pull",
        pullPolicy,
        "--detach",
        "--name",
        dockerContainerName(containerName),
        "--publish",
        "127.0.0.1::7280",
        "--mount",
        `type=volume,source=${dockerVolumeName(engine.dataVolume)},target=/quickwit/qwdata`,
        dockerImageRef(image),
        "run",
      ];
    case CORPUS_ENGINE_METASTORE.postgres: {
      const metastoreUri = `QW_METASTORE_URI=postgres://postgres@${engine.metastoreContainerName}:5432/${METASTORE_DATABASE}`;
      return engine.dataVolume === null
        ? [
            "docker",
            "run",
            "--pull",
            pullPolicy,
            "--detach",
            "--name",
            dockerContainerName(containerName),
            "--publish",
            "127.0.0.1::7280",
            "--network",
            engine.network,
            "--env",
            metastoreUri,
            dockerImageRef(image),
            "run",
          ]
        : [
            "docker",
            "run",
            "--pull",
            pullPolicy,
            "--detach",
            "--name",
            dockerContainerName(containerName),
            "--publish",
            "127.0.0.1::7280",
            "--network",
            engine.network,
            "--env",
            metastoreUri,
            "--env",
            `QW_NODE_ID=${HANDOVER_NODE_ID}`,
            "--mount",
            `type=volume,source=${dockerVolumeName(engine.dataVolume)},target=/quickwit/qwdata`,
            dockerImageRef(image),
            "run",
          ];
    }
    default:
      engine satisfies never;
      return panic(`Unhandled corpus engine: ${String(engine)}`);
  }
};

/** Every command that removes what a suite started, in order. */
const corpusEngineTeardown = (suite: CorpusEngineSuite): string[][] => {
  const removeNode = [
    "docker",
    "rm",
    "--force",
    "--volumes",
    suite.containerName,
  ];
  const { engine } = suite;
  switch (engine.type) {
    case CORPUS_ENGINE_METASTORE.file:
      return [removeNode, ["docker", "volume", "rm", engine.dataVolume]];
    case CORPUS_ENGINE_METASTORE.postgres:
      return [
        removeNode,
        ["docker", "rm", "--force", "--volumes", engine.metastoreContainerName],
        ["docker", "network", "rm", engine.network],
        ...(engine.dataVolume === null
          ? []
          : [["docker", "volume", "rm", engine.dataVolume]]),
      ];
    default:
      engine satisfies never;
      return panic(`Unhandled corpus engine: ${String(engine)}`);
  }
};

type ExecuteCorpusSuiteOptions = {
  apiRoot: string;
  images: Record<CorpusEngineBuild, string>;
  /** Postgres image for a suite whose engine keeps its metastore there. */
  metastoreImage: string;
  pullPolicy?: "never" | "missing";
  signal: AbortSignal;
  suite: CorpusEngineSuite;
  run?: (options: CommandOptions) => Promise<string>;
};

type RunCorpusSuiteStageOptions = {
  apiRoot: string;
  build: CorpusEngineBuild;
  image: string;
  pullPolicy: "never" | "missing";
  stage: number;
  signal: AbortSignal;
  suite: CorpusEngineSuite;
  run: (options: CommandOptions) => Promise<string>;
  environment: NodeJS.ProcessEnv;
  log: number;
};

const engineVersionSchema = v.object({
  build: v.object({ commit_hash: v.string() }),
});

/**
 * The node is the build its run is planned and labelled as. The images reach
 * the runner by two routes, and one build under both names would pass every
 * suite that compares them.
 */
export const assertCorpusEngineBuild = (
  version: string,
  build: CorpusEngineBuild,
): void => {
  const { commit_hash: commit } = v.parse(
    v.pipe(v.string(), v.parseJson(), engineVersionSchema),
    version,
  ).build;
  const expected = CORPUS_ENGINE_RUNTIMES[build].commit;
  if (commit !== expected) {
    throw new CorpusSuiteCommandError({
      message: `Engine ${build} runs commit ${commit}, expected ${expected}`,
    });
  }
};

/** Start one build's node over the suite's storage and run the file on it. */
const runCorpusSuiteStage = async ({
  apiRoot,
  build,
  image,
  pullPolicy,
  stage,
  signal,
  suite,
  run,
  environment,
  log,
}: RunCorpusSuiteStageOptions): Promise<void> => {
  const command = async (args: string[]) =>
    await run({ command: args, cwd: apiRoot, signal });
  await command(corpusEngineNodeCommand(suite, image, pullPolicy));
  const binding = loopbackBinding(
    await command(["docker", "port", suite.containerName, "7280/tcp"]),
    "corpus engine",
  );
  const endpoint = `http://${binding}`;
  await waitForCorpusEngineReadiness({ apiRoot, endpoint, signal, run });
  assertCorpusEngineBuild(
    await command([
      "curl",
      "--fail",
      "--silent",
      "--show-error",
      "--max-time",
      "10",
      `${endpoint}/api/v1/version`,
    ]),
    build,
  );
  const reportPath = corpusSuiteReportPath(suite, stage);
  await run({
    command: buildApiTestCommand({
      bunExecutable: process.execPath,
      bunRuntimeArguments: [],
      network: apiTestNetwork(corpusRunner.network),
      testArguments: [
        "--preload",
        API_TEST_PRELOADS.environment,
        "--preload",
        API_TEST_PRELOADS.corpusEngineEnvironment,
        "--reporter=junit",
        `--reporter-outfile=${reportPath}`,
      ],
      testFiles: [suite.file],
    }),
    cwd: apiRoot,
    environment: {
      ...environment,
      STELLA_CORPUS_ENGINE_TEST_ENDPOINT: endpoint,
      STELLA_CORPUS_ENGINE_TEST_STAGE:
        suite.stages.length === 1 ? undefined : String(stage),
    },
    signal,
    output: log,
    timeoutMs: SUITE_TIMEOUT_MS,
  });
  await run({
    command: ["python3", "-c", CORPUS_ENGINE_REPORT_CHECK, reportPath],
    cwd: apiRoot,
    signal,
    output: log,
  });
  if (stage === suite.stages.length - 1) {
    return;
  }
  // Stopped before the next build starts: two nodes never share the storage.
  await command([
    "docker",
    "stop",
    "--time",
    String(HANDOVER_STOP_SECONDS),
    suite.containerName,
  ]);
  await run({
    command: ["docker", "logs", suite.containerName],
    cwd: apiRoot,
    signal,
    output: log,
  });
  await command(["docker", "rm", "--volumes", suite.containerName]);
};

export const executeCorpusSuite = async ({
  apiRoot,
  images,
  metastoreImage,
  pullPolicy = corpusDockerPullPolicy(),
  signal,
  suite,
  run = runCommand,
}: ExecuteCorpusSuiteOptions): Promise<SuiteTermination> => {
  mkdirSync(suite.outputDir, { recursive: true });
  const temporaryDir = path.join(suite.outputDir, "tmp");
  mkdirSync(temporaryDir);
  const logPath = path.join(suite.outputDir, "suite.log");
  const log = openSync(logPath, "w");
  const result = await Result.tryPromise(async () => {
    const engineEnvironment = await startCorpusMetastore({
      apiRoot,
      metastoreImage,
      pullPolicy,
      signal,
      suite,
      run,
    });
    const environment = {
      ...process.env,
      [CORPUS_ENGINE_GATE]: corpusRunner.gateValue,
      STELLA_RUN_POSTGRES_TESTS: undefined,
      ...engineEnvironment,
      // Mirrors PGLITE_FULL_BUILD in src/tests/pglite-direct-snapshot.ts: each
      // suite builds its own schema and shares no snapshot.
      PGLITE_TEST_SNAPSHOT: "full-build",
      TMPDIR: temporaryDir,
    };
    for (const [stage, build] of suite.stages.entries()) {
      // Sequential by construction: each stage reads what the one before wrote.
      await runCorpusSuiteStage({
        apiRoot,
        build,
        image: images[build],
        pullPolicy,
        stage,
        signal,
        suite,
        run,
        environment,
        log,
      });
    }
  });
  // Cleanup is not tied to the cancelled signal: every owned container is reaped.
  const diagnostics = await Result.tryPromise(
    async () =>
      await run({
        command: ["docker", "logs", suite.containerName],
        cwd: apiRoot,
        output: log,
      }),
  );
  const teardownStep = async (teardownCommand: string[]) =>
    await Result.tryPromise(
      async () =>
        await run({ command: teardownCommand, cwd: apiRoot, output: log }),
    );
  // Every step runs even when an earlier one failed.
  const teardown: Awaited<ReturnType<typeof teardownStep>>[] = [];
  for (const teardownCommand of corpusEngineTeardown(suite)) {
    teardown.push(await teardownStep(teardownCommand));
  }
  closeSync(log);
  process.stdout.write(
    `\n##[group]${suite.label}\n${readFileSync(logPath, "utf-8")}\n##[endgroup]\n`,
  );
  // Retain reports/logs, but do not accumulate engine indexes after teardown.
  if (teardown.at(0)?.isOk() === true) {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
  const errors = [
    result.match({ ok: () => [], err: ({ message }) => [message] }),
    diagnostics.match({ ok: () => [], err: ({ message }) => [message] }),
    ...teardown.map((step) =>
      step.match({ ok: () => [], err: ({ message }) => [message] }),
    ),
  ].flat();
  if (errors.length > 0) {
    throw new CorpusSuiteCommandError({ message: errors.join("; ") });
  }
  return { exitCode: 0 };
};

if (import.meta.main) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const apiRoot = path.resolve(import.meta.dir, "..");
    await assertCorpusEngineTestCoverage(apiRoot);
    // The workflow owns the pinned image; inspect its immutable local ID.
    const templateImage = await runCommand({
      command: [
        "docker",
        "inspect",
        "--format",
        "{{.Image}}",
        TEMPLATE_CONTAINER,
      ],
      cwd: apiRoot,
      signal: abort.signal,
    });
    const images = {
      v093: templateImage,
      v09:
        process.env["STELLA_CORPUS_ENGINE_V09_IMAGE"] ??
        panic(
          `STELLA_CORPUS_ENGINE_V09_IMAGE names the pulled ${QUICKWIT_V09_RUNTIME.image}`,
        ),
    } as const satisfies Record<CorpusEngineBuild, string>;
    // The workflow passes the Postgres image its service container already pulled.
    const metastoreImage =
      process.env["STELLA_CORPUS_METASTORE_IMAGE"] ??
      panic("STELLA_CORPUS_METASTORE_IMAGE names the metastore image");
    const suites = planCorpusEngineSuites({
      outputRoot: path.join(apiRoot, ".cache/corpus-engine-suites"),
      runId: Bun.randomUUIDv7(),
    });
    const result = await runCorpusEngineSuites({
      suites,
      signal: abort.signal,
      report: (message) => {
        process.stdout.write(`${message}\n`);
      },
      execute: async (suite) =>
        await executeCorpusSuite({
          apiRoot,
          images,
          metastoreImage,
          signal: abort.signal,
          suite,
        }),
    });
    process.exitCode = result.exitCode;
  } catch (error) {
    printError(error);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
