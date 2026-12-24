import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  EMPTY_AST,
  toPlainTextIngestionResult,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { initialBatchState } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";
import { settledWithin } from "@stll/test-kit";

import {
  caseLawCitations,
  caseLawDecisions,
  caseLawPolarityRules,
  caseLawSources,
  databaseBackfillStates,
} from "@/api/db/schema";
import * as ecjAdapter from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import * as maintenanceLane from "@/api/lib/case-law/maintenance-lane";
import * as sourceLease from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import * as s3 from "@/api/lib/s3";
import { runEcjFormexRefresh } from "@/api/scripts/eu-ecj-formex-refresh";
import { runEuEcjRefetch } from "@/api/scripts/eu-ecj-refetch";
import { runSheetNumberNormalization } from "@/api/scripts/normalize-case-numbers";
import { runCaseLawSourceReplay } from "@/api/scripts/replay-case-law-source";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

import { runCitationClassification } from "../../scripts/classify-citations";
import { runFormCitationRepair } from "../../scripts/reclassify-form-citations";

const CURSOR = "eu-ecj-language-versions";
const source = caseLawSourceRow({
  adapterKey: ADAPTER_KEYS.EU_ECJ,
  name: "Court of Justice of the European Union",
});

let client: Awaited<ReturnType<typeof createTestPglite>>;
let directory: string;

// timeout: a cold PGlite corpus snapshot includes the ingestion role grants.
beforeAll(async () => {
  client = await createTestPglite();
  directory = await mkdtemp(path.join(tmpdir(), "script-dry-runs-"));
}, 120_000);

afterAll(async () => {
  await client.close();
  await rm(directory, { recursive: true, force: true });
});

const database = () => drizzle({ client });

const handles = (): maintenanceLane.CaseLawScriptHandles => ({
  rootDb: {
    transaction: async (work) =>
      await database().transaction(
        async (tx) => await work(testTransaction(tx)),
      ),
    execute: async () =>
      expect.unreachable("A statement outside a transaction"),
  },
  ingestionDb: createIngestionRoleScopedDb(database()),
});

/** Every row the scripts of this file could write. */
const stored = async () => ({
  decisions: await database().select().from(caseLawDecisions),
  citations: await database().select().from(caseLawCitations),
  rules: await database().select().from(caseLawPolarityRules),
  sources: await database().select().from(caseLawSources),
  cursors: await database().select().from(databaseBackfillStates),
});

let released = 0;
let releaseFailure: Error | null = null;
function laneSession(): Promise<maintenanceLane.MaintenanceLaneSession>;
function laneSession(options: object): Promise<never>;
async function laneSession(
  options?: object,
): Promise<maintenanceLane.MaintenanceLaneSession> {
  if (
    options !== undefined &&
    !("mode" in options && options.mode === "until-stopped")
  ) {
    return expect.unreachable("These scripts hold the lane for their run");
  }
  return await Promise.resolve({
    ...handles(),
    waitedMs: 0,
    release: async () => {
      released += 1;
      if (releaseFailure !== null) {
        await Promise.reject(releaseFailure);
      }
    },
  });
}

type HeldLaneOptions = {
  onStatement: (statement: string) => void;
  /** Once the waiter is in line, before its first pause. */
  onWait: () => void;
  onEnd: () => void;
};

/** The door's own wait, over a connection on which another session holds the lane. */
const asHeldLane = ({ onStatement, onWait, onEnd }: HeldLaneOptions) => {
  function enter(): Promise<maintenanceLane.MaintenanceLaneSession>;
  function enter(options: object): Promise<never>;
  async function enter(options?: object) {
    const signal =
      options !== undefined &&
      "signal" in options &&
      options.signal instanceof AbortSignal
        ? options.signal
        : undefined;
    await maintenanceLane.holdCaseLawMaintenanceLane({
      signal,
      listen: null,
      sql: {
        unsafe: async (statement) => {
          onStatement(statement);
          if (statement.includes("pg_stat_activity")) {
            onWait();
          }
          return await Promise.resolve([
            {
              // It joins the line and draws its ticket; the lane is refused.
              granted:
                statement.includes("lock_shared") ||
                statement.includes("next.ticket"),
              same_backend: true,
              pid: 7,
              ticket: 1,
              application_name: null,
              backend_start: null,
              client_addr: null,
            },
          ]);
        },
        end: async () => {
          onEnd();
          await Promise.resolve();
        },
      },
    });
    return expect.unreachable("The lane was held by another session");
  }
  return enter;
};

const openReadOnly = maintenanceLane.openCaseLawReadOnlySession;
const holdLease = sourceLease.holdCaseLawSourceIngestionLease;
const spyOnDoors = () => ({
  lane: spyOn(
    maintenanceLane,
    "enterCaseLawMaintenanceLane",
  ).mockImplementation(laneSession),
  readOnly: spyOn(
    maintenanceLane,
    "openCaseLawReadOnlySession",
  ).mockImplementation(
    async (options) =>
      await openReadOnly({
        ...options,
        handles: handles(),
        brake: async (transaction) => await transaction(),
      }),
  ),
  // Both are the calls through which these scripts take the lease; neither is
  // replaced, so an apply run takes and gives back a real one.
  withLease: spyOn(sourceLease, "withCaseLawSourceIngestionLease"),
  holdLease: spyOn(sourceLease, "holdCaseLawSourceIngestionLease"),
  objects: spyOn(s3, "refreshS3").mockResolvedValue(undefined),
  corpusObjects: spyOn(s3, "refreshCorpusS3").mockResolvedValue(undefined),
  log: spyOn(console, "log").mockImplementation(() => undefined),
});
let doors: ReturnType<typeof spyOnDoors>;

beforeEach(async () => {
  released = 0;
  releaseFailure = null;
  await database().delete(databaseBackfillStates);
  await database().delete(caseLawCitations);
  await database().delete(caseLawPolarityRules);
  await database().delete(caseLawDecisions);
  await database().delete(caseLawSources);
  await database().insert(caseLawSources).values(source);
  doors = spyOnDoors();
});

afterEach(() => {
  for (const spy of Object.values(doors)) {
    spy.mockRestore();
  }
});

const refetch = async (...argv: string[]) =>
  await runEuEcjRefetch(argv, { publisherGate: getPublisherRequestGate() });

class ScriptExitError extends Error {
  override readonly name = "ScriptExitError";
  readonly code: unknown;
  constructor(code: unknown) {
    super("the script ended");
    this.code = code;
  }
}

/** The code a script that ends its own process ends it with. */
const exitCodeOf = async (run: () => Promise<void>) => {
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    throw new ScriptExitError(code);
  });
  try {
    const ended = await rejectionOf(run());
    if (ended instanceof ScriptExitError) {
      return ended.code;
    }
    throw ended;
  } finally {
    exit.mockRestore();
  }
};

const replayExitCode = async (...argv: string[]) =>
  await exitCodeOf(
    async () =>
      await runCaseLawSourceReplay(["--adapter", ADAPTER_KEYS.EU_ECJ, ...argv]),
  );

/** One decision whose only citation a rule now reads otherwise than stored. */
const storeRelabelledCitation = async (text: string) => {
  const ruleId = createSafeId<"caseLawPolarityRule">();
  const decisionId = createSafeId<"caseLawDecision">();
  const citationId = createSafeId<"caseLawCitation">();
  await database()
    .insert(caseLawPolarityRules)
    .values([
      {
        id: ruleId,
        kind: "form",
        polarity: "neutral",
        language: "en",
        pattern: "compare",
      },
      {
        id: createSafeId<"caseLawPolarityRule">(),
        kind: "stance",
        polarity: "negative",
        language: "en",
        pattern: "reject",
      },
    ]);
  await database()
    .insert(caseLawDecisions)
    .values({
      id: decisionId,
      sourceId: source.id,
      caseNumber: "B 7/2021",
      court: "Fixture court",
      country: "CZE",
      language: "en",
      slug: "fixture",
      languageGroupKey: "fixture",
      sections: [{ index: 0, type: "argumentation", title: null, text }],
      contentHash: "a".repeat(64),
    });
  await database()
    .insert(caseLawCitations)
    .values({
      id: citationId,
      citingDecisionId: decisionId,
      citationKey: citationFixtureKeyOf("A 12/2020"),
      citationText: "A 12/2020",
      sectionIndex: 0,
      polarity: "supportive",
      polarityRuleId: ruleId,
    });
};

const storedPolarities = async () =>
  (await stored()).citations.map(({ polarity }) => polarity);

const LANGUAGES = [
  "--missing-languages",
  "--newest",
  "2023-02",
  "--oldest",
  "2023-02",
] as const;

test("the language backfill's plan takes no lane or lease and leaves the cursor, even with --restart", async () => {
  await database()
    .insert(databaseBackfillStates)
    .values({ name: CURSOR, cursor: "2023-03", batch: initialBatchState() });
  const listing = spyOn(ecjAdapter, "listEcjMonthVariants").mockResolvedValue(
    [],
  );
  const before = await stored();
  try {
    expect(await refetch(...LANGUAGES, "--restart")).toBe(0);
    expect(listing).toHaveBeenCalledTimes(1);
  } finally {
    listing.mockRestore();
  }
  expect(doors.readOnly).toHaveBeenCalledTimes(1);
  expect(doors.lane).not.toHaveBeenCalled();
  expect(doors.withLease).not.toHaveBeenCalled();
  expect(await stored()).toEqual(before);
});

test("the language backfill's apply run writes under the lane and the source's lease", async () => {
  const leased: boolean[] = [];
  const listing = spyOn(ecjAdapter, "listEcjMonthVariants").mockImplementation(
    async () => {
      const { sources } = await stored();
      leased.push(sources.every((row) => row.ingestionLeaseToken !== null));
      return [];
    },
  );
  try {
    expect(
      await refetch(
        ...LANGUAGES,
        "--apply",
        "--results-out",
        path.join(directory, "languages.jsonl"),
      ),
    ).toBe(0);
  } finally {
    listing.mockRestore();
  }
  expect(leased).toEqual([true]);
  expect(doors.lane).toHaveBeenCalledTimes(1);
  expect(released).toBe(1);
  expect(
    await database()
      .select({ cursor: databaseBackfillStates.cursor })
      .from(databaseBackfillStates)
      .where(eq(databaseBackfillStates.name, CURSOR)),
  ).toEqual([{ cursor: "2023-02" }]);
});

const listeners = () => ({
  SIGINT: process.listenerCount("SIGINT"),
  SIGTERM: process.listenerCount("SIGTERM"),
});

const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    return await run();
  } finally {
    errors.mockRestore();
  }
};

const WRITING_RUNS = {
  "the language backfill": () => [
    ...LANGUAGES,
    "--restart",
    "--apply",
    "--results-out",
    path.join(directory, "stopped.jsonl"),
  ],
  "the refetch": () => ["--celex", "62021CJ0128", "--apply"],
} as const;

const STOPPED_VARIANT = { celex: "62021CJ0128", language: "EN" } as const;

const stoppedDecision = () =>
  toPlainTextIngestionResult({
    caseNumber: "C-128/21",
    sourceDocumentId: `${STOPPED_VARIANT.celex}:en`,
    country: "EU",
    court: "Court of Justice",
    language: "en",
    fulltext: "The Court gives judgment in the dispute.",
    metadata: {},
    documentAst: EMPTY_AST,
    rawHash: "test-hash",
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  }).unwrap();

/** The last order number drawn for the source; a write draws one first. */
const orderOf = async () => (await stored()).sources.at(0)?.observationOrder;

const refetchStopped = async (failedOut: string) =>
  await refetch(
    "--celex",
    STOPPED_VARIANT.celex,
    "--apply",
    "--failed-out",
    failedOut,
  );

test("a stop while the lane is held ends a writing run, which leaves the line and writes nothing", async () => {
  for (const [name, argv] of Object.entries(WRITING_RUNS)) {
    const statements: string[] = [];
    let ended = 0;
    doors.lane.mockImplementation(
      asHeldLane({
        onStatement: (statement) => {
          statements.push(statement);
        },
        onWait: () => {
          process.emit("SIGTERM");
        },
        onEnd: () => {
          ended += 1;
        },
      }),
    );
    // db-await-in-loop: one database, each script is one case
    const before = { rows: await stored(), listeners: listeners() };
    const exit = await quietly(async () => await refetch(...argv()));
    expect({ name, exit, ended }).toEqual({ name, exit: 1, ended: 1 });
    expect(statements.at(-1)).toContain("pg_advisory_unlock_shared");
    expect({ rows: await stored(), listeners: listeners() }).toEqual(before);
  }
  expect(doors.objects).not.toHaveBeenCalled();
});

test("a run whose session fails to open or to close gives its signals back", async () => {
  const before = listeners();
  const failure = new TypeError("the session failed");
  doors.readOnly.mockRejectedValueOnce(failure);
  expect(await rejectionOf(refetch(...LANGUAGES))).toBe(failure);
  expect(listeners()).toEqual(before);

  const listing = spyOn(ecjAdapter, "listEcjMonthVariants").mockResolvedValue(
    [],
  );
  try {
    releaseFailure = failure;
    expect(
      await rejectionOf(refetch(...WRITING_RUNS["the language backfill"]())),
    ).toBe(failure);
  } finally {
    listing.mockRestore();
  }
  expect(listeners()).toEqual(before);
});

test("a stop before the first write keeps the cursor a restart would clear", async () => {
  await database()
    .insert(databaseBackfillStates)
    .values({ name: CURSOR, cursor: "2023-03", batch: initialBatchState() });
  const { cursors } = await stored();
  doors.objects.mockImplementation(async () => {
    process.emit("SIGTERM");
    await Promise.resolve();
  });
  const listing = spyOn(ecjAdapter, "listEcjMonthVariants");
  try {
    expect(await refetch(...WRITING_RUNS["the language backfill"]())).toBe(1);
    expect(listing).not.toHaveBeenCalled();
  } finally {
    listing.mockRestore();
  }
  expect((await stored()).cursors).toEqual(cursors);
  expect(released).toBe(1);
});

test("a stopped refetch does not sit out its pause, and asks for no other CELEX", async () => {
  const asked: (readonly string[])[] = [];
  const listing = spyOn(ecjAdapter, "listCelexVariants").mockImplementation(
    async ({ celexNumbers }) => {
      asked.push(celexNumbers);
      return await Promise.resolve([]);
    },
  );
  const reading = spyOn(ecjAdapter, "readDecisionsByCelex").mockImplementation(
    async () => {
      process.emit("SIGTERM");
      return await Promise.resolve([]);
    },
  );
  try {
    const run = quietly(
      async () =>
        await refetch(
          "--celex",
          "62021CJ0128,62021CJ0129",
          "--apply",
          "--delay-ms",
          "600000",
        ),
    );
    expect(
      await settledWithin(run, {
        description: "the refetch ends without its pause",
      }),
    ).toBe(1);
  } finally {
    listing.mockRestore();
    reading.mockRestore();
  }
  expect(asked).toEqual([["62021CJ0128"]]);
});

test("a stop during the listing ends that request, and the decisions are not asked for", async () => {
  const heard: boolean[] = [];
  const listing = spyOn(ecjAdapter, "listCelexVariants").mockImplementation(
    async ({ signal }) => {
      process.emit("SIGTERM");
      heard.push(signal.aborted);
      return await Promise.resolve([STOPPED_VARIANT]);
    },
  );
  const reading = spyOn(ecjAdapter, "readDecisionsByCelex").mockResolvedValue(
    [],
  );
  const failedOut = path.join(directory, "stopped-listing.json");
  try {
    expect(await quietly(async () => await refetchStopped(failedOut))).toBe(1);
    expect(reading).not.toHaveBeenCalled();
  } finally {
    listing.mockRestore();
    reading.mockRestore();
  }
  expect(heard).toEqual([true]);
  expect(released).toBe(1);
  expect(await Bun.file(failedOut).json()).toEqual([STOPPED_VARIANT.celex]);
});

test("a stop inside the last CELEX writes none of its decisions and says so", async () => {
  const listing = spyOn(ecjAdapter, "listCelexVariants").mockResolvedValue([
    STOPPED_VARIANT,
  ]);
  const heard: boolean[] = [];
  const reading = spyOn(ecjAdapter, "readDecisionsByCelex").mockImplementation(
    async ({ signal }) => {
      process.emit("SIGTERM");
      heard.push(signal.aborted);
      return await Promise.resolve([stoppedDecision()]);
    },
  );
  const failedOut = path.join(directory, "stopped-reading.json");
  try {
    expect(await quietly(async () => await refetchStopped(failedOut))).toBe(1);
  } finally {
    listing.mockRestore();
    reading.mockRestore();
  }
  expect(heard).toEqual([true]);
  expect((await stored()).decisions).toEqual([]);
  expect(doors.log).toHaveBeenCalledWith(
    JSON.stringify({
      type: "halted",
      reason: "interrupted",
      deferredCelex: [],
    }),
  );
  expect(released).toBe(1);
  expect(await Bun.file(failedOut).json()).toEqual([STOPPED_VARIANT.celex]);
});

test("a stop once the decisions are read writes none of them and draws no order number", async () => {
  doors.holdLease.mockImplementation(async (options) => {
    const held = await holdLease(options);
    return held === null
      ? null
      : {
          ...held,
          lease: {
            ...held.lease,
            beforeDatabaseMark: async () => {
              await held.lease.beforeDatabaseMark();
              process.emit("SIGTERM");
            },
          },
        };
  });
  const listing = spyOn(ecjAdapter, "listCelexVariants").mockResolvedValue([
    STOPPED_VARIANT,
  ]);
  const reading = spyOn(ecjAdapter, "readDecisionsByCelex").mockResolvedValue([
    stoppedDecision(),
  ]);
  const failedOut = path.join(directory, "stopped-writing.json");
  const before = await orderOf();
  try {
    expect(await quietly(async () => await refetchStopped(failedOut))).toBe(1);
    expect(reading).toHaveBeenCalledTimes(1);
  } finally {
    listing.mockRestore();
    reading.mockRestore();
  }
  expect((await stored()).decisions).toEqual([]);
  expect(await orderOf()).toEqual(before);
  expect(released).toBe(1);
  expect(await Bun.file(failedOut).json()).toEqual([STOPPED_VARIANT.celex]);
});

test("a stop as the language backfill's variant arrives leaves it unwritten", async () => {
  const listing = spyOn(ecjAdapter, "listEcjMonthVariants").mockResolvedValue([
    STOPPED_VARIANT,
  ]);
  const reading = spyOn(ecjAdapter, "readDecisionsByCelex").mockImplementation(
    async () => {
      process.emit("SIGTERM");
      return await Promise.resolve([stoppedDecision()]);
    },
  );
  const before = await orderOf();
  try {
    expect(await refetch(...WRITING_RUNS["the language backfill"]())).toBe(1);
    expect(reading).toHaveBeenCalledTimes(1);
  } finally {
    listing.mockRestore();
    reading.mockRestore();
  }
  expect((await stored()).decisions).toEqual([]);
  expect(await orderOf()).toEqual(before);
  expect(released).toBe(1);
});

test("a stop ends the stored refresh's wait for a held lease", async () => {
  const id = createSafeId<"caseLawDecision">();
  await database()
    .insert(caseLawDecisions)
    .values({
      id,
      sourceId: source.id,
      sourceDocumentId: `${STOPPED_VARIANT.celex}:en`,
      caseNumber: "C-128/21",
      court: "Court of Justice",
      country: "EU",
      language: "en",
      slug: "held-lease",
      languageGroupKey: "held-lease",
      sourceRawS3Key: "raw-held-lease",
      sourceRawContentType: "application/xml",
    });
  const idsFile = path.join(directory, "held-lease.txt");
  await Bun.write(idsFile, id);
  const stop = new AbortController();
  const run = rejectionOf(
    runEcjFormexRefresh({
      publisherGate: getPublisherRequestGate(),
      ingestionDb: handles().ingestionDb,
      sourceId: source.id,
      idsFile,
      resultsOut: path.join(directory, "held-lease.jsonl"),
      apply: true,
      signal: stop.signal,
      acquireBatch: async () => {
        setImmediate(() => {
          stop.abort(new DOMException("stopped", "AbortError"));
        });
        return await Promise.resolve(null);
      },
    }),
  );
  // The wait itself is five seconds, so within this limit only the stop ends it.
  expect(
    await settledWithin(run, {
      description: "the wait for the lease ends with the stop",
      timeoutMs: 4000,
    }),
  ).toHaveProperty("name", "AbortError");
});

test("the refetch's plan opens no session, and its apply run asks for the lease under the lane", async () => {
  const before = await stored();
  expect(await refetch("--celex", "62021CJ0128")).toBe(0);
  expect(doors.lane).not.toHaveBeenCalled();
  expect(doors.readOnly).not.toHaveBeenCalled();
  expect(doors.holdLease).not.toHaveBeenCalled();
  expect(await stored()).toEqual(before);

  // A source somebody else is ingesting, so the run ends before the publisher.
  doors.holdLease.mockResolvedValue(null);
  const refusal = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(await refetch("--celex", "62021CJ0128", "--apply")).toBe(1);
  } finally {
    refusal.mockRestore();
  }
  expect(doors.lane).toHaveBeenCalledTimes(1);
  expect(doors.holdLease).toHaveBeenCalledTimes(1);
  expect(released).toBe(1);
});

test("the replay's dry run takes no lane or lease, and its apply run takes both", async () => {
  const before = await stored();
  expect(await replayExitCode("--all")).toBe(0);
  expect(doors.readOnly).toHaveBeenCalledTimes(1);
  expect(doors.lane).not.toHaveBeenCalled();
  expect(doors.withLease).not.toHaveBeenCalled();
  expect(await stored()).toEqual(before);

  expect(await replayExitCode("--all", "--apply")).toBe(0);
  expect(doors.lane).toHaveBeenCalledTimes(1);
  expect(doors.withLease).toHaveBeenCalledTimes(1);
});

test("the citation recheck's dry run takes no lane, and its writing run does", async () => {
  await storeRelabelledCitation("reject A 12/2020");
  const recheck = ["--recheck", "--language", "en"];
  const before = await stored();
  expect(
    await exitCodeOf(
      async () => await runCitationClassification([...recheck, "--dry-run"]),
    ),
  ).toBe(0);
  expect(doors.readOnly).toHaveBeenCalledTimes(1);
  expect(doors.lane).not.toHaveBeenCalled();
  expect(await stored()).toEqual(before);

  expect(
    await exitCodeOf(async () => await runCitationClassification(recheck)),
  ).toBe(0);
  expect(doors.lane).toHaveBeenCalledTimes(1);
  expect(await storedPolarities()).toEqual(["negative"]);
});

test("a dry run of the citation classifier refuses to seed rules", async () => {
  const refusal = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(
      await exitCodeOf(
        async () => await runCitationClassification(["--seed", "--dry-run"]),
      ),
    ).toBe(1);
  } finally {
    refusal.mockRestore();
  }
  expect(doors.readOnly).not.toHaveBeenCalled();
  expect(doors.lane).not.toHaveBeenCalled();
});

test("the form repair's preview takes no lane, and applying it does", async () => {
  await storeRelabelledCitation("compare A 12/2020");
  const plan = path.join(directory, "form-plan.json");
  const before = await stored();
  await runFormCitationRepair(["--language", "en", "--output", plan]);
  expect(doors.readOnly).toHaveBeenCalledTimes(1);
  expect(doors.lane).not.toHaveBeenCalled();
  expect(await stored()).toEqual(before);

  await runFormCitationRepair(["--apply", plan]);
  expect(doors.lane).toHaveBeenCalledTimes(1);
  expect(await storedPolarities()).toEqual(["neutral"]);
});

test("the sheet number survey takes no lane, and the normalization does", async () => {
  await database().insert(caseLawDecisions).values({
    sourceId: source.id,
    caseNumber: "11 C 153/2025-28",
    citationKey: "11c/153/2025-28",
    sourceDocumentId: "doc-1",
    court: "Krajský soud",
    country: "CZE",
    language: "cs",
    slug: "with-sheet",
    languageGroupKey: "with-sheet",
  });
  const survey = spyOn(console, "info").mockImplementation(() => undefined);
  const before = await stored();
  try {
    expect(
      await exitCodeOf(
        async () => await runSheetNumberNormalization(["--dry-run"]),
      ),
    ).toBe(0);
    expect(doors.readOnly).toHaveBeenCalledTimes(1);
    expect(doors.lane).not.toHaveBeenCalled();
    expect(await stored()).toEqual(before);

    expect(
      await exitCodeOf(async () => await runSheetNumberNormalization([])),
    ).toBe(0);
  } finally {
    survey.mockRestore();
  }
  expect(doors.lane).toHaveBeenCalledTimes(1);
  expect((await stored()).decisions.map((row) => row.caseNumber)).toEqual([
    "11 C 153/2025",
  ]);
});
