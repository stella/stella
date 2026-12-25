import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  assertCorpusEngineBuild,
  assertCorpusEngineTestCoverage,
  CORPUS_ENGINE_GATE,
  CORPUS_ENGINE_METASTORE,
  CORPUS_ENGINE_REPORT_CHECK,
  CORPUS_ENGINE_RUNTIMES,
  CORPUS_ENGINE_TEST_FILES,
  CORPUS_ENGINE_TEST_SUITES,
  corpusDockerPullPolicy,
  corpusSuiteReportPath,
  ENGINE_TEST_LANES,
  executeCorpusSuite,
  planCorpusEngineSuites,
  runCorpusEngineSuites,
  waitForCorpusEngineReadiness,
} from "./run-corpus-engine-suites";
import { TEST_BATCH_KIND } from "./test-batch-plan";

const apiRoot = path.resolve(import.meta.dir, "..");
const IMAGES = { v09: "engine-image-v09", v093: "engine-image" } as const;
const versionOf = (build: keyof typeof CORPUS_ENGINE_RUNTIMES) =>
  JSON.stringify({
    build: { commit_hash: CORPUS_ENGINE_RUNTIMES[build].commit },
  });
const suites = () =>
  planCorpusEngineSuites({
    outputRoot: "/tmp/corpus-runner-test",
    runId: "unit",
  });

test("corpusDockerPullPolicy forbids pulls only when CI is true", () => {
  expect(corpusDockerPullPolicy({ CI: "true" })).toBe("never");
  expect(corpusDockerPullPolicy({ CI: "false" })).toBe("missing");
  expect(corpusDockerPullPolicy({ CI: "" })).toBe("missing");
  expect(corpusDockerPullPolicy({})).toBe("missing");
});

type SuiteCommand = Parameters<
  NonNullable<Parameters<typeof executeCorpusSuite>[0]["run"]>
>[0];

type PlannedSuite = ReturnType<typeof planCorpusEngineSuites>[number];

/** Answers as Docker and the node each stage started would. */
const engineAnswers = ({ stages }: PlannedSuite) => {
  let started = 0;
  return ({ command }: SuiteCommand): string => {
    if (command.at(1) === "port") {
      return command.at(3) === "5432/tcp"
        ? "127.0.0.1:15432"
        : "127.0.0.1:12345";
    }
    if (command.at(-1)?.endsWith("/api/v1/version") !== true) {
      return "";
    }
    const build = stages.at(started);
    started += 1;
    if (build === undefined) {
      throw new TypeError("more nodes were started than the suite has stages");
    }
    return versionOf(build);
  };
};

const fileEngine = ({ engine }: PlannedSuite) => {
  if (engine.type !== CORPUS_ENGINE_METASTORE.file) {
    throw new TypeError("fixture suite has no file metastore");
  }
  return engine;
};

const plannedSuite = (
  outputRoot: string,
  metastore: PlannedSuite["engine"]["type"],
) => {
  const suite = planCorpusEngineSuites({ outputRoot, runId: metastore }).find(
    ({ engine, stages }) => engine.type === metastore && stages.length === 1,
  );
  if (suite === undefined) {
    throw new TypeError(`no ${metastore} metastore suite is planned`);
  }
  return suite;
};

test("suite execution mounts isolated daemon-owned data and passes isolated endpoint and temporary storage", async () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "corpus-lifecycle-"));
  const commands: SuiteCommand[] = [];
  try {
    const planned = planCorpusEngineSuites({
      outputRoot: fixture,
      runId: "lifecycle",
    })
      .filter(({ engine }) => engine.type === CORPUS_ENGINE_METASTORE.file)
      .slice(0, 2);
    expect(planned).toHaveLength(2);
    for (const suite of planned) {
      const { dataVolume } = fileEngine(suite);
      const answer = engineAnswers(suite);
      const result = await executeCorpusSuite({
        apiRoot,
        images: IMAGES,
        metastoreImage: "metastore-image",
        pullPolicy: "never",
        signal: new AbortController().signal,
        suite,
        run: async (options) => {
          commands.push(options);
          return answer(options);
        },
      });
      expect(result.exitCode).toBe(0);
      const dockerRuns = commands.filter(
        ({ command }) => command.at(0) === "docker" && command.at(1) === "run",
      );
      expect(dockerRuns.length).toBeGreaterThan(0);
      for (const { command } of dockerRuns) {
        const pullIndex = command.indexOf("--pull");
        expect(pullIndex).toBeGreaterThan(1);
        expect(command.at(pullIndex + 1)).toBe("never");
      }
      expect(
        commands.some(
          ({ command }) =>
            command.includes(suite.containerName) &&
            command.includes(
              `type=volume,source=${dataVolume},target=/quickwit/qwdata`,
            ),
        ),
      ).toBe(true);
      expect(
        commands.some(({ command }) =>
          command.some((argument) => argument.startsWith("type=bind,")),
        ),
      ).toBe(false);
      expect(
        commands.some(
          ({ command }) =>
            command.at(1) === "volume" &&
            command.at(2) === "create" &&
            command.includes(dataVolume),
        ),
      ).toBe(true);
      expect(
        commands.some(
          ({ command }) =>
            command.at(1) === "volume" &&
            command.at(2) === "rm" &&
            command.includes(dataVolume),
        ),
      ).toBe(true);
      // Two builds of one file run the same file: its report tells them apart.
      const isTestRun = ({ command }: SuiteCommand) =>
        command.includes(suite.file) &&
        command.includes(
          `--reporter-outfile=${corpusSuiteReportPath(suite, 0)}`,
        );
      const child = commands.find(isTestRun);
      expect(child?.environment?.["STELLA_CORPUS_ENGINE_TEST_ENDPOINT"]).toBe(
        "http://127.0.0.1:12345",
      );
      expect(child?.environment?.["TMPDIR"]).toBe(
        path.join(suite.outputDir, "tmp"),
      );
      expect(child?.environment?.["STELLA_RUN_POSTGRES_TESTS"]).toBeUndefined();
      expect(child?.environment?.["PGLITE_TEST_SNAPSHOT"]).toBe("full-build");
      expect(
        child?.environment?.["STELLA_CORPUS_ENGINE_TEST_CONTAINER"],
      ).toBeUndefined();
      expect(
        child?.environment?.["STELLA_CORPUS_METASTORE_TEST_URL"],
      ).toBeUndefined();
      const admission = commands.findIndex(({ command }) =>
        command.some((argument) => argument.endsWith("/ingest?commit=force")),
      );
      const execution = commands.findIndex(isTestRun);
      expect(admission).toBeGreaterThanOrEqual(0);
      expect(admission).toBeLessThan(execution);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test.each([
  "volume-create",
  "test",
  "readiness",
  "cleanup",
  "volume-cleanup",
] as const)(
  "%s failure remains visible while teardown runs outside cancellation",
  async (failure) => {
    const fixture = mkdtempSync(path.join(tmpdir(), "corpus-lifecycle-"));
    const abort = new AbortController();
    const commands: SuiteCommand[] = [];
    try {
      const suite = planCorpusEngineSuites({
        outputRoot: fixture,
        runId: "failure",
      }).at(0);
      if (suite === undefined) {
        throw new TypeError("fixture suite is missing");
      }
      const answer = engineAnswers(suite);
      const error = await rejectionOf(
        executeCorpusSuite({
          apiRoot,
          images: IMAGES,
          metastoreImage: "metastore-image",
          signal: abort.signal,
          suite,
          run: async (options) => {
            commands.push(options);
            const failingCommand = {
              "volume-create":
                options.command.at(1) === "volume" &&
                options.command.at(2) === "create",
              "volume-cleanup":
                options.command.at(1) === "volume" &&
                options.command.at(2) === "rm",
              test: options.command.includes(suite.file),
              readiness: options.command.at(0) === "curl",
              cleanup: options.command.at(1) === "rm",
            };
            const fails = failingCommand[failure];
            if (fails) {
              abort.abort();
              throw new TypeError(`${failure} fixture failure`);
            }
            return answer(options);
          },
        }),
      );
      expect(error).toMatchObject({
        message: expect.stringContaining(`${failure} fixture failure`),
      });
      expect(abort.signal.aborted).toBe(true);
      const volumeCleanup = commands.find(
        ({ command }) => command.at(1) === "volume" && command.at(2) === "rm",
      );
      expect(volumeCleanup?.command).toContain(fileEngine(suite).dataVolume);
      expect(volumeCleanup?.signal).toBeUndefined();
      for (const operation of ["logs", "rm"]) {
        const cleanup = commands.find(
          ({ command }) => command.at(1) === operation,
        );
        expect(cleanup?.command).toContain(suite.containerName);
        expect(cleanup?.signal).toBeUndefined();
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);

test("successful suites return zero and report every suite's elapsed time", async () => {
  const messages: string[] = [];
  const result = await runCorpusEngineSuites({
    suites: suites(),
    execute: async () => ({ exitCode: 0 }),
    signal: new AbortController().signal,
    report: (message) => {
      messages.push(message);
    },
  });
  expect(result.exitCode).toBe(0);
  expect(result.outcomes).toHaveLength(suites().length);
  for (const { label } of suites()) {
    expect(
      messages.some(
        (message) =>
          message.startsWith(`PASS ${label}:`) && /\d+\.\d+s/u.test(message),
      ),
    ).toBe(true);
  }
});

test("all files run within the lane limit and every failure is named", async () => {
  const planned = suites();
  const started: string[] = [];
  const messages: string[] = [];
  let active = 0;
  let peak = 0;
  let release = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const running = runCorpusEngineSuites({
    suites: planned,
    execute: async ({ file }) => {
      started.push(file);
      active += 1;
      peak = Math.max(peak, active);
      await barrier;
      active -= 1;
      return {
        exitCode:
          file === planned.at(0)?.file || file === planned.at(-1)?.file ? 2 : 0,
      };
    },
    signal: new AbortController().signal,
    report: (message) => {
      messages.push(message);
    },
  });
  expect(active).toBe(ENGINE_TEST_LANES);
  release();
  const result = await running;
  expect(peak).toBe(ENGINE_TEST_LANES);
  expect(started.toSorted()).toEqual(
    planned.map(({ file }) => file).toSorted(),
  );
  expect(result.exitCode).toBe(1);
  for (const { file } of planned.filter(
    (_, index) => index === 0 || index === planned.length - 1,
  )) {
    expect(
      messages.some(
        (message) => message === `Failed corpus engine suite: ${file}`,
      ),
    ).toBe(true);
  }
});

test("the longest measured run starts first", () => {
  const seconds = suites().map((suite) => suite.seconds);
  expect(seconds).toEqual(seconds.toSorted((left, right) => right - left));
});

test("exactly the suites that build a PGlite schema are heavy", async () => {
  const testHelper = /from "@\/api\/(?<path>tests\/helpers\/[^"]+)"/gu;
  const buildsSchema = async (file: string): Promise<boolean> => {
    const source = await Bun.file(path.join(apiRoot, file)).text();
    const helpers = await Promise.all(
      [...source.matchAll(testHelper)].map(
        async ({ groups }) =>
          await Bun.file(
            path.join(apiRoot, "src", `${groups?.["path"] ?? ""}.ts`),
          ).text(),
      ),
    );
    return [source, ...helpers].some((text) =>
      text.includes("@/api/tests/pglite-test-db"),
    );
  };
  const planned = suites();
  const built = await Promise.all(
    planned.map(async ({ file }) => await buildsSchema(file)),
  );
  expect(
    planned
      .filter(({ kind }) => kind === TEST_BATCH_KIND.heavyDb)
      .map(({ label }) => label),
  ).toEqual(
    planned.filter((_, index) => built[index]).map(({ label }) => label),
  );
});

test("a suite that lists engine builds gets one run of its own per build", () => {
  const planned = suites();
  expect(new Set(planned.map(({ file }) => file))).toEqual(
    new Set(CORPUS_ENGINE_TEST_FILES),
  );
  for (const { file, builds } of CORPUS_ENGINE_TEST_SUITES.filter(
    (suite) => "builds" in suite,
  )) {
    const runs = planned.filter((suite) => suite.file === file);
    expect(runs.map(({ stages }) => stages)).toEqual(
      builds.map((build) => [build]),
    );
    expect(new Set(runs.map(({ label }) => label)).size).toBe(builds.length);
  }
});

test("the engine builds differ in commit and image", () => {
  const runtimes = Object.values(CORPUS_ENGINE_RUNTIMES);
  for (const field of ["commit", "image"] as const) {
    expect(new Set(runtimes.map((runtime) => runtime[field])).size).toBe(
      runtimes.length,
    );
  }
});

test("a run fails before its tests when the node is another build than planned", async () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "corpus-build-"));
  try {
    const suite = plannedSuite(fixture, CORPUS_ENGINE_METASTORE.file);
    const [build] = suite.stages;
    expect(() =>
      assertCorpusEngineBuild(versionOf(build), build),
    ).not.toThrow();
    const other = build === "v09" ? "v093" : "v09";
    const commands: SuiteCommand[] = [];
    const answer = engineAnswers({ ...suite, stages: [other] });
    const error = await rejectionOf(
      executeCorpusSuite({
        apiRoot,
        images: IMAGES,
        metastoreImage: "metastore-image",
        signal: new AbortController().signal,
        suite,
        run: async (options) => {
          commands.push(options);
          return answer(options);
        },
      }),
    );
    expect(error).toMatchObject({
      message: expect.stringContaining(
        `Engine ${build} runs commit ${CORPUS_ENGINE_RUNTIMES[other].commit}`,
      ),
    });
    expect(commands.some(({ command }) => command.includes(suite.file))).toBe(
      false,
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("a genuinely signalled Bun child fails even when its exit code is null", async () => {
  const messages: string[] = [];
  const result = await runCorpusEngineSuites({
    suites: suites().slice(0, 1),
    execute: async () => {
      const child = Bun.spawn(
        [process.execPath, "--eval", "process.kill(process.pid, 'SIGTERM')"],
        { stdout: "ignore", stderr: "ignore" },
      );
      await child.exited;
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBe("SIGTERM");
      return { exitCode: child.exitCode, signalCode: child.signalCode };
    },
    signal: new AbortController().signal,
    report: (message) => {
      messages.push(message);
    },
  });
  expect(result.exitCode).toBe(1);
  expect(messages.join("\n")).toContain("signal=SIGTERM");
});

test("executor rejection is reported and does not omit other suites", async () => {
  const messages: string[] = [];
  const result = await runCorpusEngineSuites({
    suites: suites(),
    execute: async () => {
      throw new TypeError("fixture execution failed");
    },
    signal: new AbortController().signal,
    report: (message) => {
      messages.push(message);
    },
  });
  expect(result.exitCode).toBe(1);
  expect(result.outcomes).toHaveLength(suites().length);
  expect(
    messages.filter((message) => message.includes("fixture execution failed")),
  ).toHaveLength(suites().length);
});

test("cancellation stops pending launches and records interrupted files", async () => {
  const abort = new AbortController();
  const started: string[] = [];
  const result = await runCorpusEngineSuites({
    suites: suites(),
    execute: async ({ file }) => {
      started.push(file);
      abort.abort();
      return { exitCode: 0 };
    },
    signal: abort.signal,
    report: () => {},
  });
  expect(result.exitCode).toBe(1);
  expect(started).toHaveLength(1);
  expect(
    result.outcomes.filter(({ exitCode }) => exitCode === null),
  ).toHaveLength(suites().length - 1);
});

test("each suite and each run own distinct output, data, report and container names", () => {
  const planned = [
    ...suites(),
    ...planCorpusEngineSuites({
      outputRoot: "/tmp/corpus-runner-test",
      runId: "another",
    }),
  ];
  for (const field of ["outputDir", "containerName"] as const) {
    expect(new Set(planned.map((suite) => suite[field])).size).toBe(
      planned.length,
    );
  }
  const engineResources = planned.flatMap(({ engine }) => {
    switch (engine.type) {
      case CORPUS_ENGINE_METASTORE.file:
        return [engine.dataVolume];
      case CORPUS_ENGINE_METASTORE.postgres:
        return [
          engine.network,
          engine.metastoreContainerName,
          ...(engine.dataVolume === null ? [] : [engine.dataVolume]),
        ];
      default:
        engine satisfies never;
        throw new TypeError("unhandled engine");
    }
  });
  expect(new Set(engineResources).size).toBe(engineResources.length);
});

describe("a suite whose engine keeps its metastore in Postgres", () => {
  const execute = async (
    fixture: string,
    fail: (command: readonly string[]) => boolean = () => false,
  ) => {
    const suite = plannedSuite(fixture, CORPUS_ENGINE_METASTORE.postgres);
    const answer = engineAnswers(suite);
    const commands: SuiteCommand[] = [];
    const outcome = await Result.tryPromise(
      async () =>
        await executeCorpusSuite({
          apiRoot,
          images: IMAGES,
          metastoreImage: "metastore-image",
          signal: new AbortController().signal,
          suite,
          run: async (options) => {
            commands.push(options);
            if (fail(options.command)) {
              throw new TypeError("fixture failure");
            }
            return answer(options);
          },
        }),
    );
    if (suite.engine.type !== CORPUS_ENGINE_METASTORE.postgres) {
      throw new TypeError("fixture suite has no Postgres metastore");
    }
    return { suite, engine: suite.engine, commands, outcome };
  };

  test("starts the metastore on the suite's own network before the node, mounts nothing, and names both to the test process", async () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "corpus-postgres-"));
    try {
      const { suite, engine, commands, outcome } = await execute(fixture);
      expect(outcome.isOk()).toBe(true);
      const index = (predicate: (command: readonly string[]) => boolean) =>
        commands.findIndex(({ command }) => predicate(command));
      const network = index(
        (command) =>
          command.at(1) === "network" &&
          command.at(2) === "create" &&
          command.includes(engine.network),
      );
      const metastore = index(
        (command) =>
          command.at(1) === "run" &&
          command.includes(engine.metastoreContainerName) &&
          command.includes("metastore-image") &&
          command.includes(engine.network),
      );
      const ready = index(
        (command) =>
          command.at(1) === "exec" &&
          command.includes(engine.metastoreContainerName) &&
          command.some((argument) => argument.includes("pg_isready")),
      );
      const node = index(
        (command) =>
          command.at(1) === "run" &&
          command.includes(suite.containerName) &&
          command.includes("engine-image") &&
          command.includes(engine.network) &&
          command.includes(
            `QW_METASTORE_URI=postgres://postgres@${engine.metastoreContainerName}:5432/metastore`,
          ),
      );
      expect([network, metastore, ready, node].every((at) => at >= 0)).toBe(
        true,
      );
      expect(network).toBeLessThan(metastore);
      expect(metastore).toBeLessThan(ready);
      expect(ready).toBeLessThan(node);
      expect(
        commands.some(
          ({ command }) =>
            command.includes("--mount") || command.at(1) === "volume",
        ),
      ).toBe(false);
      const child = commands.find(({ command }) =>
        command.includes(suite.file),
      );
      expect(child?.environment?.["STELLA_CORPUS_ENGINE_TEST_ENDPOINT"]).toBe(
        "http://127.0.0.1:12345",
      );
      expect(child?.environment?.["STELLA_CORPUS_ENGINE_TEST_CONTAINER"]).toBe(
        suite.containerName,
      );
      expect(child?.environment?.["STELLA_CORPUS_METASTORE_TEST_URL"]).toBe(
        "postgres://postgres@127.0.0.1:15432/metastore",
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("removes the node, the metastore and the network even when readiness fails", async () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "corpus-postgres-"));
    try {
      const { suite, engine, commands, outcome } = await execute(
        fixture,
        (command) => command.at(0) === "curl",
      );
      expect(outcome.isErr()).toBe(true);
      const teardown = commands
        .filter(
          ({ command }) =>
            command.at(1) === "rm" ||
            (command.at(1) === "network" && command.at(2) === "rm"),
        )
        .map(({ command, signal }) => ({ command, signal }));
      expect(teardown).toEqual([
        {
          command: [
            "docker",
            "rm",
            "--force",
            "--volumes",
            suite.containerName,
          ],
          signal: undefined,
        },
        {
          command: [
            "docker",
            "rm",
            "--force",
            "--volumes",
            engine.metastoreContainerName,
          ],
          signal: undefined,
        },
        {
          command: ["docker", "network", "rm", engine.network],
          signal: undefined,
        },
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

test("the index configurations are attested on every engine build in use", () => {
  const stages = planCorpusEngineSuites({
    outputRoot: "unused",
    runId: "attestation",
  }).flatMap((suite) =>
    suite.file.endsWith("corpus-index-config-attestation.contract.test.ts")
      ? suite.stages
      : [],
  );
  expect(new Set<string>(stages)).toEqual(
    new Set(Object.keys(CORPUS_ENGINE_RUNTIMES)),
  );
});

test("a handover passes one metastore and one data volume from build to build, each in a test process of its own", async () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "corpus-handover-"));
  const commands: SuiteCommand[] = [];
  try {
    const suite = planCorpusEngineSuites({
      outputRoot: fixture,
      runId: "handover",
    }).find(({ stages }) => stages.length > 1);
    if (
      suite === undefined ||
      suite.engine.type !== CORPUS_ENGINE_METASTORE.postgres ||
      suite.engine.dataVolume === null
    ) {
      throw new TypeError("no handover suite is planned");
    }
    const { dataVolume, metastoreContainerName, network } = suite.engine;
    const answer = engineAnswers(suite);
    await executeCorpusSuite({
      apiRoot,
      images: IMAGES,
      metastoreImage: "metastore-image",
      signal: new AbortController().signal,
      suite,
      run: async (options) => {
        commands.push(options);
        return answer(options);
      },
    });
    expect(
      commands.filter(
        ({ command }) =>
          command.at(1) === "run" && command.includes(metastoreContainerName),
      ),
    ).toHaveLength(1);
    const isNode = ({ command }: SuiteCommand) =>
      command.at(1) === "run" && command.includes(suite.containerName);
    const nodes = commands.filter(isNode).map(({ command }) => command);
    expect(nodes.map((command) => command.at(-2))).toEqual(
      suite.stages.map((build) => IMAGES[build]),
    );
    // One identity over one store: the nodes differ by their image alone.
    expect(
      new Set(nodes.map((command) => command.toSpliced(-2, 1).join(" "))).size,
    ).toBe(1);
    for (const argument of [
      `type=volume,source=${dataVolume},target=/quickwit/qwdata`,
      `QW_METASTORE_URI=postgres://postgres@${metastoreContainerName}:5432/metastore`,
    ]) {
      expect(nodes.every((command) => command.includes(argument))).toBe(true);
    }
    expect(
      commands
        .filter(({ command }) => command.includes(suite.file))
        .map(({ command, environment }) => [
          environment?.["STELLA_CORPUS_ENGINE_TEST_STAGE"],
          command.includes(
            `--reporter-outfile=${corpusSuiteReportPath(
              suite,
              Number(environment?.["STELLA_CORPUS_ENGINE_TEST_STAGE"]),
            )}`,
          ),
        ]),
    ).toEqual(suite.stages.map((_, stage) => [String(stage), true]));
    // Each node is stopped and removed before the next one starts over its
    // data, and the store is removed once, after the last.
    const order = commands.flatMap((entry) => {
      const { command } = entry;
      if (isNode(entry)) {
        return ["start"];
      }
      if (command.at(1) === "stop" || command.at(1) === "rm") {
        return command.includes(suite.containerName)
          ? [command.includes("--force") ? "reap" : String(command.at(1))]
          : [];
      }
      return command.at(1) === "volume" || command.at(1) === "network"
        ? [`${String(command.at(1))} ${String(command.at(2))}`]
        : [];
    });
    expect(order).toEqual([
      "network create",
      "volume create",
      ...suite.stages.flatMap(() => ["start", "stop", "rm"]).slice(0, -2),
      "reap",
      "network rm",
      "volume rm",
    ]);
    expect(commands.at(-1)?.command).toEqual([
      "docker",
      "volume",
      "rm",
      dataVolume,
    ]);
    expect(commands.some(({ command }) => command.includes(network))).toBe(
      true,
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("coverage enumerates the real sources and detects added and removed gated files", async () => {
  await assertCorpusEngineTestCoverage(apiRoot);
  const fixture = mkdtempSync(path.join(tmpdir(), "corpus-coverage-"));
  // This is generated fixture source, not a gate on this always-running suite.
  const gatedSource = `const enabled = process.env[${JSON.stringify(CORPUS_ENGINE_GATE)}] === "true";`;
  try {
    for (const file of CORPUS_ENGINE_TEST_FILES) {
      mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
      writeFileSync(path.join(fixture, file), gatedSource);
    }
    await assertCorpusEngineTestCoverage(fixture);
    const extra = "src/new-corpus-engine.test.ts";
    writeFileSync(path.join(fixture, extra), gatedSource);
    expect(
      await rejectionOf(assertCorpusEngineTestCoverage(fixture)),
    ).toMatchObject({
      message: expect.stringContaining(`unlisted=${extra}`),
    });
    rmSync(path.join(fixture, extra));
    const removed = CORPUS_ENGINE_TEST_FILES.at(0);
    if (removed === undefined) {
      throw new TypeError("no corpus engine test file is listed");
    }
    rmSync(path.join(fixture, removed));
    expect(
      await rejectionOf(assertCorpusEngineTestCoverage(fixture)),
    ).toMatchObject({
      message: expect.stringContaining(`stale=${removed}`),
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

describe("JUnit execution guard", () => {
  test.each([
    ["empty", "<testsuites/>"],
    ["malformed", "<testsuites>"],
    ["skipped", "<testsuite><testcase><skipped/></testcase></testsuite>"],
    ["failure", "<testsuite><testcase><failure/></testcase></testsuite>"],
    ["error", "<testsuite><testcase><error/></testcase></testsuite>"],
    ["disabled", '<testsuite disabled="1"><testcase/></testsuite>'],
    ["aggregate skipped", '<testsuite skipped="1"><testcase/></testsuite>'],
    ["aggregate failures", '<testsuite failures="1"><testcase/></testsuite>'],
  ])("rejects %s reports", async (_name, xml) => {
    const fixture = mkdtempSync(path.join(tmpdir(), "corpus-report-"));
    try {
      const report = path.join(fixture, "tests.xml");
      writeFileSync(report, xml);
      const child = Bun.spawn(
        ["python3", "-c", CORPUS_ENGINE_REPORT_CHECK, report],
        { stdout: "ignore", stderr: "ignore" },
      );
      expect(await child.exited).not.toBe(0);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("accepts an executed passing test", async () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "corpus-report-"));
    try {
      const report = path.join(fixture, "tests.xml");
      writeFileSync(
        report,
        '<testsuite tests="1"><testcase name="executed"/></testsuite>',
      );
      const child = Bun.spawn(
        ["python3", "-c", CORPUS_ENGINE_REPORT_CHECK, report],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await child.exited).toBe(0);
      expect(await new Response(child.stdout).text()).toContain(
        "Executed 1 engine tests",
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

test("later isolated preload overrides setup defaults and rejects an inactive gate", async () => {
  const command = [
    process.execPath,
    "--preload",
    "./src/tests/setup-env.ts",
    "--preload",
    "./scripts/corpus-engine-test-env.ts",
    "--eval",
    "console.log(JSON.stringify([process.env.CORPUS_INDEX_Q09_ENDPOINT, process.env.CORPUS_INDEX_Q09_SEARCH_ENDPOINT]))",
  ];
  const env = {
    ...process.env,
    STELLA_RUN_CORPUS_ENGINE_TESTS: "true",
    STELLA_CORPUS_ENGINE_TEST_ENDPOINT: "http://127.0.0.1:49123",
    CORPUS_INDEX_Q09_ENDPOINT: "http://localhost:7290",
  };
  const child = Bun.spawn(command, {
    cwd: apiRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(0);
  expect((await new Response(child.stdout).text()).trim()).toBe(
    '["http://127.0.0.1:49123","http://127.0.0.1:49123"]',
  );
  const rejected = Bun.spawn(command, {
    cwd: apiRoot,
    env: { ...env, STELLA_RUN_CORPUS_ENGINE_TESTS: "false" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await rejected.exited).not.toBe(0);
  expect(await new Response(rejected.stderr).text()).toContain(
    "Corpus engine preload requires the isolated suite runner",
  );
});

test("a healthy engine must admit a disposable write before suites start", async () => {
  let ingests = 0;
  let deleted = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/health/readyz") {
        return new Response("ready");
      }
      if (request.method === "POST" && pathname === "/api/v1/indexes") {
        expect(await request.text()).toContain(
          '"index_id":"corpus_suite_readiness_',
        );
        return Response.json({});
      }
      if (request.method === "POST" && pathname.endsWith("/ingest")) {
        ingests += 1;
        expect(await request.text()).toBe('{"probe":"ready"}\n');
        return ingests === 1
          ? new Response("no ingesters available", { status: 503 })
          : Response.json({ num_docs_for_processing: 1 });
      }
      if (
        request.method === "DELETE" &&
        pathname.startsWith("/api/v1/indexes/corpus_suite_readiness_")
      ) {
        deleted = true;
        return Response.json({});
      }
      return new Response("unexpected request", { status: 400 });
    },
  });
  try {
    await waitForCorpusEngineReadiness({
      apiRoot,
      endpoint: server.url.origin,
      signal: new AbortController().signal,
    });
    expect(ingests).toBe(2);
    expect(deleted).toBe(true);
  } finally {
    await server.stop(true);
  }
});
