import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, getColumns, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { compareCodeUnit } from "@stll/collation";
import { TimeoutError } from "@stll/concurrency/with-timeout";
import { defaultConfig, type Verdict } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import { prepareBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  bulkLoadDoorOutcome,
  type BulkLoadRunOptions,
  type BulkLoadWriteDoor,
  runBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/runner";
import {
  mapObjects,
  planRecordedClusters,
  quarantinedCluster,
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { columnWidth } from "@/api/lib/db/column-width";
import { CorpusPackError } from "@/api/lib/legal-search/corpus-pack";
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What a run must prove: it loads a whole part from where each shard's
 * ledger stands, so a run killed mid-part resumes without loading anything
 * twice; a chunk that overran its lease is halved, and one that still
 * overruns at the floor stops the run; the shared load governor's stop
 * stops it before any decision is written; a dry run writes nothing; and
 * once every shard is loaded, only disposable loaded files are tagged and each
 * shard marked.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000d01",
);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let part: Awaited<ReturnType<typeof writeTestPart>>;
let planned: PlannedBulkDecision[];

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = transactionScopedDb(db);
  planned = await planRecordedClusters(SOURCE_ID);
  // Two shards, the second with a quarantined cluster beside its decisions.
  part = await writeTestPart({
    shards: [
      planned.slice(0, 4),
      [...planned.slice(4), quarantinedCluster("9005678")],
    ],
  });
});

afterAll(async () => {
  await client.close();
});

/** Forget every load: its ledger, reservations and rows. */
const clearLoads = async () => {
  await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
  await db.delete(caseLawBulkLoadShards).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
};

beforeEach(async () => {
  await clearLoads();
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: courtListenerImport.key,
    name: "CourtListener",
  });
});

const DECISIONS = () =>
  planned.filter(({ type }) => type === "admitted").length;

const landing: typeof putCorpusPacks = async () =>
  await Promise.resolve(Result.ok(undefined));

const folded = {
  outcome: "done",
  deltas: 4,
  calendarDeltas: 3,
  steps: 1,
} as const;
const lane = { foldPopulation: async () => await Promise.resolve(folded) };
const withFold =
  (
    foldPopulation: typeof lane.foldPopulation,
    signal = new AbortController().signal,
  ): BulkLoadWriteDoor =>
  async (work) =>
    bulkLoadDoorOutcome({
      status: "ran",
      laneMs: 0,
      sessionOpenMs: 0,
      value: await work(scopedDb, signal, { foldPopulation }),
    });
const overran = () =>
  bulkLoadDoorOutcome({
    status: "overran",
    workTimeoutMs: 1000,
    laneMs: 0,
    sessionOpenMs: 0,
  });
const busyLane = () =>
  bulkLoadDoorOutcome({
    status: "busy",
    holder: null,
    laneMs: 0,
    sessionOpenMs: 0,
  });
const opened = withFold(lane.foldPopulation);

const trackingFolds = () => {
  let calls = 0;
  return {
    calls: () => calls,
    write: withFold(async () => {
      calls += 1;
      return await lane.foldPopulation();
    }),
  };
};

const NORMAL: Verdict = { kind: "normal", signals: [] };

/** A run's options over the test part, its clock moved only by its sleeps. */
const runOptions = (
  overrides: Partial<BulkLoadRunOptions> = {},
): BulkLoadRunOptions & {
  logs: { event: string; fields: Record<string, unknown> }[];
  tagged: string[];
} => {
  let now = 1_000_000;
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const tagged: string[] = [];
  return {
    objects: part.store,
    tagLoaded: async (key, versionId) => {
      expect(versionId).toBe("original");
      tagged.push(key);
      return await Promise.resolve("tagged" as const);
    },
    readExtractManifest: part.readExtractManifest,
    outputBucket: "fixture-output",
    outputPrefix: TEST_OUTPUT_PREFIX,
    extract: TEST_EXTRACT,
    part: TEST_PART,
    leftOutSha256: null,
    sourceId: SOURCE_ID,
    adapterKey: courtListenerImport.key,
    jurisdiction: courtListenerImport.country,
    mode: "canonical",
    writes: "insert",
    read: scopedDb,
    write: opened,
    putPacks: landing,
    priorRows: null,
    prepare: prepareBulkChunk,
    readFreeStorage: async () =>
      await Promise.resolve({ type: "available", freeBytes: 10 ** 15 }),
    governor: {
      readVerdict: async () => await Promise.resolve(NORMAL),
      config: { ...defaultConfig, busyWindows: [], maxHeldMs: 10 * 60_000 },
      clock: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        await Promise.resolve();
      },
    },
    chunking: { initial: 3, floor: 1, attempts: 3, leaseBudgetMs: 60_000 },
    dryRun: false,
    log: (event, fields) => {
      logs.push({ event, fields });
    },
    ...overrides,
    logs,
    tagged,
  };
};

const expectBookkeepingOverrun = async ({
  phase,
  shardId,
}: {
  phase: "shard-open" | "finalization";
  shardId: string;
}) => {
  let overruns = 0;
  const timedOut = runOptions({
    write: async (work) => {
      overruns += 1;
      await opened(work);
      return overran();
    },
  });
  expect(await runBulkLoadPart(timedOut)).toMatchObject({
    type: "stopped",
    summary: { shardsMarked: Number(phase === "finalization") },
    stop: {
      type: "bookkeeping-overran",
      phase,
      shardId,
    },
  });
  expect(overruns).toBe(1);
};

const storedDocuments = async () =>
  (
    await db
      .select({ sourceDocumentId: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
  )
    .map(({ sourceDocumentId }) => sourceDocumentId)
    .toSorted((left, right) => compareCodeUnit(left ?? "", right ?? ""));

const ledger = async () =>
  await db
    .select({
      shardId: caseLawBulkLoadShards.shardId,
      nextRecord: caseLawBulkLoadShards.nextRecord,
      inserted: caseLawBulkLoadShards.inserted,
      loaded: sql<boolean>`${caseLawBulkLoadShards.loadedAt} IS NOT NULL`,
      marked: sql<boolean>`${caseLawBulkLoadShards.objectsMarkedAt} IS NOT NULL`,
    })
    .from(caseLawBulkLoadShards)
    .orderBy(caseLawBulkLoadShards.shardId);

const plannedDocuments = () =>
  planned
    .flatMap((decision) =>
      decision.type === "admitted" ? [decision.record.sourceDocumentId] : [],
    )
    .toSorted();

test("only bounded insert writes can run with a decision limit", async () => {
  for (const options of [
    runOptions({ maxDecisions: 1, dryRun: true }),
    ...[0, -1, 1.5, 501].map((maxDecisions) => runOptions({ maxDecisions })),
  ]) {
    expect(String(await rejectionOf(runBulkLoadPart(options)))).toContain(
      "--max-decisions",
    );
  }
  expect(await ledger()).toEqual([]);
});

const expectReported = async ({ logs }: ReturnType<typeof runOptions>) => {
  const logged = logs
    .filter(({ event }) => event === "case_law.bulk_load.decision_inserted")
    .map(({ fields }) => fields["decisionId"]);
  const stored = await db
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions);
  expect(logged).toHaveLength(stored.length);
  expect(logged).toEqual(expect.arrayContaining(stored.map(({ id }) => id)));
};

test("a part shorter than the limit reports every insert", async () => {
  const run = runOptions({ maxDecisions: DECISIONS() + 1 });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  await expectReported(run);
});

test("a governor stop after one chunk retains its insert report", async () => {
  const folds = trackingFolds();
  const run = runOptions({ maxDecisions: 4, write: folds.write });
  const held: Verdict = { kind: "stop", signals: [] };
  run.governor.readVerdict = async () =>
    await Promise.resolve(folds.calls() ? held : NORMAL);
  expect(await runBulkLoadPart(run)).toMatchObject({
    stop: { type: "governor-stopped" },
    summary: { inserted: 3 },
  });
  await expectReported(run);
});

const interruptions = (["insert", "replace"] as const).flatMap((writes) =>
  [3, undefined].flatMap((maxDecisions) =>
    ["before commit", "after commit", "lost reply", "ledger-moved"].map(
      (scenario) => ({ writes, maxDecisions, scenario }),
    ),
  ),
);
interruptions.push(
  { writes: "insert", maxDecisions: 3, scenario: "writer before open" },
  { writes: "insert", maxDecisions: undefined, scenario: "throw" },
);
test.each(interruptions)(
  "accounts for committed rows %j",
  async ({ writes, maxDecisions, scenario }) => {
    const priorRows = {
      prefix: "fixture/prior/",
      put: async () => await Promise.resolve(),
    };
    const options = runOptions({ writes, priorRows });
    if (scenario === "throw") {
      options.chunking.initial = 1;
    }
    const current = isNotNull(caseLawDecisions.parserVersion);
    const writtenRows = async () => await db.$count(caseLawDecisions, current);
    let calls = 0;
    let competing = 0;
    const write: BulkLoadWriteDoor = async (work) => {
      if (++calls !== (scenario === "writer before open" ? 1 : 2)) {
        return await opened(work);
      }
      if (scenario === "before commit") {
        return overran();
      }
      if (scenario === "ledger-moved" || scenario === "writer before open") {
        let turns = 0;
        const other = await runBulkLoadPart({
          ...runOptions({ writes, priorRows }),
          write: async (task) =>
            ++turns <= 2 ? await opened(task) : busyLane(),
        });
        if (other.type !== "stopped") {
          return expect.unreachable();
        }
        competing = other.summary.decisions;
        return await opened(work);
      }
      const loseReply: ScopedDb = async (fn) => {
        const value = await scopedDb(fn);
        if ((await writtenRows()) > 0) {
          throw new DOMException("Commit timed out", "TimeoutError");
        }
        return value;
      };
      const deadline = new AbortController();
      await work(
        scenario === "lost reply" ? loseReply : scopedDb,
        deadline.signal,
        lane,
      );
      deadline.abort(new DOMException("Lane work timed out", "TimeoutError"));
      if (scenario === "throw") {
        deadline.signal.throwIfAborted();
      }
      return overran();
    };
    const limit = maxDecisions === undefined ? {} : { maxDecisions };
    const run = { ...options, ...limit, write };
    if (writes === "replace" && maxDecisions !== undefined) {
      expect(String(await rejectionOf(runBulkLoadPart(run)))).toContain(
        "--max-decisions",
      );
      expect(await storedDocuments()).toEqual([]);
      return;
    }
    if (writes === "replace") {
      expect((await runBulkLoadPart(runOptions())).type).toBe("loaded");
      await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
      await db.delete(caseLawBulkLoadShards).where(sql`true`);
      await db
        .update(caseLawDecisions)
        .set({ parserVersion: null })
        .where(sql`true`);
    }
    const result = await runBulkLoadPart(run);
    if (result.type === "surveyed") {
      expect.unreachable();
    }
    const unreported =
      result.type === "stopped" && result.stop.type === "unreported-commit"
        ? result.stop
        : null;
    const contested = scenario === "ledger-moved" && maxDecisions === undefined;
    if (scenario === "lost reply" || (competing > 0 && !contested)) {
      expect(unreported).toEqual({
        type: "unreported-commit",
        shardId: `${TEST_PART}-00000`,
        fromRecord: 0,
        toRecord: 3,
      });
      expect(result.summary).toMatchObject({
        inserted: 0,
        refusedTries: 0,
        refusedWalBytes: 0,
      });
      expect(run.tagged).toEqual([]);
    } else if (maxDecisions === undefined) {
      expect(result.type).toBe("loaded");
    } else {
      expect(result).toMatchObject({ stop: { type: "limit-reached" } });
    }
    if (contested) {
      expect(result.summary.refusedTries).toBe(1);
      expect(options.logs).toContainEqual({
        event: "case_law.bulk_load.chunk_retried",
        fields: expect.objectContaining({ reason: "ledger-moved" }),
      });
    }
    const written = await writtenRows();
    expect(
      result.summary.decisions +
        (unreported ? unreported.toRecord - unreported.fromRecord : competing),
    ).toBe(written);
    expect(await runBulkLoadPart(options)).toMatchObject({
      type: "loaded",
      summary: { decisions: DECISIONS() - written },
    });
    expect(await storedDocuments()).toEqual(plannedDocuments());
  },
);

test.each([1, 2])(
  "a lane overrun uses the attempted limit of %i",
  async (maxDecisions) => {
    let calls = 0;
    const run = runOptions({
      maxDecisions,
      write: async (work) => (++calls === 1 ? await opened(work) : overran()),
      chunking: { ...runOptions().chunking, initial: 8 },
    });
    expect(await runBulkLoadPart(run)).toMatchObject({
      type: "stopped",
      stop: { type: "floor-overran", size: 1, fromRecord: 0 },
      summary: { inserted: 0, refusedTries: maxDecisions },
    });
    expect(
      run.logs
        .filter(({ event }) => event === "case_law.bulk_load.chunk_halved")
        .map(({ fields }) => [fields["size"], fields["nextSize"]]),
    ).toEqual(maxDecisions === 1 ? [] : [[2, 1]]);
    expect(await storedDocuments()).toEqual([]);
  },
);

test("each insert limit stops at its ledger position and resumes through finalization", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values({ id: sourceId, adapterKey: "test-other", name: "Other" });
  const neighbor = {
    id: createSafeId<"caseLawDecision">(),
    sourceId,
    caseNumber: "No. 99-1",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: courtListenerImport.country,
    language: "en",
  };
  const rows = async () =>
    await db
      .select({
        decisionId: caseLawDecisions.id,
        sourceId: caseLawDecisions.sourceId,
        sourceDocumentId: caseLawDecisions.sourceDocumentId,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, SOURCE_ID));
  const other = async () =>
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, neighbor.id));
  const full = runOptions();
  expect((await runBulkLoadPart(full)).type).toBe("loaded");
  const expected = await ledger();
  expect(DECISIONS()).toBeGreaterThan(4);
  for (let maxDecisions = 1; maxDecisions <= DECISIONS(); maxDecisions += 1) {
    await clearLoads();
    await db.insert(caseLawDecisions).values(neighbor);
    const original = await other();
    const pilot = runOptions({ maxDecisions });
    expect(await runBulkLoadPart(pilot)).toMatchObject({
      type: "stopped",
      stop: { type: "limit-reached" },
      summary: { inserted: maxDecisions },
    });
    expect(pilot.tagged).toEqual([]);
    expect(pilot.logs.map(({ event }) => event)).not.toContain(
      "case_law.bulk_load.part_loaded",
    );
    const progress = await ledger();
    expect(progress.reduce((n, shard) => n + shard.nextRecord, 0)).toBe(
      maxDecisions,
    );
    expect(progress.some(({ marked }) => marked)).toBe(false);
    const written = await rows();
    expect(written).toHaveLength(maxDecisions);
    const logged = pilot.logs
      .filter(({ event }) => event === "case_law.bulk_load.decision_inserted")
      .map(({ fields }) => fields);
    expect(logged).toHaveLength(maxDecisions);
    expect(logged).toEqual(expect.arrayContaining(written));
    const resume = runOptions();
    expect((await runBulkLoadPart(resume)).type).toBe("loaded");
    expect(await ledger()).toEqual(expected);
    expect(resume.tagged.toSorted()).toEqual(full.tagged.toSorted());
    const all = await rows();
    expect(all).toEqual(expect.arrayContaining(written));
    expect(
      all
        .map(({ sourceDocumentId }) => sourceDocumentId ?? "")
        .toSorted(compareCodeUnit),
    ).toEqual(plannedDocuments());
    expect(await other()).toEqual(original);
  }
});

test("each invocation counts only its own records, including skips", async () => {
  const seed = await writeTestPart({
    shards: [planned.slice(0, 1)],
    claim: { runId: "run-seed" },
  });
  const prior = runOptions({
    objects: seed.store,
    readExtractManifest: seed.readExtractManifest,
  });
  expect((await runBulkLoadPart(prior)).type).toBe("loaded");
  const first = runOptions({ maxDecisions: 2 });
  expect(await runBulkLoadPart(first)).toMatchObject({
    type: "stopped",
    stop: { type: "limit-reached" },
    summary: { inserted: 1, excepted: 1 },
  });
  expect(
    first.logs.filter(
      ({ event }) => event === "case_law.bulk_load.decision_inserted",
    ),
  ).toHaveLength(1);
  expect(await runBulkLoadPart(runOptions({ maxDecisions: 2 }))).toMatchObject({
    type: "stopped",
    stop: { type: "limit-reached" },
    summary: { inserted: 2 },
  });
  expect(await storedDocuments()).toHaveLength(4);
  expect((await runBulkLoadPart(runOptions())).type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
});

test("committed chunks report the pre-write intervals from the clock and lane", async () => {
  let now = 1_000_000;
  const run = runOptions({
    governor: {
      ...runOptions().governor,
      clock: () => now,
      readVerdict: async () => {
        now += 3;
        return NORMAL;
      },
    },
    write: async (work) => {
      now += 7;
      const value = await work(scopedDb, new AbortController().signal, lane);
      now += 11;
      return bulkLoadDoorOutcome({
        status: "ran",
        value,
        laneMs: 7,
        sessionOpenMs: 13,
      });
    },
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  const chunks = run.logs.filter(
    ({ event }) => event === "case_law.bulk_load.chunk_committed",
  );
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.at(0)?.fields).toMatchObject({
    admissionMs: 3,
    interChunkMs: null,
  });
  expect(chunks.at(1)?.fields).toMatchObject({
    admissionMs: 3,
    interChunkMs: 24,
  });
  for (const { fields } of chunks) {
    expect(fields).toMatchObject({ laneMs: 7, sessionOpenMs: 13 });
    for (const key of [
      "admissionMs",
      "prepareMs",
      "laneMs",
      "sessionOpenMs",
      "recheckMs",
    ]) {
      expect(Number.isFinite(fields[key])).toBe(true);
      expect(Number(fields[key])).toBeGreaterThanOrEqual(0);
    }
  }
});

test("a run killed after a committed chunk resumes from the ledger, loads every decision once, then tags the part", async () => {
  let calls = 0;
  // The task dies right after its third write committed, before it hears back.
  const dying: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    const value = await work(scopedDb, new AbortController().signal, lane);
    if (calls === 3) {
      throw new Error("The task was stopped");
    }
    return bulkLoadDoorOutcome({
      status: "ran",
      value,
      laneMs: 0,
      sessionOpenMs: 0,
    });
  };
  const killed = runOptions({ write: dying });
  expect(String(await rejectionOf(runBulkLoadPart(killed)))).toContain(
    "A bulk load chunk failed",
  );
  const loadedBefore = (await storedDocuments()).length;
  expect(loadedBefore).toBeGreaterThan(0);
  expect(loadedBefore).toBeLessThan(DECISIONS());
  expect(killed.tagged).toEqual([]);

  const resumed = runOptions();
  const outcome = await runBulkLoadPart(resumed);
  expect(outcome.type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
  if (outcome.type === "loaded") {
    expect(outcome.summary.inserted).toBe(DECISIONS() - loadedBefore);
    expect(outcome.summary.shardsMarked).toBe(2);
    expect(outcome.summary.chunkMsP95).not.toBeNull();
    expect(outcome.summary.walBytes).toBeGreaterThan(0);
  }
  expect(await ledger()).toEqual([
    expect.objectContaining({ loaded: true, marked: true }),
    expect.objectContaining({ loaded: true, marked: true }),
  ]);
  // The manifest and quarantine are evidence, including for a resumed load.
  expect(resumed.tagged.toSorted()).toEqual(
    [...part.objects.keys()]
      .filter((objectKey) =>
        /\/(decisions\.jsonl\.zst|[^/]+-00000\/members\.bin)$/u.test(objectKey),
      )
      .toSorted(),
  );
  // A run of a loaded, tagged part writes and tags nothing more, and reads
  // no loaded shard's decisions again.
  const read: string[] = [];
  const again = runOptions({
    objects: {
      read: async (objectKey) => {
        read.push(objectKey);
        return await part.store.read(objectKey);
      },
      list: part.store.list,
    },
  });
  expect((await runBulkLoadPart(again)).type).toBe("loaded");
  expect(again.tagged).toEqual([]);
  expect(read.filter((objectKey) => objectKey.endsWith(".jsonl.zst"))).toEqual(
    [],
  );
  // A loaded shard whose manifest changed since is checked, not skipped: its
  // ledger refuses it, and nothing is tagged.
  const changed = new Map(
    [...part.objects].map(([objectKey, bytes]) => [
      objectKey,
      objectKey.endsWith(`/${TEST_PART}-00000/shard.json`)
        ? new Uint8Array([...bytes, 0x20])
        : bytes,
    ]),
  );
  for (const dryRun of [false, true]) {
    const rewritten = runOptions({ objects: mapObjects(changed), dryRun });
    expect(await runBulkLoadPart(rewritten)).toMatchObject({
      type: "stopped",
      stop: { type: "refused", refusal: { type: "ledger-mismatch" } },
    });
    expect(rewritten.tagged).toEqual([]);
  }
});

test("a record its columns cannot hold is set aside once, its part loads, and a resumed run does not read it again", async () => {
  const width = columnWidth(getColumns(caseLawDecisions).sourceUrl.length);
  const sourceUrl = `https://www.courtlistener.com/${"a".repeat(width)}`;
  const admitted = planned.flatMap((decision) =>
    decision.type === "admitted" ? [decision] : [],
  );
  const [first, taken, ...rest] = admitted;
  if (first === undefined || taken === undefined) {
    expect.unreachable();
  }
  const overlong = taken.record.sourceDocumentId;
  const written = await writeTestPart({
    shards: [
      [
        first,
        {
          ...taken,
          record: {
            ...taken.record,
            row: { ...taken.record.row, sourceUrl },
          },
        },
        ...rest,
      ],
    ],
  });
  const reads = {
    objects: written.store,
    readExtractManifest: written.readExtractManifest,
  };
  let preparing: string[] = [];
  const prepare: typeof prepareBulkChunk = async (chunk) => {
    preparing.push(
      ...chunk.records.map(({ record }) => record.sourceDocumentId),
    );
    return await prepareBulkChunk(chunk);
  };
  // The task dies once the chunk holding the record committed.
  const dying: BulkLoadWriteDoor = async (work) => {
    const value = await work(scopedDb, new AbortController().signal, lane);
    if ((await storedDocuments()).length > 0) {
      throw new Error("The task was stopped");
    }
    return bulkLoadDoorOutcome({
      status: "ran",
      value,
      laneMs: 0,
      sessionOpenMs: 0,
    });
  };
  const killed = runOptions({ ...reads, prepare, write: dying });
  expect(String(await rejectionOf(runBulkLoadPart(killed)))).toContain(
    "A bulk load chunk failed",
  );
  expect(preparing).toContain(overlong);
  // Named before the commit, so the stopped task's log has it; never its text.
  expect(
    killed.logs.filter(
      ({ event }) => event === "case_law.bulk_load.record_overlong",
    ),
  ).toEqual([
    {
      event: "case_law.bulk_load.record_overlong",
      fields: {
        shardId: `${TEST_PART}-00000`,
        line: 1,
        bound: "case_law_decisions.source_url",
        unit: "characters",
        size: sourceUrl.length,
        maximum: width,
      },
    },
  ]);

  preparing = [];
  const resumed = runOptions({ ...reads, prepare });
  expect((await runBulkLoadPart(resumed)).type).toBe("loaded");
  expect(resumed.tagged).toEqual([]);
  expect(preparing.length).toBeGreaterThan(0);
  expect(preparing).not.toContain(overlong);
  expect(
    resumed.logs.filter(
      ({ event }) => event === "case_law.bulk_load.record_overlong",
    ),
  ).toEqual([]);
  expect(await storedDocuments()).toEqual(
    plannedDocuments().filter((id) => id !== overlong),
  );
  expect(
    await db
      .select({
        line: caseLawBulkLoadExceptions.line,
        sourceDocumentId: caseLawBulkLoadExceptions.sourceDocumentId,
        kind: caseLawBulkLoadExceptions.kind,
      })
      .from(caseLawBulkLoadExceptions),
  ).toEqual([{ line: 1, sourceDocumentId: overlong, kind: "field-overlong" }]);
  expect(await ledger()).toEqual([
    {
      shardId: `${TEST_PART}-00000`,
      nextRecord: admitted.length,
      inserted: admitted.length - 1,
      loaded: true,
      marked: true,
    },
  ]);
  // A dry run counts it with the kinds a load would set aside.
  await clearLoads();
  const survey = await runBulkLoadPart(runOptions({ ...reads, dryRun: true }));
  expect(survey).toMatchObject({
    survey: {
      loadable: admitted.length - 1,
      exceptions: { "field-overlong": 1 },
    },
  });
});

test("cleanup retains an unrelated sibling and a pack shared with quarantine", async () => {
  const held = quarantinedCluster("9005678");
  const decision = planned.find((item) => item.type === "admitted");
  if (held.type !== "quarantined" || !decision) {
    throw new Error("Expected an admitted record and a quarantine record");
  }
  const shared = await writeTestPart({
    shards: [
      [
        decision,
        {
          type: "quarantined",
          record: { ...held.record, raw: decision.record.raw },
        },
      ],
    ],
  });
  const key = [...shared.objects.keys()].find((name) =>
    name.endsWith("/decisions.jsonl.zst"),
  );
  if (!key) {
    throw new Error("Expected a decisions file");
  }
  shared.objects.set(`${key}.extra`, new Uint8Array([1]));
  const run = runOptions({
    objects: shared.store,
    readExtractManifest: shared.readExtractManifest,
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(run.tagged).toEqual([key]);
});

test("restart after one tag keeps the original inventory and reports a changed version", async () => {
  const interruption = new Error("Tag checkpoint interrupted");
  const tags = new Map<string, string>();
  const first = runOptions({
    tagLoaded: async (key, version) => {
      if (tags.size) {
        throw interruption;
      }
      tags.set(key, version);
      return await Promise.resolve("tagged" as const);
    },
  });
  expect(await rejectionOf(runBulkLoadPart(first))).toBe(interruption);
  expect(tags.size).toBe(1);
  const resumed = runOptions({
    tagLoaded: async (key, version) => {
      expect(version).toBe("original");
      return await Promise.resolve(
        tags.has(key) ? ("tagged" as const) : ("changed-version" as const),
      );
    },
  });
  expect(await runBulkLoadPart(resumed)).toMatchObject({
    type: "stopped",
    stop: { message: expect.stringContaining("changed-version") },
  });
  expect(await ledger()).toMatchObject([{ marked: false }, { marked: false }]);
  const retry = runOptions();
  expect((await runBulkLoadPart(retry)).type).toBe("loaded");
  expect(retry.tagged).toHaveLength(3);
});

test.each([null, "", "  ", "null"])(
  "missing version %s in the last shard refuses before any writes",
  async (versionId) => {
    const run = runOptions({
      objects: {
        list: part.store.list,
        read: async (key) => {
          const file = await part.store.read(key);
          return file && key.endsWith(`${TEST_PART}-00001/members.bin`)
            ? { bytes: file.bytes, versionId }
            : file;
        },
      },
    });
    expect(await runBulkLoadPart(run)).toMatchObject({
      type: "stopped",
      stop: { message: expect.stringContaining("missing-version") },
    });
    expect(run.tagged).toEqual([]);
    expect(await storedDocuments()).toEqual([]);
    expect(await ledger()).toEqual([]);
  },
);

test("preflight reuses the admitted manifest version", async () => {
  const heads: string[] = [];
  const run = runOptions({
    objects: {
      ...part.store,
      headVersion: async (key) => {
        heads.push(key);
        return await Promise.resolve("original");
      },
    },
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(heads).toHaveLength(6);
  expect(heads.some((key) => key.endsWith("shard.json"))).toBe(false);
});

const pauseFirstShard = async () => {
  let writes = 0;
  const run = runOptions({
    write: async (work) => {
      if (++writes >= 3) {
        return busyLane();
      }
      return await opened(work);
    },
  });
  expect((await runBulkLoadPart(run)).type).toBe("stopped");
  expect(await ledger()).toMatchObject([{ nextRecord: 3, loaded: false }]);
};

test.each(["identical", "different"])(
  "resume pins the first read after replacement with %s bytes",
  async (mode) => {
    await pauseFirstShard();
    const seen: string[] = [];
    const run = runOptions({
      objects: {
        list: part.store.list,
        read: async (key, version) => {
          const file = await part.store.read(key);
          if (!file || !key.includes(`/${TEST_PART}-00000/`)) {
            return file;
          }
          if (version === "original") {
            seen.push(key);
            return file;
          }
          return {
            versionId: "replacement",
            bytes: mode === "identical" ? file.bytes : new Uint8Array(),
          };
        },
      },
      tagLoaded: async () => await Promise.resolve("changed-version" as const),
    });
    expect(await runBulkLoadPart(run)).toMatchObject({
      type: "stopped",
      stop: { message: expect.stringContaining("changed-version") },
    });
    expect(new Set(seen).size).toBe(4);
    expect(await storedDocuments()).toEqual(plannedDocuments());
  },
);

const checkpoint = caseLawBulkLoadShards.finalization;
test.each(["null", "missing", "absent-member", "null-member"])(
  "legacy %s resumes an open shard and retains a loaded one",
  async (mode) => {
    await pauseFirstShard();
    const legacy = new Map([
      ["null", null],
      ["missing", sql`${checkpoint} - 'versions'`],
      ["absent-member", sql`${checkpoint} #- '{versions,members}'`],
      [
        "null-member",
        sql`jsonb_set(${checkpoint},'{versions,members}','null'::jsonb)`,
      ],
    ]).get(mode);
    if (legacy === undefined) {
      expect.unreachable();
    }
    await db
      .update(caseLawBulkLoadShards)
      .set({ finalization: legacy })
      .where(sql`true`);
    const interrupted = runOptions({
      tagLoaded: async () => await Promise.resolve("changed-version" as const),
    });
    expect(await runBulkLoadPart(interrupted)).toMatchObject({
      type: "stopped",
      stop: { message: expect.stringContaining("changed-version") },
    });
    const snapshots = await db
      .select({ checkpoint })
      .from(caseLawBulkLoadShards);
    expect(
      snapshots.every(
        (row) => row.checkpoint?.versions?.members === "original",
      ),
    ).toBe(true);
    await db
      .update(caseLawBulkLoadShards)
      .set({ finalization: legacy })
      .where(sql`true`);
    const resumed = runOptions();
    expect((await runBulkLoadPart(resumed)).type).toBe("loaded");
    expect(resumed.tagged).toEqual([]);
    expect(
      await db.select({ checkpoint }).from(caseLawBulkLoadShards),
    ).toMatchObject([
      { checkpoint: { outcome: "retained-unversioned" } },
      { checkpoint: { outcome: "retained-unversioned" } },
    ]);
    expect(await runBulkLoadPart(runOptions())).toMatchObject({
      type: "loaded",
      summary: { shardsMarked: 0 },
    });
  },
);

test("marked checkpoints need no inventory and expired objects count as cleaned", async () => {
  const run = runOptions({
    tagLoaded: async () => await Promise.resolve("expired" as const),
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(
    run.logs.flatMap(({ fields }) =>
      fields["expired"] === undefined ? [] : [fields["expired"]],
    ),
  ).toEqual([2, 1]);
  await db
    .update(caseLawBulkLoadShards)
    .set({ finalization: null })
    .where(sql`true`);
  const resumed = runOptions();
  expect(await runBulkLoadPart(resumed)).toMatchObject({
    type: "loaded",
    summary: { shardsMarked: 0 },
  });
  expect(resumed.tagged).toEqual([]);
});

const resumeFinalization = async (overrun: boolean) => {
  const interruption = new Error("Tagging the second shard was interrupted");
  const firstShard = `/shards/${TEST_PART}-00000/`;
  const initial = runOptions({
    tagLoaded: async (key) => {
      if (!key.includes(firstShard)) {
        throw interruption;
      }
      return await Promise.resolve("tagged" as const);
    },
  });
  expect(await rejectionOf(runBulkLoadPart(initial))).toBe(interruption);
  expect(await ledger()).toMatchObject([
    { loaded: true, marked: true },
    { loaded: true, marked: false },
  ]);

  const held = await runBulkLoadPart(
    runOptions({
      write: async () => await Promise.resolve(busyLane()),
    }),
  );
  expect(held.type === "stopped" ? held.stop : held.type).toEqual({
    type: "bookkeeping-lane-busy",
    phase: "finalization",
    shardId: `${TEST_PART}-00001`,
  });

  const otherPrefix = "other-output/";
  const copied = mapObjects(
    new Map(
      [...part.objects].map(([key, bytes]) => [
        key.startsWith(TEST_OUTPUT_PREFIX)
          ? otherPrefix + key.slice(TEST_OUTPUT_PREFIX.length)
          : key,
        bytes,
      ]),
    ),
  );
  for (const location of [
    { outputBucket: "another-bucket" },
    { outputPrefix: otherPrefix, objects: copied },
  ]) {
    const moved = runOptions(location);
    expect(await runBulkLoadPart(moved)).toMatchObject({
      type: "stopped",
      stop: { type: "refused", refusal: { type: "ledger-mismatch" } },
    });
    expect(moved.tagged).toEqual([]);
  }

  if (overrun) {
    await expectBookkeepingOverrun({
      phase: "finalization",
      shardId: `${TEST_PART}-00001`,
    });
  }

  const remaining = new Map(
    [...part.objects].filter(([key]) => !key.includes(firstShard)),
  );
  let storageReads = 0;
  const resumed = runOptions({
    objects: mapObjects(remaining),
    readFreeStorage: async () => {
      storageReads += 1;
      return await Promise.resolve({
        type: "unavailable",
        reason: "request-failed",
      });
    },
  });
  expect(await runBulkLoadPart(resumed)).toMatchObject({
    type: "loaded",
    summary: { inserted: 0, shardsMarked: overrun ? 0 : 1 },
  });
  expect(resumed.tagged.toSorted()).toEqual(
    overrun
      ? []
      : [...remaining.keys()]
          .filter((key) =>
            /\/(decisions\.jsonl\.zst|[^/]+-00000\/members\.bin)$/u.test(key),
          )
          .toSorted(),
  );
  expect(storageReads).toBe(0);
  expect(await ledger()).toMatchObject([
    { loaded: true, marked: true },
    { loaded: true, marked: true },
  ]);
};
test.each([true, false])(
  "finalization resumes after expiry and refuses a different output location (overrun %s)",
  resumeFinalization,
);

test("a chunk whose reservations lapse after the lease is halved until it fits, and one that overruns at the floor stops the run", async () => {
  /** Cleanup takes a reservation of any chunk staging more than `fits` decisions. */
  const lapsingAbove = (fits: number): typeof putCorpusPacks => {
    // A refused chunk's other reservations stay active until their lease
    // ends: only the ones this transfer covers are its chunk's.
    const earlier = new Set<string>();
    return async () => {
      const active = (
        await db
          .select({ decisionId: caseLawCorpusUploadIntents.decisionId })
          .from(caseLawCorpusUploadIntents)
          .where(
            eq(
              caseLawCorpusUploadIntents.status,
              CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
            ),
          )
      ).filter(({ decisionId }) => !earlier.has(decisionId));
      for (const { decisionId } of active) {
        earlier.add(decisionId);
      }
      const [taken] = active;
      if (active.length > fits && taken !== undefined) {
        await db
          .update(caseLawCorpusUploadIntents)
          .set({
            status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
            nextCleanupAt: sql`now()`,
          })
          .where(eq(caseLawCorpusUploadIntents.decisionId, taken.decisionId));
      }
      return Result.ok(undefined);
    };
  };
  // Every refused chunk took past its lease budget.
  const chunking = { initial: 4, floor: 1, attempts: 3, leaseBudgetMs: 0 };
  const fitting = runOptions({ chunking, putPacks: lapsingAbove(2) });
  const outcome = await runBulkLoadPart(fitting);
  expect(outcome.type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
  expect(
    fitting.logs
      .filter(({ event }) => event === "case_law.bulk_load.chunk_halved")
      .map(({ fields }) => [fields["size"], fields["nextSize"]]),
  ).toEqual([[4, 2]]);
  expect(
    fitting.logs
      .filter(({ event }) => event === "case_law.bulk_load.chunk_committed")
      .every(
        ({ fields }) =>
          Number(fields["toRecord"]) - Number(fields["fromRecord"]) <= 2,
      ),
  ).toBe(true);

  // Nothing fits: the chunk halves to the floor, then stops the run there.
  await clearLoads();
  const never = runOptions({ chunking, putPacks: lapsingAbove(-1) });
  const stopped = await runBulkLoadPart(never);
  expect(stopped.type === "stopped" ? stopped.stop : stopped.type).toEqual({
    type: "floor-overran",
    shardId: `${TEST_PART}-00000`,
    fromRecord: 0,
    size: 1,
  });
  expect(await storedDocuments()).toEqual([]);
});

test("the shared load governor's stop stops the run before any decision is written", async () => {
  const lowBalance: Verdict = {
    kind: "stop",
    signals: [
      {
        indicator: "ebs_balance",
        kind: "stop",
        // Below the test config's hard floor, so the hold is a load hold.
        value: 30,
        threshold: 40,
        observedAt: "2026-01-01T00:00:00.000Z",
        reason: "Minimum byte and IO balance",
      },
    ],
  };
  const held = runOptions({
    governor: {
      ...runOptions().governor,
      readVerdict: async () => await Promise.resolve(lowBalance),
    },
  });
  const outcome = await runBulkLoadPart(held);
  expect(outcome.type === "stopped" ? outcome.stop : outcome.type).toEqual({
    type: "governor-stopped",
    verdict: "stop",
  });
  expect(await storedDocuments()).toEqual([]);
  expect(await db.select().from(caseLawCorpusUploadIntents)).toEqual([]);

  // Every hold before the stop is logged, with the verdict that placed it:
  // the first, then each longer backoff, held since the first.
  const holds = held.logs
    .filter(({ event }) => event === "case_law.bulk_load.governor_held")
    .map(({ fields }) => fields);
  // The test config backs off from 30 s, doubling, and stops at 10 minutes
  // held: the sixth reading, 15.5 minutes in, is the stop, not a hold.
  expect(
    holds.map(({ holdCount, heldMs, holdMs }) => [holdCount, heldMs, holdMs]),
  ).toEqual([
    [1, 0, 30_000],
    [2, 30_000, 60_000],
    [3, 90_000, 120_000],
    [4, 210_000, 240_000],
    [5, 450_000, 480_000],
  ]);
  for (const hold of holds) {
    expect(hold).toMatchObject({
      holdCause: "load",
      verdict: "stop",
      signals: lowBalance.signals,
    });
  }
  // The run's own stop line still follows the last hold.
  expect(held.logs.at(-1)?.event).toBe("case_law.bulk_load.part_stopped");
});

test("a dry run asks the load governor before every chunk and logs how far it read", async () => {
  let asked = 0;
  const quiet = runOptions({
    dryRun: true,
    chunking: { ...runOptions().chunking, initial: 1, floor: 1 },
  });
  const surveyed = await runBulkLoadPart({
    ...quiet,
    governor: {
      ...quiet.governor,
      readVerdict: async () => {
        asked += 1;
        return await Promise.resolve(NORMAL);
      },
    },
  });
  expect(surveyed.type).toBe("surveyed");
  expect(asked).toBe(DECISIONS());
  expect(
    quiet.logs.findLast(
      ({ event }) => event === "case_law.bulk_load.survey_progress",
    )?.fields,
  ).toMatchObject({ decisions: DECISIONS(), partDecisions: DECISIONS() });

  const held = runOptions({ dryRun: true });
  const outcome = await runBulkLoadPart({
    ...held,
    governor: {
      ...held.governor,
      readVerdict: async () =>
        await Promise.resolve({ kind: "stop" as const, signals: [] }),
    },
  });
  expect(outcome.type === "stopped" ? outcome.stop : outcome.type).toEqual({
    type: "governor-stopped",
    verdict: "stop",
  });
  expect(
    held.logs.some(
      ({ event }) => event === "case_law.bulk_load.survey_progress",
    ),
  ).toBe(false);
});

test("a dry run stopped while it asks reads no chunk", async () => {
  const stop = new AbortController();
  const reason = new DOMException("The task was stopped", "AbortError");
  const quiet = runOptions({ dryRun: true, signal: stop.signal });
  let reads = 0;
  const readsWhenAsked: number[] = [];
  const stopping = runBulkLoadPart({
    ...quiet,
    read: async (work) => {
      reads += 1;
      return await quiet.read(work);
    },
    governor: {
      ...quiet.governor,
      readVerdict: async () => {
        readsWhenAsked.push(reads);
        stop.abort(reason);
        return await Promise.resolve(NORMAL);
      },
    },
  });
  expect(await rejectionOf(stopping)).toBe(reason);
  expect(readsWhenAsked).toEqual([reads]);
});

test("a stopped task ends the governor's hold instead of waiting it out", async () => {
  const stop = new AbortController();
  const reason = new DOMException("The task was stopped", "AbortError");
  let verdicts = 0;
  const held = runOptions({
    governor: {
      ...runOptions().governor,
      readVerdict: async () => {
        verdicts += 1;
        return await Promise.resolve<Verdict>({ kind: "stop", signals: [] });
      },
      // A sleep that never ends on its own, as a long hold's would not; the
      // task is stopped while it is pending.
      sleep: async () => {
        queueMicrotask(() => {
          stop.abort(reason);
        });
        await Promise.withResolvers<undefined>().promise;
      },
    },
    signal: stop.signal,
  });
  expect(await rejectionOf(runBulkLoadPart(held))).toBe(reason);
  expect(verdicts).toBe(1);
  expect(await storedDocuments()).toEqual([]);
});

test("a dry run checks and surveys the part and writes nothing", async () => {
  let writes = 0;
  const dry = runOptions({
    dryRun: true,
    write: async (work) => {
      writes += 1;
      return await opened(work);
    },
  });
  const observationOrder = async () =>
    (
      await db
        .select({ order: caseLawSources.observationOrder })
        .from(caseLawSources)
    ).at(0)?.order;
  const orderBefore = await observationOrder();
  const outcome = await runBulkLoadPart(dry);
  expect(outcome.type === "surveyed" ? outcome.survey : outcome).toEqual({
    shards: 2,
    decisions: DECISIONS(),
    writes: "insert",
    loadable: DECISIONS(),
    exceptions: {},
    quarantined: expect.objectContaining({
      "map/no-usable-text": expect.any(Number),
    }),
  });
  expect(writes).toBe(0);
  expect(dry.tagged).toEqual([]);
  expect(await storedDocuments()).toEqual([]);
  expect(await ledger()).toEqual([]);
  expect(await observationOrder()).toBe(orderBefore);
});

test("a busy maintenance lane is waited out a bounded number of times, then stops the run", async () => {
  await expectBookkeepingOverrun({
    phase: "shard-open",
    shardId: `${TEST_PART}-00000`,
  });

  let busy = 2;
  const contended = runOptions({
    write: async (work) => {
      if (busy > 0) {
        busy -= 1;
        return busyLane();
      }
      return await opened(work);
    },
  });
  expect((await runBulkLoadPart(contended)).type).toBe("loaded");

  await clearLoads();
  const held = runOptions({
    write: async () => await Promise.resolve(busyLane()),
  });
  const outcome = await runBulkLoadPart(held);
  expect(outcome.type === "stopped" ? outcome.stop : outcome.type).toEqual({
    type: "bookkeeping-lane-busy",
    phase: "shard-open",
    shardId: `${TEST_PART}-00000`,
  });
});

test("a part of another adapter's decisions is refused before admission", async () => {
  const outcome = await runBulkLoadPart(runOptions({ adapterKey: "eu-curia" }));
  expect(
    outcome.type === "stopped" && outcome.stop.type === "refused"
      ? outcome.stop.refusal
      : outcome.type,
  ).toEqual({ type: "source-mismatch" });
  expect(await ledger()).toEqual([]);
});

test("rechecks pressure on grant and waits outside the lane", async () => {
  const folds = trackingFolds();
  let calls = 0;
  let held = false;
  let stopped = false;
  let sleptAtStop = false;
  const delayed: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    if (calls === 2) {
      stopped = true;
    }
    held = true;
    try {
      return await folds.write(work);
    } finally {
      held = false;
    }
  };
  const { governor } = runOptions();
  const run = runOptions({
    write: delayed,
    governor: {
      ...governor,
      readVerdict: async () =>
        await Promise.resolve(stopped ? { kind: "stop", signals: [] } : NORMAL),
      sleep: async (ms) => {
        expect(held).toBe(false);
        if (stopped) {
          expect(await storedDocuments()).toEqual([]);
          expect(folds.calls()).toBe(0);
          sleptAtStop = true;
          stopped = false;
        }
        await governor.sleep(ms);
      },
    },
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(sleptAtStop).toBe(true);
  // The hold placed by the recheck inside the lane is logged as one.
  expect(
    run.logs
      .filter(({ event }) => event === "case_law.bulk_load.governor_held")
      .map(({ fields }) => [fields["holdCount"], fields["verdict"]]),
  ).toEqual([[1, "stop"]]);
});

test("alternating normal and degraded pressure shrinks the preparation and finishes", async () => {
  const { governor, chunking } = runOptions();
  const folds = trackingFolds();
  const preparationSizes: number[] = [];
  let verdictReads = 0;
  const run = runOptions({
    write: folds.write,
    governor: {
      ...governor,
      readVerdict: async () => {
        verdictReads += 1;
        expect(verdictReads).toBeLessThanOrEqual(4 * DECISIONS());
        return await Promise.resolve(
          verdictReads % 2 === 1 ? NORMAL : { kind: "degraded", signals: [] },
        );
      },
    },
    prepare: async (input) => {
      preparationSizes.push(input.toRecord - input.fromRecord);
      return await prepareBulkChunk(input);
    },
  });
  expect(await runBulkLoadPart(run)).toMatchObject({ type: "loaded" });
  expect(folds.calls()).toBe(
    run.logs.filter(
      ({ event }) => event === "case_law.bulk_load.chunk_committed",
    ).length,
  );
  expect(preparationSizes.at(0)).toBe(chunking.initial);
  expect(preparationSizes.at(1)).toBeLessThan(chunking.initial);
  expect(await storedDocuments()).toEqual(plannedDocuments());
});

test.each(["before", "after"] as const)(
  "operator cancellation of the %s counter sample stops the load",
  async (phase) => {
    let writes = 0;
    let cancelNextRead = false;
    const write: BulkLoadWriteDoor = async (work) => {
      writes += 1;
      const result = await opened(work);
      cancelNextRead = writes === (phase === "before" ? 1 : 2);
      return result;
    };
    const read: ScopedDb = async (work) => {
      if (cancelNextRead) {
        cancelNextRead = false;
        throw Object.assign(
          new Error("canceling statement due to user request"),
          {
            code: "57014",
          },
        );
      }
      return await scopedDb(work);
    };
    const run = runOptions({ read, write });
    const inserted = phase === "before" ? 0 : run.chunking.initial;
    expect(await runBulkLoadPart(run)).toMatchObject({
      type: "stopped",
      stop: { type: "operator-cancelled", phase, fromRecord: 0 },
      summary: { inserted },
    });
    expect(await storedDocuments()).toHaveLength(inserted);
    expect(run.tagged).toEqual([]);
    expect(
      run.logs.some(
        ({ event }) => event === "case_law.bulk_load.counter_sample_failed",
      ),
    ).toBe(false);
  },
);

test("a failed post-commit counter sample preserves progress and reports missing measurements", async () => {
  let calls = 0;
  let failNextRead = false;
  const write: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    const result = await opened(work);
    if (calls === 2) {
      failNextRead = true;
    }
    return result;
  };
  const read: ScopedDb = async (work) => {
    if (failNextRead) {
      failNextRead = false;
      throw new Error("Write counter read failed");
    }
    return await scopedDb(work);
  };
  const run = runOptions({ read, write });
  const outcome = await runBulkLoadPart(run);
  expect(
    outcome.type === "loaded" ? outcome.summary.walBytes : outcome.type,
  ).toBeNull();
  expect(await storedDocuments()).toEqual(plannedDocuments());
  expect(run.logs).toContainEqual(
    expect.objectContaining({
      event: "case_law.bulk_load.counter_sample_failed",
      fields: expect.objectContaining({ phase: "after" }),
    }),
  );
});

test.each(["chunk", "staging"] as const)(
  "an operator cancellation in %s stops without retrying",
  async (phase) => {
    let calls = 0;
    const cancelled = Object.assign(
      new Error("canceling statement due to user request"),
      { code: "57014" },
    );
    const write: BulkLoadWriteDoor = async (work) => {
      calls += 1;
      if (calls === 2 && phase === "chunk") {
        throw cancelled;
      }
      return await opened(work);
    };
    const putPacks: typeof putCorpusPacks = async () =>
      await Promise.resolve(
        Result.err(
          new CorpusPackError({
            message: "Pack staging was cancelled",
            cause: cancelled,
          }),
        ),
      );
    const outcome = await runBulkLoadPart(runOptions({ write, putPacks }));
    expect(outcome.type === "stopped" ? outcome.stop : outcome.type).toEqual({
      type: "operator-cancelled",
      phase,
      shardId: `${TEST_PART}-00000`,
      fromRecord: 0,
    });
    expect(calls).toBe(2);
    expect(await storedDocuments()).toEqual([]);
  },
);

test("the lane deadline reaches pack staging and halves the chunk", async () => {
  const deadline = new AbortController();
  let calls = 0;
  let prematureFolds = 0;
  const write: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    return calls === 2
      ? await withFold(async () => {
          prematureFolds += 1;
          return await lane.foldPopulation();
        }, deadline.signal)(work)
      : await opened(work);
  };
  let observedDeadline = false;
  const putPacks: typeof putCorpusPacks = async (options) => {
    if (calls === 2) {
      deadline.abort(new DOMException("Lane work timed out", "TimeoutError"));
      observedDeadline = options.signal?.aborted === true;
      options.signal?.throwIfAborted();
    }
    return await landing(options);
  };
  const run = runOptions({ write, putPacks });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(observedDeadline).toBe(true);
  expect(prematureFolds).toBe(0);
  expect(
    run.logs.some(({ event }) => event === "case_law.bulk_load.chunk_halved"),
  ).toBe(true);
});

test("reads a moved checkpoint even when the stale write uses the last retry", async () => {
  let calls = 0;
  const write: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    if (calls === 2) {
      await db
        .update(caseLawBulkLoadShards)
        .set({ nextRecord: 1, inserted: 1 })
        .where(eq(caseLawBulkLoadShards.shardId, `${TEST_PART}-00000`));
    }
    return await opened(work);
  };
  const { chunking } = runOptions();
  const run = runOptions({ write, chunking: { ...chunking, attempts: 1 } });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(run.logs).toContainEqual(
    expect.objectContaining({
      event: "case_law.bulk_load.chunk_committed",
      fields: expect.objectContaining({
        fromRecord: 1,
        phaseObservationOrderMs: expect.any(Number),
        phaseClaimMs: expect.any(Number),
        phaseProjectionLockMs: expect.any(Number),
        phaseGenerationRefusalMs: expect.any(Number),
        phasePrecheckMs: expect.any(Number),
        phaseWriteMs: expect.any(Number),
        phaseDependentsMs: expect.any(Number),
        phaseRecordMs: expect.any(Number),
        phaseCommitMs: expect.any(Number),
      }),
    }),
  );
});

test("a chunk the graph stayed locked for is tried again as it is, and one that ran out of time is halved", async () => {
  let call = 0;
  const lockTimeout = Object.assign(
    new Error("canceling statement due to lock timeout"),
    { code: "55P03" },
  );
  // The first write opens the shard; the next two are its first chunk's tries.
  const failing: BulkLoadWriteDoor = async (work) => {
    call += 1;
    if (call === 2 || call === 4) {
      throw lockTimeout;
    }
    if (call === 3) {
      throw new Error("The chunk failed", {
        cause: Object.assign(
          new Error("canceling statement due to statement timeout"),
          { code: "57014" },
        ),
      });
    }
    return await opened(work);
  };
  const { chunking } = runOptions();
  const run = runOptions({
    write: failing,
    chunking: { ...chunking, attempts: 2 },
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
  const actions: Record<
    string,
    (fields: Record<string, unknown>) => unknown[]
  > = {
    "case_law.bulk_load.chunk_retried": (fields) => [
      "retried",
      fields["reason"],
      fields["size"],
      fields["attempt"],
    ],
    "case_law.bulk_load.chunk_halved": (fields) => [
      "halved",
      fields["size"],
      fields["nextSize"],
    ],
  };
  expect(
    run.logs.flatMap(({ event, fields }) => {
      const action = actions[event];
      return action === undefined ? [] : [action(fields)];
    }),
  ).toEqual([
    ["retried", "gate-busy", 3, 1],
    ["halved", 3, 1],
    ["retried", "gate-busy", 1, 1],
  ]);
});

test.each([
  Object.assign(new Error("canceling statement due to statement timeout"), {
    code: "57014",
  }),
  new TimeoutError({ message: "Corpus probe timed out", label: "corpus-HEAD" }),
])("a staging failure with %s halves the chunk", async (cause) => {
  let uploads = 0;
  const putPacks: typeof putCorpusPacks = async () => {
    uploads += 1;
    return await Promise.resolve(
      uploads === 1
        ? Result.err(
            new CorpusPackError({
              message: "Pack staging failed",
              cause,
            }),
          )
        : Result.ok(undefined),
    );
  };
  const run = runOptions({ putPacks });
  expect(await runBulkLoadPart(run)).toMatchObject({ type: "loaded" });
  expect(run.logs).toContainEqual(
    expect.objectContaining({
      event: "case_law.bulk_load.chunk_halved",
      fields: expect.objectContaining({ size: 3, nextSize: 1 }),
    }),
  );
});

test("a chunk refused at the same position on every try stops the run after its attempts", async () => {
  const lost: typeof putCorpusPacks = async () =>
    await Promise.resolve(
      Result.err(new CorpusPackError({ message: "connection reset" })),
    );
  const folds = trackingFolds();
  const run = runOptions({ putPacks: lost, write: folds.write });
  const outcome = await runBulkLoadPart(run);
  expect(folds.calls()).toBe(0);
  expect(outcome.type === "stopped" ? outcome.stop : outcome.type).toEqual({
    type: "attempts-exhausted",
    shardId: `${TEST_PART}-00000`,
    fromRecord: 0,
    last: "payloads-unstaged",
  });
  // Each refused try reserved its uploads before the packs failed: the WAL
  // it wrote is logged on its event and summed apart from committed chunks.
  const triedWal = run.logs.flatMap(({ event, fields }) =>
    event === "case_law.bulk_load.chunk_retried" ? [fields["walBytes"]] : [],
  );
  expect(triedWal).toHaveLength(3);
  expect(
    triedWal.every((bytes) => typeof bytes === "number" && bytes > 0),
  ).toBe(true);
  expect(
    outcome.type === "stopped"
      ? {
          refusedTries: outcome.summary.refusedTries,
          refusedWalBytes: outcome.summary.refusedWalBytes,
          chunks: outcome.summary.chunks,
          walBytes: outcome.summary.walBytes,
        }
      : null,
  ).toEqual({
    refusedTries: 3,
    refusedWalBytes: triedWal.reduce<number>(
      (total, bytes) => total + Number(bytes),
      0,
    ),
    chunks: 0,
    walBytes: 0,
  });
  expect(await storedDocuments()).toEqual([]);
});

test("a stop on the lane recheck leaves the queues alone", async () => {
  const folds = trackingFolds();
  const { governor } = runOptions();
  let reads = 0;
  let now = governor.clock();
  const run = runOptions({
    write: folds.write,
    governor: {
      ...governor,
      readVerdict: async () => {
        reads += 1;
        return await Promise.resolve(
          reads === 1 ? NORMAL : { kind: "stop", signals: [] },
        );
      },
      clock: () => {
        const current = now;
        if (reads === 2) {
          now += governor.config.maxHeldMs;
        }
        return current;
      },
    },
  });
  expect(await runBulkLoadPart(run)).toMatchObject({
    type: "stopped",
    stop: { type: "governor-stopped" },
  });
  expect(reads).toBe(2);
  expect(folds.calls()).toBe(0);
  expect(await storedDocuments()).toEqual([]);
});

test("folds once per durable chunk and continues after a fold failure without retrying", async () => {
  const positions: number[] = [];
  const run = runOptions({
    write: withFold(async () => {
      positions.push((await storedDocuments()).length);
      if (positions.length === 1) {
        throw Object.assign(new Error("row contents"), { code: "55P03" });
      }
      return await lane.foldPopulation();
    }),
  });
  expect(await runBulkLoadPart(run)).toMatchObject({
    type: "loaded",
    summary: { inserted: DECISIONS(), refusedTries: 0 },
  });
  const commits = run.logs.filter(
    ({ event }) => event === "case_law.bulk_load.chunk_committed",
  );
  expect(commits.length).toBeGreaterThan(1);
  let inserted = 0;
  expect(positions).toEqual(
    commits.map(({ fields }) => {
      inserted += Number(fields["inserted"]);
      return inserted;
    }),
  );
  expect(commits.at(0)?.fields).toMatchObject({
    foldMs: expect.any(Number),
    foldOutcome: "failed",
    foldDeltas: null,
    foldCalendarDeltas: null,
    foldSteps: null,
  });
  for (const { fields } of commits) {
    for (const key of Object.keys(folded)) {
      expect(fields).not.toHaveProperty(key);
    }
  }
  for (const { fields } of commits.slice(1)) {
    expect(fields).toMatchObject({
      foldMs: expect.any(Number),
      foldOutcome: folded.outcome,
      foldDeltas: folded.deltas,
      foldCalendarDeltas: folded.calendarDeltas,
      foldSteps: folded.steps,
    });
  }
  expect(
    run.logs
      .filter(
        ({ event }) => event === "case_law.bulk_load.population_fold_failed",
      )
      .map(({ fields }) => fields),
  ).toEqual([
    {
      shardId: `${TEST_PART}-00000`,
      fromRecord: 0,
      errorClass: "Error",
      sqlState: "55P03",
    },
  ]);
  expect(await storedDocuments()).toEqual(plannedDocuments());
});

const abortDuringFold = async (maxDecisions: number) => {
  const stop = new AbortController();
  const reason = new DOMException("Load stopped", "AbortError");
  const run = runOptions({
    maxDecisions,
    signal: stop.signal,
    write: withFold(async () => {
      stop.abort(reason);
      return await Promise.reject(reason);
    }, stop.signal),
  });
  expect(await rejectionOf(runBulkLoadPart(run))).toBe(reason);
  expect((await storedDocuments()).length).toBe(run.chunking.initial);
  await expectReported(run);
  expect((await runBulkLoadPart(runOptions())).type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
  expect(run.logs.map(({ event }) => event)).not.toContain(
    "case_law.bulk_load.population_fold_failed",
  );
};

test.each([4, 3])("fold abort reports inserts at limit %i", abortDuringFold);

test("operator cancellation during the fold stops after one committed chunk", async () => {
  const run = runOptions({
    write: withFold(
      async () =>
        await Promise.reject(
          Object.assign(new Error("canceling statement due to user request"), {
            code: "57014",
          }),
        ),
    ),
  });
  expect(await runBulkLoadPart(run)).toMatchObject({
    type: "stopped",
    stop: { type: "operator-cancelled", phase: "chunk" },
    summary: { inserted: run.chunking.initial, refusedTries: 0 },
  });
  expect((await storedDocuments()).length).toBe(run.chunking.initial);
  expect(
    run.logs.find(({ event }) => event === "case_law.bulk_load.chunk_committed")
      ?.fields,
  ).toMatchObject({
    foldOutcome: "cancelled",
    foldDeltas: null,
    foldCalendarDeltas: null,
    foldSteps: null,
  });
});

test("a failed chunk transaction never starts a fold", async () => {
  const folds = trackingFolds();
  let writes = 0;
  const write: BulkLoadWriteDoor = async (work) => {
    writes += 1;
    if (writes !== 2) {
      return await folds.write(work);
    }
    const failed: ScopedDb = async () =>
      await Promise.reject(
        Object.assign(new Error("canceling statement due to user request"), {
          code: "57014",
        }),
      );
    return await folds.write(
      async (_, signal, laneWork) => await work(failed, signal, laneWork),
    );
  };
  expect(await runBulkLoadPart(runOptions({ write }))).toMatchObject({
    type: "stopped",
    stop: { type: "operator-cancelled", phase: "chunk" },
  });
  expect(folds.calls()).toBe(0);
  expect(await storedDocuments()).toEqual([]);
});

test("a fold statement timeout leaves the committed size and progress intact", async () => {
  const run = runOptions({
    write: withFold(
      async () =>
        await Promise.reject(
          Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: "57014" },
          ),
        ),
    ),
  });
  expect(await runBulkLoadPart(run)).toMatchObject({
    type: "loaded",
    summary: { inserted: DECISIONS(), refusedTries: 0 },
  });
  const failures = run.logs.filter(
    ({ event }) => event === "case_law.bulk_load.population_fold_failed",
  );
  expect(failures.length).toBeGreaterThan(0);
  expect(failures).toHaveLength(
    run.logs.filter(
      ({ event }) => event === "case_law.bulk_load.chunk_committed",
    ).length,
  );
  expect(run.logs.map(({ event }) => event)).not.toContain(
    "case_law.bulk_load.chunk_halved",
  );
});
