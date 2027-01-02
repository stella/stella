import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  ADAPTER_MANIFESTS,
  ADAPTER_SCHEDULE,
  adapterHasStoredRawReader,
  readAdapterActivation,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { PUBLISHER_HELD_OUTCOME } from "@stll/legal-atlas/ingestion-cycle";
import { rejectionOf } from "@stll/property-testing/rejection";

import { manualLoadSettingsRequiredRefusal } from "../load-guards";
import type { ManualWorkOutcome } from "./case-law-ingest-guards";
import {
  runCaseLawIngest,
  selectCaseLawRunnerSources,
  storedRawReaderRefusal,
} from "./case-law-runner-sources";

const adapters = Object.values(ADAPTER_MANIFESTS);
const czech = ADAPTER_KEYS.CZ_NS_SBIRKA;
const italian = ADAPTER_KEYS.IT_CONSTITUTIONAL;
const captureOutput = () => {
  const errors: string[] = [];
  const output: string[] = [];
  return {
    errors,
    output,
    writeErr: async (message: string) =>
      await Promise.resolve(errors.push(message)),
    writeOut: async (message: string) =>
      await Promise.resolve(output.push(message)),
  };
};

test("activation permits explicit cycles and disablement always wins", () => {
  for (const adapter of adapters) {
    const select = (env: Record<string, string>) =>
      selectCaseLawRunnerSources({
        adapters,
        ...readAdapterActivation(env),
        filterKey: adapter.key,
      });
    const expectedActive = adapterHasStoredRawReader(adapter.key)
      ? "manual"
      : "no-stored-raw-reader";
    expect(select({}).type).toBe(
      "runnerActivation" in adapter ? "unknown" : expectedActive,
    );
    const enabled = { OPT_IN_ADAPTERS: adapter.key };
    expect(select(enabled)).toMatchObject(
      adapterHasStoredRawReader(adapter.key)
        ? { type: "manual", source: { key: adapter.key } }
        : { type: "no-stored-raw-reader", key: adapter.key },
    );
    expect(select({ ...enabled, DISABLED_ADAPTERS: adapter.key }).type).toBe(
      "unknown",
    );
  }
});

test("an idle runner with only the opted-in Italian archive has no publisher work", () => {
  const key = ADAPTER_KEYS.IT_CONSTITUTIONAL;
  const options = {
    adapters: [ADAPTER_MANIFESTS[key]],
    ...readAdapterActivation({ OPT_IN_ADAPTERS: key }),
  };
  expect(
    selectCaseLawRunnerSources({ ...options, filterKey: undefined }),
  ).toEqual({
    type: "daemon",
    cycles: [],
    reconciliation: [],
    publisherTotals: [],
  });
  expect(
    selectCaseLawRunnerSources({ ...options, filterKey: key }),
  ).toMatchObject({ type: "manual", source: { key } });
});

test("the Czech collection keeps maintenance while the opted-in Italian archive stays manual", () => {
  const disabled = ADAPTER_KEYS.AT_VWGH;
  const source = { adapterKey: czech, name: ADAPTER_MANIFESTS[czech].name };
  const selection = selectCaseLawRunnerSources({
    adapters: [
      ADAPTER_MANIFESTS[czech],
      ADAPTER_MANIFESTS[italian],
      ADAPTER_MANIFESTS[disabled],
    ],
    ...readAdapterActivation({
      OPT_IN_ADAPTERS: italian,
      DISABLED_ADAPTERS: disabled,
    }),
    filterKey: undefined,
  });
  expect(selection).toEqual({
    type: "daemon",
    cycles: [],
    reconciliation: [source],
    publisherTotals: [source],
  });
});

test("adding the archive preserves every other active adapter's daemon operations", () => {
  const selection = selectCaseLawRunnerSources({
    adapters,
    ...readAdapterActivation({
      OPT_IN_ADAPTERS: adapters.map(({ key }) => key).join(","),
    }),
    filterKey: undefined,
  });
  const runnable = adapters.filter(({ key }) => adapterHasStoredRawReader(key));
  const maintenance = runnable
    .filter(({ key }) => key !== italian)
    .map(({ key: adapterKey, name }) => ({ adapterKey, name }));
  expect(selection).toEqual({
    type: "daemon",
    cycles: runnable
      .filter(({ schedule }) => schedule === ADAPTER_SCHEDULE.STANDING)
      .map(({ key: adapterKey, name }) => ({ adapterKey, name })),
    reconciliation: maintenance,
    publisherTotals: maintenance,
    refusedWithoutStoredRawReader: [ADAPTER_KEYS.AT_FINDOK],
  });
});

test.each([
  { name: "Sbírka", active: [czech] },
  { name: "Sbírka and opted-in Italy", active: [czech, italian] },
  { name: "opted-in Italy", active: [italian] },
])(
  "startup stops before loading any worker with only $name enabled",
  async ({ active }) => {
    const enabled = new Set<string>(active);
    const activation = readAdapterActivation({
      DISABLED_ADAPTERS: adapters
        .filter(({ key }) => !enabled.has(key))
        .map(({ key }) => key)
        .join(","),
      OPT_IN_ADAPTERS: enabled.has(italian) ? italian : "",
    });
    let starts = 0;
    const streams = captureOutput();
    const code = await runCaseLawIngest([], {
      ...streams,
      activation,
      start: async () => {
        starts++;
        return await Promise.resolve(0);
      },
    });
    expect(streams.errors).toHaveLength(1);
    expect(code).toBe(1);
    expect(starts).toBe(0);
  },
);

test("a standing cycle starts the daemon with Czech maintenance and no Italian polling", async () => {
  const standing = ADAPTER_KEYS.AT_VFGH;
  const activation = readAdapterActivation({
    DISABLED_ADAPTERS: adapters
      .filter(({ key }) => key !== standing && key !== czech && key !== italian)
      .map(({ key }) => key)
      .join(","),
    OPT_IN_ADAPTERS: italian,
  });
  const streams = captureOutput();
  const code = await runCaseLawIngest([], {
    ...streams,
    activation,
    start: async (selection) => {
      if (selection.type !== "daemon") {
        return await Promise.resolve(1);
      }
      expect(selection.cycles.map((row) => row.adapterKey)).toEqual([standing]);
      for (const sweep of [
        selection.reconciliation,
        selection.publisherTotals,
      ]) {
        expect(new Set(sweep.map((row) => row.adapterKey))).toEqual(
          new Set([standing, czech]),
        );
      }
      return await Promise.resolve(0);
    },
  });
  expect(streams.errors).toEqual([]);
  expect(streams.output).toHaveLength(1);
  expect(code).toBe(0);
});

test("the load command refuses a source without a stored-raw reader by name", async () => {
  let starts = 0;
  const streams = captureOutput();
  const findokLoadGuardEnv = {
    onlySourcesRaw: ADAPTER_KEYS.AT_FINDOK,
    ingestRunIdRaw: "run-findok-check",
    minFreeStorageGibRaw: "90",
    expectedLoginRaw: "stella_load_worker",
  };
  const code = await runCaseLawIngest(
    [ADAPTER_KEYS.AT_FINDOK, "--max-decisions", "10"],
    {
      ...streams,
      activation: readAdapterActivation({}),
      loadGuardEnv: findokLoadGuardEnv,
      start: async () => {
        starts++;
        return await Promise.resolve(0);
      },
    },
  );
  expect(code).toBe(1);
  expect(starts).toBe(0);
  expect(streams.errors).toEqual([
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  ]);

  // Without load settings, Findok is refused by name before source selection.
  const noLoadStreams = captureOutput();
  const noLoadCode = await runCaseLawIngest([ADAPTER_KEYS.AT_FINDOK], {
    ...noLoadStreams,
    activation: readAdapterActivation({}),
    loadGuardEnv: {},
    start: async () => {
      starts++;
      return await Promise.resolve(0);
    },
  });
  expect(noLoadCode).toBe(64);
  expect(starts).toBe(0);
  expect(noLoadStreams.errors).toEqual([
    manualLoadSettingsRequiredRefusal(ADAPTER_KEYS.AT_FINDOK),
  ]);

  // Daemon mode also refuses to start when the only active source lacks a reader.
  const daemonStreams = captureOutput();
  const onlyFindok = readAdapterActivation({
    DISABLED_ADAPTERS: adapters
      .filter(({ key }) => key !== ADAPTER_KEYS.AT_FINDOK)
      .map(({ key }) => key)
      .join(","),
  });
  const daemonCode = await runCaseLawIngest([], {
    ...daemonStreams,
    activation: onlyFindok,
    start: async () => {
      starts++;
      return await Promise.resolve(0);
    },
  });
  expect(daemonCode).toBe(1);
  expect(starts).toBe(0);
  expect(daemonStreams.errors.at(0)).toBe(
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  );

  // Real CLI invocation stops before loading database or storage configuration.
  const cli = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      fileURLToPath(new URL("../index.ts", import.meta.url)),
      "run",
      "case-law-ingest",
      ADAPTER_KEYS.AT_FINDOK,
      "--max-decisions",
      "10",
    ],
    env: {
      PATH: process.env["PATH"] ?? "",
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.AT_FINDOK,
      CASE_LAW_INGEST_RUN_ID: "run-findok-check",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
      CASE_LAW_LOAD_LOGIN: "stella_load_worker",
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(cli.exitCode).toBe(1);
  expect(cli.stderr.toString().trim()).toBe(
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  );
});

test("an unknown source is not told to use one the load command refuses", async () => {
  const streams = captureOutput();
  const code = await runCaseLawIngest(["no-such-source"], {
    ...streams,
    activation: readAdapterActivation({}),
    start: async () => await Promise.resolve(0),
  });
  expect(code).toBe(1);
  const [message = ""] = streams.errors;
  const offered = message.split("Valid keys: ").at(1)?.split(", ");
  expect(offered).toContain(ADAPTER_KEYS.AT_COURTS);
  expect(offered).not.toContain(ADAPTER_KEYS.AT_FINDOK);
});

const refusedSource = {
  adapterKey: ADAPTER_KEYS.AT_FINDOK,
  name: ADAPTER_MANIFESTS[ADAPTER_KEYS.AT_FINDOK].name,
};
const noSources = { cycles: [], reconciliation: [], publisherTotals: [] };

// timeout: the child loads the whole worker, slow on a busy machine.
test("the worker refuses every selection holding a source without a stored-raw reader", () => {
  const worker = fileURLToPath(new URL("case-law-ingest.ts", import.meta.url));
  const selections = [
    {
      type: "manual",
      source: { key: refusedSource.adapterKey, name: refusedSource.name },
    },
    { type: "daemon", ...noSources, cycles: [refusedSource] },
    { type: "daemon", ...noSources, reconciliation: [refusedSource] },
    { type: "daemon", ...noSources, publisherTotals: [refusedSource] },
  ];
  const run = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { runSelectedCaseLawSources } = await import(${JSON.stringify(worker)});
       for (const selection of ${JSON.stringify(selections)}) {
         // A daemon that started anyway never returns.
         const ended = await Promise.race([
           runSelectedCaseLawSources(selection, {}).catch(({ message }) => message),
           Bun.sleep(1000).then(() => "no refusal"),
         ]);
         console.error(selection.type + " ended with " + ended);
       }
       process.exit(0);`,
    ],
    // Nothing listens there: a worker that went on could reach no service.
    env: {
      PATH: process.env["PATH"] ?? "",
      DATABASE_URL: "postgres://test:test@127.0.0.1:1/test",
      S3_BUCKET: "test",
      S3_ENDPOINT: "http://127.0.0.1:1",
      S3_REGION: "eu-central-1",
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  const refusal = storedRawReaderRefusal(refusedSource.adapterKey);
  const ended = run.stderr
    .toString()
    .split("\n")
    .filter((line) => line.includes(" ended with "));
  expect(ended).toEqual(
    selections.map(({ type }) => `${type} ended with ${refusal}`),
  );
}, 30_000);

test("forwards complete load mode in the single options argument and refuses missing --max-decisions or partial load settings", async () => {
  const streams = captureOutput();
  let receivedLoadMode: unknown;
  let receivedMaxDecisions: unknown;
  const code = await runCaseLawIngest(
    [
      czech,
      "--run-id",
      "run-2027-01-02-a",
      "--min-free-storage-gib",
      "90",
      "--max-decisions=200",
    ],
    {
      ...streams,
      activation: readAdapterActivation({}),
      loadGuardEnv: {
        onlySourcesRaw: czech,
        expectedLoginRaw: "stella_load_worker",
      },
      start: async (_selection, options) => {
        receivedLoadMode = options.loadMode;
        receivedMaxDecisions = options.maxDecisions;
        return await Promise.resolve(0);
      },
    },
  );
  expect(code).toBe(0);
  expect(receivedMaxDecisions).toBe(200);
  expect(receivedLoadMode).toEqual({
    allowedSources: new Set([czech]),
    runId: "run-2027-01-02-a",
    minFreeStorageGib: 90,
    expectedLogin: "stella_load_worker",
    maxDecisions: 200,
  });

  // Load mode without --max-decisions is refused by name before starting worker.
  const noCapStreams = captureOutput();
  let starts = 0;
  const noCapCode = await runCaseLawIngest(
    [czech, "--run-id", "run-2027-01-02-a", "--min-free-storage-gib", "90"],
    {
      ...noCapStreams,
      activation: readAdapterActivation({}),
      loadGuardEnv: {
        onlySourcesRaw: czech,
        expectedLoginRaw: "stella_load_worker",
      },
      start: async () => {
        starts += 1;
        return await Promise.resolve(0);
      },
    },
  );
  expect(noCapCode).toBe(64);
  expect(starts).toBe(0);
  expect(noCapStreams.errors.at(0)).toContain("--max-decisions");

  // Sample run without load settings stays unchanged with or without --max-decisions.
  const sampleStreams = captureOutput();
  let sampleStarts = 0;
  let sampleMaxDecisions: unknown;
  const sampleCode = await runCaseLawIngest([czech, "--max-decisions=5"], {
    ...sampleStreams,
    activation: readAdapterActivation({}),
    loadGuardEnv: {},
    start: async (_selection, options) => {
      sampleStarts += 1;
      sampleMaxDecisions = options.maxDecisions;
      expect(options.loadMode).toBeUndefined();
      return await Promise.resolve(0);
    },
  });
  expect(sampleCode).toBe(0);
  expect(sampleStarts).toBe(1);
  expect(sampleMaxDecisions).toBe(5);

  // Partial load configuration refuses before starting worker.
  const partialStreams = captureOutput();
  const partialCode = await runCaseLawIngest([czech, "--run-id", "run-1"], {
    ...partialStreams,
    activation: readAdapterActivation({}),
    loadGuardEnv: { onlySourcesRaw: czech },
    start: async () => {
      starts += 1;
      return await Promise.resolve(0);
    },
  });
  expect(partialCode).toBe(64);
  expect(starts).toBe(0);
  expect(partialStreams.errors).toHaveLength(1);
});

test("manual runner enforces list, stored reader, login, then work order and returns distinct exit codes when load mode did not run", async () => {
  const {
    CASE_LAW_LOAD_LOGIN_REFUSED_EXIT_CODE,
    CASE_LAW_LOAD_NOT_RUN_EXIT_CODE,
  } = await import("../load-guards");
  const { runManualSelectionWithGuards } =
    await import("./case-law-ingest-guards");

  const validLoadMode = {
    allowedSources: new Set([czech]),
    runId: "run-order-1",
    minFreeStorageGib: 90,
    expectedLogin: "stella_load_worker",
    maxDecisions: 200,
  };

  // 1. Order check: list -> stored reader -> login -> work.
  const steps: string[] = [];
  const okCode = await runManualSelectionWithGuards({
    adapterKey: czech,
    loadMode: validLoadMode,
    hasStoredRawReader: () => {
      steps.push("stored-reader");
      return true;
    },
    checkLogin: async () => {
      steps.push("login");
      return await Promise.resolve({ ok: true });
    },
    runWork: async () => {
      steps.push("work");
      return await Promise.resolve({
        type: "ran",
        outcome: "completed",
      });
    },
    writeErr: async () => await Promise.resolve(0),
  });
  expect(okCode).toBe(0);
  expect(steps).toEqual(["stored-reader", "login", "work"]);

  // 2. List refusal stops before stored-reader, login, and work.
  const afterListSteps: string[] = [];
  const listRefused = await runManualSelectionWithGuards({
    adapterKey: ADAPTER_KEYS.AT_FINDOK,
    loadMode: validLoadMode,
    hasStoredRawReader: () => {
      afterListSteps.push("stored-reader");
      return false;
    },
    checkLogin: async () => {
      afterListSteps.push("login");
      return await Promise.resolve({ ok: true });
    },
    runWork: async () => {
      afterListSteps.push("work");
      return await Promise.resolve({ type: "ran", outcome: "completed" });
    },
    writeErr: async () => await Promise.resolve(0),
  });
  expect(listRefused).toBe(64);
  expect(afterListSteps).toEqual([]);

  // 3. Stored-reader refusal stops before login and work.
  const afterReaderSteps: string[] = [];
  const readerRejection = await rejectionOf(
    runManualSelectionWithGuards({
      adapterKey: ADAPTER_KEYS.AT_FINDOK,
      loadMode: {
        ...validLoadMode,
        allowedSources: new Set([ADAPTER_KEYS.AT_FINDOK]),
      },
      hasStoredRawReader: () => {
        afterReaderSteps.push("stored-reader");
        return false;
      },
      checkLogin: async () => {
        afterReaderSteps.push("login");
        return await Promise.resolve({ ok: true });
      },
      runWork: async () => {
        afterReaderSteps.push("work");
        return await Promise.resolve({ type: "ran", outcome: "completed" });
      },
      writeErr: async () => await Promise.resolve(0),
    }),
  );
  expect(readerRejection).toBeInstanceOf(Error);
  expect(String(readerRejection)).toContain(
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  );
  expect(afterReaderSteps).toEqual(["stored-reader"]);

  // 4. Login refusal stops before work with exit 77.
  const afterLoginSteps: string[] = [];
  const loginRefused = await runManualSelectionWithGuards({
    adapterKey: czech,
    loadMode: validLoadMode,
    hasStoredRawReader: () => {
      afterLoginSteps.push("stored-reader");
      return true;
    },
    checkLogin: async () => {
      afterLoginSteps.push("login");
      return await Promise.resolve({ ok: false, message: "owner login" });
    },
    runWork: async () => {
      afterLoginSteps.push("work");
      return await Promise.resolve({ type: "ran", outcome: "completed" });
    },
    writeErr: async () => await Promise.resolve(0),
  });
  expect(loginRefused).toBe(CASE_LAW_LOAD_LOGIN_REFUSED_EXIT_CODE);
  expect(afterLoginSteps).toEqual(["stored-reader", "login"]);

  // 5. Not-run outcomes return CASE_LAW_LOAD_NOT_RUN_EXIT_CODE (75) in load mode,
  //    while daily mode keeps exit 0 unchanged.
  const notRunOutcomes: readonly ManualWorkOutcome[] = [
    { type: "lease_busy" },
    { type: PUBLISHER_HELD_OUTCOME, heldUntilMs: 1_700_000_000_000 },
    { type: "drained" },
    {
      type: "ran",
      outcome: "paused",
      pauseReason: "load_governor_yield",
    },
  ];
  for (const notRun of notRunOutcomes) {
    const loadExit = await runManualSelectionWithGuards({
      adapterKey: czech,
      loadMode: validLoadMode,
      hasStoredRawReader: () => true,
      checkLogin: async () => await Promise.resolve({ ok: true }),
      runWork: async () => await Promise.resolve(notRun),
      writeErr: async () => await Promise.resolve(0),
    });
    expect(loadExit).toBe(CASE_LAW_LOAD_NOT_RUN_EXIT_CODE);
    expect(loadExit).not.toBe(0);
    expect(loadExit).not.toBe(1);

    const dailyExit = await runManualSelectionWithGuards({
      adapterKey: czech,
      loadMode: undefined,
      hasStoredRawReader: () => true,
      checkLogin: async () => {
        throw new Error("daily mode must not run load login check");
      },
      runWork: async () => await Promise.resolve(notRun),
      writeErr: async () => await Promise.resolve(0),
    });
    expect(dailyExit).toBe(0);
  }

  // Decision allowance pause is a clean bounded exit (0) in both modes.
  const boundedExit = await runManualSelectionWithGuards({
    adapterKey: czech,
    loadMode: validLoadMode,
    hasStoredRawReader: () => true,
    checkLogin: async () => await Promise.resolve({ ok: true }),
    runWork: async () =>
      await Promise.resolve({
        type: "ran",
        outcome: "paused",
        pauseReason: "decision_allowance_exhausted",
      }),
    writeErr: async () => await Promise.resolve(0),
  });
  expect(boundedExit).toBe(0);

  // Defense-in-depth: manual worker refuses Austrian RIS sources without load mode.
  const atWorkerErrors: string[] = [];
  const atManualRefused = await runManualSelectionWithGuards({
    adapterKey: ADAPTER_KEYS.AT_COURTS,
    loadMode: undefined,
    hasStoredRawReader: () => true,
    checkLogin: async () => await Promise.resolve({ ok: true }),
    runWork: async () =>
      await Promise.resolve({ type: "ran", outcome: "completed" }),
    writeErr: async (msg) => await Promise.resolve(atWorkerErrors.push(msg)),
  });
  expect(atManualRefused).toBe(64);
  expect(atWorkerErrors).toEqual([
    manualLoadSettingsRequiredRefusal(ADAPTER_KEYS.AT_COURTS),
  ]);

  // Defense-in-depth: invalid maxDecisions in loadMode stops before stored-reader/login/work.
  const badCapErrors: string[] = [];
  const badCapSteps: string[] = [];
  const badCapExit = await runManualSelectionWithGuards({
    adapterKey: czech,
    loadMode: { ...validLoadMode, maxDecisions: 0 },
    hasStoredRawReader: () => {
      badCapSteps.push("stored-reader");
      return true;
    },
    checkLogin: async () => {
      badCapSteps.push("login");
      return await Promise.resolve({ ok: true });
    },
    runWork: async () => {
      badCapSteps.push("work");
      return await Promise.resolve({ type: "ran", outcome: "completed" });
    },
    writeErr: async (msg) => await Promise.resolve(badCapErrors.push(msg)),
  });
  expect(badCapExit).toBe(64);
  expect(badCapSteps).toEqual([]);
  expect(badCapErrors.at(0)).toContain("--max-decisions");

  // Missing source row in load mode is refused by name without calling createSource.
  const {
    CASE_LAW_LOAD_MISSING_SOURCE_EXIT_CODE,
    missingCaseLawSourceRefusal,
  } = await import("../load-guards");
  const { resolveCaseLawSourceForCycle } =
    await import("./case-law-ingest-guards");

  let loadCreateCalls = 0;
  const loadMissing = await resolveCaseLawSourceForCycle(
    ADAPTER_KEYS.AT_COURTS,
    { ...validLoadMode, allowedSources: new Set([ADAPTER_KEYS.AT_COURTS]) },
    async () => await Promise.resolve(undefined),
    async () => {
      loadCreateCalls += 1;
      return await Promise.resolve({ id: "should-not-create" });
    },
  );
  expect(loadCreateCalls).toBe(0);
  expect(loadMissing.isErr()).toBe(true);
  if (loadMissing.isErr()) {
    expect(loadMissing.error).toBe(
      missingCaseLawSourceRefusal(ADAPTER_KEYS.AT_COURTS),
    );
    expect(loadMissing.error).toContain(ADAPTER_KEYS.AT_COURTS);
    expect(loadMissing.error).toContain("case_law_sources");
  }

  let existingCreateCalls = 0;
  const loadFound = await resolveCaseLawSourceForCycle(
    ADAPTER_KEYS.AT_COURTS,
    { ...validLoadMode, allowedSources: new Set([ADAPTER_KEYS.AT_COURTS]) },
    async () => await Promise.resolve({ id: "existing-at-courts" }),
    async () => {
      existingCreateCalls += 1;
      return await Promise.resolve({ id: "should-not-create" });
    },
  );
  expect(existingCreateCalls).toBe(0);
  expect(loadFound.isOk()).toBe(true);
  expect(loadFound.unwrap()).toEqual({ id: "existing-at-courts" });

  let dailyCreateCalls = 0;
  const dailyCreated = await resolveCaseLawSourceForCycle(
    czech,
    undefined,
    async () => await Promise.resolve(undefined),
    async () => {
      dailyCreateCalls += 1;
      return await Promise.resolve({ id: "created-daily" });
    },
  );
  expect(dailyCreateCalls).toBe(1);
  expect(dailyCreated.isOk()).toBe(true);
  expect(dailyCreated.unwrap()).toEqual({ id: "created-daily" });

  const missingSourceErrors: string[] = [];
  const missingSourceExit = await runManualSelectionWithGuards({
    adapterKey: ADAPTER_KEYS.AT_COURTS,
    loadMode: {
      ...validLoadMode,
      allowedSources: new Set([ADAPTER_KEYS.AT_COURTS]),
    },
    hasStoredRawReader: () => true,
    checkLogin: async () => await Promise.resolve({ ok: true }),
    runWork: async () => await Promise.resolve({ type: "missing_source" }),
    writeErr: async (msg) =>
      await Promise.resolve(missingSourceErrors.push(msg)),
  });
  expect(missingSourceExit).toBe(CASE_LAW_LOAD_MISSING_SOURCE_EXIT_CODE);
  expect(missingSourceExit).not.toBe(0);
  expect(missingSourceExit).not.toBe(1);
  expect(missingSourceErrors).toEqual([
    missingCaseLawSourceRefusal(ADAPTER_KEYS.AT_COURTS),
  ]);
});

// timeout: loads the worker in a child process with an unreachable DB address.
test("runSelectedCaseLawSources enforces list before stored-raw reader before any DB connection", () => {
  const worker = fileURLToPath(new URL("case-law-ingest.ts", import.meta.url));
  const run = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { runSelectedCaseLawSources } = await import(${JSON.stringify(worker)});
       const errors = [];
       const writeErr = async (msg) => { errors.push(msg); return 0; };
       const findokManual = { type: "manual", source: { key: ${JSON.stringify(ADAPTER_KEYS.AT_FINDOK)}, name: "Findok" } };
       const listCode = await runSelectedCaseLawSources(findokManual, {
         loadMode: {
           allowedSources: new Set([${JSON.stringify(ADAPTER_KEYS.AT_COURTS)}]),
           runId: "run-1",
           minFreeStorageGib: 90,
           expectedLogin: "stella_load_worker",
           maxDecisions: 200,
         },
         writeErr,
       });
       const readerErr = await runSelectedCaseLawSources(findokManual, {
         loadMode: {
           allowedSources: new Set([${JSON.stringify(ADAPTER_KEYS.AT_FINDOK)}]),
           runId: "run-1",
           minFreeStorageGib: 90,
           expectedLogin: "stella_load_worker",
           maxDecisions: 200,
         },
         writeErr,
       }).then(() => "no-throw", ({ message }) => message);
       const daemonCode = await runSelectedCaseLawSources(
         { type: "daemon", cycles: [], reconciliation: [], publisherTotals: [] },
         {
           loadMode: {
             allowedSources: new Set([${JSON.stringify(ADAPTER_KEYS.AT_COURTS)}]),
             runId: "run-1",
             minFreeStorageGib: 90,
             expectedLogin: "stella_load_worker",
             maxDecisions: 200,
           },
           writeErr,
         },
       );
       console.log(JSON.stringify({ listCode, readerErr, daemonCode, errors }));
       process.exit(0);`,
    ],
    env: {
      PATH: process.env["PATH"] ?? "",
      DATABASE_URL: "postgres://test:test@127.0.0.1:1/test",
      S3_BUCKET: "test",
      S3_ENDPOINT: "http://127.0.0.1:1",
      S3_REGION: "eu-central-1",
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(run.exitCode).toBe(0);
  const parsed: unknown = JSON.parse(run.stdout.toString().trim());
  expect(parsed).toMatchObject({
    listCode: 64,
    readerErr: storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
    daemonCode: 64,
    errors: [
      expect.stringContaining("CASE_LAW_ONLY_SOURCES"),
      expect.stringContaining("daemon mode"),
    ],
  });
}, 30_000);
