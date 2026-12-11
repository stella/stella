import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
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
import {
  bulkChunkSourceBytes,
  prepareBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import { bulkShardFileKey } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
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
  TEST_RUN,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { readBulkShard } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import { toSafeId } from "@/api/lib/branded-types";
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
 * once every shard is loaded, every object of the part is tagged and its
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

const opened: BulkLoadWriteDoor = async (work) => ({
  type: "ran",
  value: await work(scopedDb, new AbortController().signal),
});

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
    tagLoaded: async (keys) => {
      tagged.push(...keys);
      await Promise.resolve();
    },
    readExtractManifest: part.readExtractManifest,
    outputBucket: "fixture-output",
    outputPrefix: TEST_OUTPUT_PREFIX,
    extract: TEST_EXTRACT,
    part: TEST_PART,
    sourceId: SOURCE_ID,
    adapterKey: courtListenerImport.key,
    jurisdiction: courtListenerImport.country,
    mode: "canonical",
    read: scopedDb,
    write: opened,
    putPacks: landing,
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

test("a run killed after a committed chunk resumes from the ledger, loads every decision once, then tags the part", async () => {
  let calls = 0;
  // The task dies right after its third write committed, before it hears back.
  const dying: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    const value = await work(scopedDb, new AbortController().signal);
    if (calls === 3) {
      throw new Error("The task was stopped");
    }
    return { type: "ran", value };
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
  // Every object of both shards, and nothing else, carries the tag.
  expect(resumed.tagged.toSorted()).toEqual(
    [...part.objects.keys()]
      .filter((objectKey) => objectKey.includes("/shards/"))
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

test("finalization resumes after expiry and refuses a different output location", async () => {
  const interruption = new Error("Tagging the second shard was interrupted");
  const firstShard = `/shards/${TEST_PART}-00000/`;
  const initial = runOptions({
    tagLoaded: async (keys) => {
      await Promise.resolve();
      if (!keys.every((key) => key.includes(firstShard))) {
        throw interruption;
      }
    },
  });
  expect(await rejectionOf(runBulkLoadPart(initial))).toBe(interruption);
  expect(await ledger()).toMatchObject([
    { loaded: true, marked: true },
    { loaded: true, marked: false },
  ]);

  const held = await runBulkLoadPart(
    runOptions({
      write: async () => await Promise.resolve({ type: "busy" }),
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
        otherPrefix + key.slice(TEST_OUTPUT_PREFIX.length),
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
    summary: { inserted: 0, shardsMarked: 1 },
  });
  expect(resumed.tagged.toSorted()).toEqual(
    [...remaining.keys()].filter((key) => key.includes("/shards/")).toSorted(),
  );
  expect(storageReads).toBe(0);
  expect(await ledger()).toMatchObject([
    { loaded: true, marked: true },
    { loaded: true, marked: true },
  ]);
});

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
    loadable: DECISIONS(),
    exceptions: {},
    quarantined: expect.objectContaining({
      "map/CourtListenerRecordRejectedError": expect.any(Number),
    }),
  });
  expect(writes).toBe(0);
  expect(dry.tagged).toEqual([]);
  expect(await storedDocuments()).toEqual([]);
  expect(await ledger()).toEqual([]);
  expect(await observationOrder()).toBe(orderBefore);
});

test("a busy maintenance lane is waited out a bounded number of times, then stops the run", async () => {
  let busy = 2;
  const contended = runOptions({
    write: async (work) => {
      if (busy > 0) {
        busy -= 1;
        return { type: "busy" };
      }
      return await opened(work);
    },
  });
  expect((await runBulkLoadPart(contended)).type).toBe("loaded");

  await clearLoads();
  const held = runOptions({
    write: async () => await Promise.resolve({ type: "busy" as const }),
  });
  const outcome = await runBulkLoadPart(held);
  expect(outcome.type === "stopped" ? outcome.stop : outcome.type).toEqual({
    type: "bookkeeping-lane-busy",
    phase: "shard-open",
    shardId: `${TEST_PART}-00000`,
  });
});

/** `prepareBulkChunk`, noting each range it was asked for and the ids it gave. */
const preparing =
  (
    noted: { range: string; ids: string[] }[],
    refuse: (fromRecord: number, toRecord: number) => boolean = () => false,
  ): BulkLoadRunOptions["prepare"] =>
  async (input) => {
    const note: { range: string; ids: string[] } = {
      range: `${input.fromRecord}-${input.toRecord}`,
      ids: [],
    };
    noted.push(note);
    if (refuse(input.fromRecord, input.toRecord)) {
      return Result.err(
        new BulkLoadRefusedError({
          message: `Lines ${input.fromRecord}..${input.toRecord} hold a line the online write cannot store`,
          refusal: { type: "chunk-invalid" },
        }),
      );
    }
    const prepared = await prepareBulkChunk(input);
    if (prepared.isOk()) {
      note.ids.push(
        ...prepared.value.decisions.map(({ decisionId }) => decisionId),
      );
    }
    return prepared;
  };

/** A governor reading these verdicts in turn, then normal ones. */
const verdicts = (
  ...kinds: Verdict["kind"][]
): BulkLoadRunOptions["governor"] => {
  const queue = [...kinds];
  return {
    ...runOptions().governor,
    readVerdict: async () =>
      await Promise.resolve<Verdict>({
        kind: queue.shift() ?? "normal",
        signals: [],
      }),
  };
};

const committedRanges = (
  logs: { event: string; fields: Record<string, unknown> }[],
) =>
  logs.flatMap(({ event, fields }) =>
    event === "case_law.bulk_load.chunk_committed"
      ? [`${String(fields["fromRecord"])}-${String(fields["toRecord"])}`]
      : [],
  );

const FIRST_SHARD_ID = `${TEST_PART}-00000`;
const readFirstShard = async () =>
  await readBulkShard(
    async (name) =>
      await Promise.resolve(
        part.objects.get(
          bulkShardFileKey(TEST_OUTPUT_PREFIX, TEST_RUN, FIRST_SHARD_ID, name),
        ) ?? expect.unreachable(),
      ),
  );

test.each([0, 1])(
  "read-ahead respects a source cap below the fixture range by %i bytes",
  async (bytesBelowRange) => {
    const shardId = FIRST_SHARD_ID;
    const { decisions } = await readFirstShard();
    const second = decisions.at(1) ?? expect.unreachable();
    const { raw, payload } = second;
    if (payload.type !== "corpus") {
      expect.unreachable();
    }
    const rangeBytes =
      raw.member.length +
      payload.members.reduce((bytes, { length }) => bytes + length, 0);
    const capBytes = rangeBytes - bytesBelowRange;
    const speculated: string[] = [];
    const { chunking } = runOptions();
    const run = runOptions({
      chunking: { ...chunking, initial: 1 },
      readAheadMaxSourceBytes: capBytes,
      prepare: async (input) => {
        if (input.signal !== undefined) {
          const first = input.records.at(0) ?? expect.unreachable();
          speculated.push(first.record.sourceDocumentId);
        }
        return await prepareBulkChunk(input);
      },
    });
    expect(await runBulkLoadPart(run)).toMatchObject({ type: "loaded" });
    expect(speculated.includes(second.sourceDocumentId)).toBe(
      bytesBelowRange === 0,
    );
    const skips = run.logs.filter(
      ({ event, fields }) =>
        event === "case_law.bulk_load.read_ahead_skipped" &&
        fields["shardId"] === shardId,
    );
    expect(skips.length).toBeLessThanOrEqual(1);
    const firstSkip = skips.at(0)?.fields;
    if (bytesBelowRange === 0) {
      expect(firstSkip?.["fromRecord"]).not.toBe(1);
    } else {
      expect(firstSkip).toEqual({
        shardId,
        fromRecord: 1,
        toRecord: 2,
        rangeBytes,
        capBytes,
      });
    }
  },
);

test("skipping all read-ahead prepares only admitted ranges and logs once per shard", async () => {
  const prepared: { range: string; readAhead: boolean }[] = [];
  const { chunking } = runOptions();
  const run = runOptions({
    chunking: { ...chunking, initial: 1 },
    readAheadMaxSourceBytes: 0,
    prepare: async (input) => {
      prepared.push({
        range: `${input.fromRecord}-${input.toRecord}`,
        readAhead: input.signal !== undefined,
      });
      return await prepareBulkChunk(input);
    },
  });
  expect(await runBulkLoadPart(run)).toMatchObject({ type: "loaded" });
  expect(await storedDocuments()).toEqual(plannedDocuments());
  expect(prepared).toEqual(
    committedRanges(run.logs).map((range) => ({ range, readAhead: false })),
  );
  const skippedShards = run.logs
    .filter(({ event }) => event === "case_law.bulk_load.read_ahead_skipped")
    .map(({ fields }) => fields["shardId"]);
  expect(skippedShards).toEqual((await ledger()).map(({ shardId }) => shardId));
});

test("the next chunk is readied while the current one loads, and the governor still admits each chunk before it loads", async () => {
  const events: string[] = [];
  const noted: { range: string; ids: string[] }[] = [];
  const prepare = preparing(noted);
  const run = runOptions({
    prepare: async (input) => {
      events.push(`prepare ${input.fromRecord}-${input.toRecord}`);
      return await prepare(input);
    },
    write: async (work) => {
      events.push("door");
      const ran = await opened(work);
      events.push("door done");
      return ran;
    },
    governor: {
      ...runOptions().governor,
      readVerdict: async () => {
        events.push("admit");
        return await Promise.resolve(NORMAL);
      },
    },
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
  // The first shard's four lines: its opening, then two chunks. Lines 3..4
  // are readied before lines 0..3 load, and admitted before they load.
  expect(events.slice(0, 12)).toEqual([
    "door",
    "door done",
    "admit",
    "prepare 0-3",
    "prepare 3-4",
    "door",
    "admit",
    "door done",
    "admit",
    "door",
    "admit",
    "door done",
  ]);
  // Every chunk loads from one preparation: none is prepared twice.
  expect(noted.map(({ range }) => range)).toEqual([
    "0-3",
    "3-4",
    ...committedRanges(run.logs).slice(2),
  ]);
});

test("a chunk readied at the lease's size loads only the lines a smaller admission grants, and the rest load later", async () => {
  const single = await writeTestPart({ shards: [planned] });
  expect(DECISIONS()).toBeGreaterThanOrEqual(6);
  const noted: { range: string; ids: string[] }[] = [];
  // The second admission is degraded: the governor halves the chunk to 2.
  const run = runOptions({
    prepare: preparing(noted),
    governor: verdicts("normal", "normal", "degraded", "degraded"),
    objects: single.store,
    readExtractManifest: single.readExtractManifest,
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
  expect(committedRanges(run.logs).slice(0, 2)).toEqual(["0-3", "3-5"]);
  // Lines 3..5 came from lines 3..6 readied ahead, never prepared on their own.
  expect(noted.map(({ range }) => range).slice(0, 3)).toEqual([
    "0-3",
    "3-6",
    `5-${Math.min(DECISIONS(), 8)}`,
  ]);
  // The rows carry the ids their loaded preparation gave them.
  const stored = new Set<string>(
    (await db.select({ id: caseLawDecisions.id }).from(caseLawDecisions)).map(
      ({ id }) => id,
    ),
  );
  expect(noted[1]?.ids.slice(0, 2).every((id) => stored.has(id))).toBe(true);
  expect(stored.has(noted[1]?.ids[2] ?? "")).toBe(false);
});

test("a readied chunk that failed beyond its admitted lines is prepared again at its admitted size", async () => {
  const single = await writeTestPart({ shards: [planned] });
  const noted: { range: string; ids: string[] }[] = [];
  // Line 5 cannot be stored: any range holding it is refused.
  const run = runOptions({
    prepare: preparing(
      noted,
      (fromRecord, toRecord) => fromRecord <= 5 && toRecord > 5,
    ),
    governor: verdicts("normal", "normal", "degraded", "degraded"),
    objects: single.store,
    readExtractManifest: single.readExtractManifest,
  });
  const outcome = await runBulkLoadPart(run);
  expect(committedRanges(run.logs)).toEqual(["0-3", "3-5"]);
  expect((await storedDocuments()).length).toBe(5);
  expect(noted.map(({ range }) => range).slice(0, 3)).toEqual([
    "0-3",
    "3-6",
    "3-5",
  ]);
  expect(
    outcome.type === "stopped" && outcome.stop.type === "refused"
      ? outcome.stop.refusal
      : outcome.type,
  ).toEqual({ type: "chunk-invalid" });
});

test("a readied chunk whose try was refused is prepared anew for the next try", async () => {
  const noted: { range: string; ids: string[] }[] = [];
  let call = 0;
  const lockTimeout = Object.assign(
    new Error("canceling statement due to lock timeout"),
    { code: "55P03" },
  );
  // Writes: the shard's opening, lines 0..3, then lines 3..4 readied ahead.
  const run = runOptions({
    prepare: preparing(noted),
    write: async (work) => {
      call += 1;
      if (call === 3) {
        throw lockTimeout;
      }
      return await opened(work);
    },
  });
  expect((await runBulkLoadPart(run)).type).toBe("loaded");
  expect(await storedDocuments()).toEqual(plannedDocuments());
  const tries = noted.filter(({ range }) => range === "3-4");
  expect(tries).toHaveLength(2);
  const stored = new Set<string>(
    (await db.select({ id: caseLawDecisions.id }).from(caseLawDecisions)).map(
      ({ id }) => id,
    ),
  );
  expect(stored.has(tries[0]?.ids[0] ?? "")).toBe(false);
  expect(stored.has(tries[1]?.ids[0] ?? "")).toBe(true);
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
      return await opened(work);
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
  const preparationSizes: number[] = [];
  let verdictReads = 0;
  const run = runOptions({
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
      if (input.fromRecord === 0) {
        preparationSizes.push(input.toRecord - input.fromRecord);
      }
      return await prepareBulkChunk(input);
    },
  });
  expect(await runBulkLoadPart(run)).toMatchObject({ type: "loaded" });
  expect(preparationSizes.at(0)).toBe(chunking.initial);
  expect(preparationSizes.at(1)).toBeLessThan(chunking.initial);
  expect(await storedDocuments()).toEqual(plannedDocuments());
});

test.each([
  [
    "a resize aborts the replaced preparation before its successor starts",
    "replacement",
  ],
  [
    "a resize with a read-ahead cap skip waits for the discarded preparation before decoding inline",
    "cap-skip",
  ],
] as const)("%s", async (_title, outcome) => {
  const { decisions } = await readFirstShard();
  const records = decisions.map((record, line) => ({ line, record }));
  const capBytes = bulkChunkSourceBytes(records, {
    fromRecord: 3,
    toRecord: 4,
  });
  const release = Promise.withResolvers<undefined>();
  const signals: AbortSignal[] = [];
  let active = 0;
  let peak = 0;
  let verdictReads = 0;
  let abortedBeforeRelease: boolean | undefined;
  const governor = verdicts("normal", "degraded");
  const run = runOptions({
    ...(outcome === "cap-skip" ? { readAheadMaxSourceBytes: capBytes } : {}),
    governor: {
      ...governor,
      readVerdict: async () => {
        verdictReads += 1;
        return await governor.readVerdict();
      },
    },
    read: async (work) => {
      const read = await scopedDb(work);
      if (verdictReads === 3) {
        // After the retry's counter read, keep the old decoder alive for one
        // more turn so an inline decode that skips the wait overlaps it.
        setImmediate(() => {
          abortedBeforeRelease = signals.at(0)?.aborted;
          release.resolve(undefined);
        });
      }
      return read;
    },
    prepare: async (input) => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (input.signal !== undefined) {
          signals.push(input.signal);
          if (signals.length === 1) {
            expect(input.fromRecord).toBe(3);
            await release.promise;
          }
        }
        return await prepareBulkChunk(input);
      } finally {
        active -= 1;
      }
    },
  });
  try {
    expect(await runBulkLoadPart(run)).toMatchObject({ type: "loaded" });
    expect(committedRanges(run.logs).at(0)).toBe("0-2");
    if (outcome === "replacement") {
      expect(signals.length).toBeGreaterThan(1);
    } else {
      expect(run.logs).toContainEqual({
        event: "case_law.bulk_load.read_ahead_skipped",
        fields: {
          shardId: FIRST_SHARD_ID,
          fromRecord: 2,
          toRecord: 4,
          rangeBytes: bulkChunkSourceBytes(records, {
            fromRecord: 2,
            toRecord: 4,
          }),
          capBytes,
        },
      });
    }
    expect(abortedBeforeRelease).toBe(true);
    expect(peak).toBe(1);
    expect(await storedDocuments()).toEqual(plannedDocuments());
  } finally {
    release.resolve(undefined);
  }
});

test("inline preparation follows the run signal before its last record", async () => {
  const stop = new AbortController();
  const reason = new DOMException("The task was stopped", "AbortError");
  let prepareSignal: AbortSignal | undefined;
  const processed: number[] = [];
  const run = runOptions({
    signal: stop.signal,
    prepare: async (input) => {
      prepareSignal = input.signal;
      expect(input.records.length).toBeGreaterThan(1);
      for (const { line } of input.records) {
        input.signal?.throwIfAborted();
        processed.push(line);
        stop.abort(reason);
      }
      return await prepareBulkChunk(input);
    },
  });
  expect(await rejectionOf(runBulkLoadPart(run))).toBe(reason);
  expect(prepareSignal).toBe(stop.signal);
  expect(processed).toEqual([0]);
  expect(await storedDocuments()).toEqual([]);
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

test.each(["operator cancel", "governor stop"] as const)(
  "%s returns while the next chunk's preparation is pending",
  async (stop) => {
    const release = Promise.withResolvers<undefined>();
    const readied: (AbortSignal | undefined)[] = [];
    let writes = 0;
    let verdictReads = 0;
    const cancelled = Object.assign(
      new Error("canceling statement due to user request"),
      { code: "57014" },
    );
    const run = runOptions({
      prepare: async (input) => {
        if (input.fromRecord > 0) {
          readied.push(input.signal);
          await release.promise;
          throw cancelled;
        }
        return await prepareBulkChunk(input);
      },
      write: async (work) => {
        writes += 1;
        if (writes === 2 && stop === "operator cancel") {
          throw cancelled;
        }
        return await opened(work);
      },
      governor: {
        ...runOptions().governor,
        readVerdict: async () => {
          verdictReads += 1;
          return verdictReads <= 2 ? NORMAL : { kind: "stop", signals: [] };
        },
      },
    });
    try {
      expect(await runBulkLoadPart(run)).toMatchObject({
        type: "stopped",
        stop:
          stop === "operator cancel"
            ? { type: "operator-cancelled", phase: "chunk", fromRecord: 0 }
            : { type: "governor-stopped", verdict: "stop" },
        summary: {
          inserted: stop === "operator cancel" ? 0 : run.chunking.initial,
        },
      });
      expect(readied).toHaveLength(1);
      expect(readied.at(0)?.aborted).toBe(true);
      expect(writes).toBe(2);
      expect(await storedDocuments()).toHaveLength(
        stop === "operator cancel" ? 0 : run.chunking.initial,
      );
      expect(run.tagged).toEqual([]);
    } finally {
      release.resolve(undefined);
    }
  },
);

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

test("a lane deadline after commit keeps the chunk committed", async () => {
  let calls = 0;
  const write: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    if (calls !== 2) {
      return await opened(work);
    }
    const deadline = new AbortController();
    const value = await work(scopedDb, deadline.signal);
    deadline.abort(new DOMException("Lane work timed out", "TimeoutError"));
    deadline.signal.throwIfAborted();
    return { type: "ran", value };
  };
  const { chunking } = runOptions();
  const run = runOptions({
    write,
    chunking: { ...chunking, initial: 1, floor: 1 },
  });
  expect(await runBulkLoadPart(run)).toMatchObject({
    type: "loaded",
    summary: { inserted: DECISIONS(), refusedTries: 0 },
  });
  expect(await storedDocuments()).toEqual(plannedDocuments());
});

test("the lane deadline reaches pack staging and halves the chunk", async () => {
  const deadline = new AbortController();
  let calls = 0;
  const write: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    return calls === 2
      ? { type: "ran", value: await work(scopedDb, deadline.signal) }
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
      fields: expect.objectContaining({ fromRecord: 1 }),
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
  const run = runOptions({ putPacks: lost });
  const outcome = await runBulkLoadPart(run);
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
