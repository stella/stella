import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  type CaseLawBulkLoadWrites,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { BulkLoadShardKey } from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import {
  claimBulkLoadChunkTx,
  isBulkPartLoadedTx,
  markBulkLoadShardObjectsTx,
  markBulkPartRestoredTx,
  openBulkLoadShardTx,
  readBulkLoadPartProgress,
  recordBulkLoadChunkTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import type {
  AdmittedBulkPart,
  AdmittedBulkShard,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  planRecordedClusters,
  quarantinedCluster,
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import type { BulkQuarantineRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { toSafeId } from "@/api/lib/branded-types";
import {
  type CitationGraphTransaction,
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import { executedRows } from "@/api/lib/db/executed-rows";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What the ledger must prove: a shard opens once, keeping its quarantined
 * records, and a resumed load reads back where the last committed chunk
 * ended; a shard written again, or admitted under another part, is refused;
 * a chunk commits only from the position it started at, so a second load of
 * the shard, or a replay of a committed chunk, aborts its whole transaction.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000c01",
);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let part: AdmittedBulkPart;
let shard: AdmittedBulkShard;
let quarantined: BulkQuarantineRecord[];
let key: BulkLoadShardKey;

const inTx = async <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

/** A chunk's transaction: inside the exclusive graph gate, as only it may run. */
const inGate = async <T>(
  work: (tx: ExclusiveCitationGraphTransaction<Transaction>) => Promise<T>,
): Promise<T> => await runExclusiveCitationGraphTransaction(inTx, work);

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  const planned = await planRecordedClusters(SOURCE_ID);
  const { store, readExtractManifest } = await writeTestPart({
    shards: [
      [
        ...planned,
        quarantinedCluster("9001234"),
        quarantinedCluster("9001235"),
      ],
    ],
  });
  part = (
    await readBulkLoadPart({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      extract: TEST_EXTRACT,
      part: TEST_PART,
      leftOutSha256: null,
      readExtractManifest,
    })
  ).unwrap("the part is loadable");
  shard = part.shards.at(0) ?? expect.unreachable();
  quarantined = (
    await readAdmittedBulkShard({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      runId: part.claim.runId,
      shard,
    })
  ).unwrap("the shard reads").quarantined;
  key = {
    sourceId: SOURCE_ID,
    runId: part.claim.runId,
    shardId: shard.shardId,
  };
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
  await db.delete(caseLawBulkLoadShards).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "us-courtlistener",
    name: "CourtListener",
  });
});

const open = async (
  overrides: Partial<{
    extract: string;
    part: string;
    shard: AdmittedBulkShard;
    version: string;
    quarantined: BulkQuarantineRecord[];
    writes: CaseLawBulkLoadWrites;
  }> = {},
) =>
  await inTx(
    async (tx) =>
      await openBulkLoadShardTx(tx, {
        key,
        writes: overrides.writes ?? "insert",
        extract: overrides.extract ?? TEST_EXTRACT,
        part: overrides.part ?? TEST_PART,
        shard: overrides.shard ?? shard,
        location: TEST_EXTRACT,
        versions: {
          decisions: overrides.version ?? "original",
          members: "original",
          manifest: "original",
          quarantine: "original",
        },
        quarantined: overrides.quarantined ?? quarantined,
      }),
  );

const exceptionRows = async () =>
  await db
    .select({
      lineFile: caseLawBulkLoadExceptions.lineFile,
      line: caseLawBulkLoadExceptions.line,
      sourceDocumentId: caseLawBulkLoadExceptions.sourceDocumentId,
      kind: caseLawBulkLoadExceptions.kind,
      quarantineStage: caseLawBulkLoadExceptions.quarantineStage,
    })
    .from(caseLawBulkLoadExceptions)
    .orderBy(
      asc(caseLawBulkLoadExceptions.lineFile),
      asc(caseLawBulkLoadExceptions.line),
    );

test("a shard opens once with its quarantined records, and reopens where it stood", async () => {
  expect(shard.manifest.decisions).toBeGreaterThan(3);
  const first = (await open()).unwrap("the shard opens");
  expect(first).toEqual({
    nextRecord: 0,
    decisions: shard.manifest.decisions,
    writes: "insert",
    inserted: 0,
    replaced: 0,
    unchanged: 0,
    excepted: 0,
    loaded: false,
    objectsMarked: false,
  });
  expect((await open({ version: "changed" })).isErr()).toBe(true);
  // The position of an insert says nothing about what a replacement settled.
  expect((await open({ writes: "replace" })).isErr()).toBe(true);
  const kept = await exceptionRows();
  expect(kept).toHaveLength(shard.manifest.quarantined);
  expect(kept).toContainEqual({
    lineFile: "quarantine",
    line: quarantined.findIndex(
      ({ sourceDocumentId }) => sourceDocumentId === "9001235",
    ),
    sourceDocumentId: "9001235",
    kind: "quarantined",
    quarantineStage: "map",
  });

  await inGate(
    async (tx) =>
      await recordBulkLoadChunkTx(tx, {
        key,
        fromRecord: 0,
        toRecord: 3,
        inserted: 2,
        exceptions: [{ line: 1, sourceDocumentId: "4100001", kind: "stored" }],
      }),
  );
  // Reopened by a resumed load: the position, and no second copy of the quarantine.
  expect((await open()).unwrap("the shard reopens")).toMatchObject({
    nextRecord: 3,
    inserted: 2,
    excepted: 1,
    loaded: false,
  });
  expect(await exceptionRows()).toHaveLength(shard.manifest.quarantined + 1);
  expect(
    await inTx(
      async (tx) =>
        await readBulkLoadPartProgress(tx, {
          sourceId: SOURCE_ID,
          runId: key.runId,
          extract: TEST_EXTRACT,
          part: TEST_PART,
        }),
    ),
  ).toEqual([expect.objectContaining({ shardId: key.shardId, nextRecord: 3 })]);
});

test.each([
  { id: null, kept: false },
  { id: "9".repeat(257), kept: false },
  { id: "𝄞".repeat(256), kept: true },
  { id: "𝄞".repeat(257), kept: false },
])(
  "a quarantined record keeps its line, and its id only as a decision row could store it (%#)",
  async ({ id, kept }) => {
    const [first, ...rest] = quarantined;
    (
      await open({
        quarantined: [
          { ...(first ?? expect.unreachable()), sourceDocumentId: id },
          ...rest,
        ],
      })
    ).unwrap("the shard opens");
    expect(await exceptionRows()).toContainEqual({
      lineFile: "quarantine",
      line: 0,
      sourceDocumentId: kept ? id : null,
      kind: "quarantined",
      quarantineStage: first?.stage ?? null,
    });
  },
);

test("a shard written again, or admitted under another part, is refused rather than resumed", async () => {
  (await open()).unwrap("the shard opens");
  const refusalOf = async (overrides: Parameters<typeof open>[0]) => {
    const opened = await open(overrides);
    return opened.isErr() ? opened.error.refusal.type : "opened";
  };
  expect({
    rewritten: await refusalOf({
      shard: { ...shard, manifestSha256: "f".repeat(64) },
    }),
    otherPart: await refusalOf({ part: "federal-2" }),
    otherExtract: await refusalOf({ extract: "us-courtlistener-2026-12-31" }),
    same: await refusalOf({}),
  }).toEqual({
    rewritten: "ledger-mismatch",
    otherPart: "ledger-mismatch",
    otherExtract: "ledger-mismatch",
    same: "opened",
  });
});

test("a chunk commits only from the position it started at, and its whole transaction aborts otherwise", async () => {
  (await open()).unwrap("the shard opens");
  const record = async (fromRecord: number, toRecord: number) =>
    await inGate(async (tx) => {
      // Something the chunk wrote before its ledger move: it must roll back with it.
      await tx
        .update(caseLawSources)
        .set({ name: `CourtListener ${fromRecord}-${toRecord}` })
        .where(eq(caseLawSources.id, SOURCE_ID));
      return await recordBulkLoadChunkTx(tx, {
        key,
        fromRecord,
        toRecord,
        inserted: toRecord - fromRecord,
        exceptions: [],
      });
    });
  await record(0, 2);
  // The same chunk replayed, and a second load still at the old position.
  const outcomes = await Promise.allSettled([record(0, 2), record(0, 3)]);
  expect(
    outcomes.map((outcome) =>
      outcome.status === "rejected" ? String(outcome.reason) : "committed",
    ),
  ).toEqual([
    expect.stringContaining("another load moved it"),
    expect.stringContaining("another load moved it"),
  ]);
  const [row] = await db
    .select({ name: caseLawSources.name })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, SOURCE_ID));
  expect(row?.name).toBe("CourtListener 0-2");
  expect((await open()).unwrap("reopens")).toMatchObject({
    nextRecord: 2,
    inserted: 2,
  });
});

test("a chunk claimed from a position the shard has left aborts before its row work", async () => {
  (await open()).unwrap("the shard opens");
  await inGate(
    async (tx) =>
      await recordBulkLoadChunkTx(tx, {
        key,
        fromRecord: 0,
        toRecord: 2,
        inserted: 2,
        exceptions: [],
      }),
  );
  const claim = async (fromRecord: number) =>
    await inGate(async (tx) => {
      await tx
        .update(caseLawSources)
        .set({ name: `CourtListener claim ${fromRecord}` })
        .where(eq(caseLawSources.id, SOURCE_ID));
      await claimBulkLoadChunkTx(tx, { key, fromRecord });
      return "claimed";
    });
  expect(String(await rejectionOf(claim(0)))).toContain(
    "another load moved it",
  );
  const nameOf = async () =>
    (
      await db
        .select({ name: caseLawSources.name })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, SOURCE_ID))
    ).at(0)?.name;
  expect(await nameOf()).toBe("CourtListener");
  expect(await claim(2)).toBe("claimed");
  expect(await nameOf()).toBe("CourtListener claim 2");
});

test("only a transaction inside the exclusive graph gate may claim or record a chunk", () => {
  // Checked by the compiler: a plain transaction, or one admitted shared,
  // is not the claim's or the record's.
  const plainRefused: Transaction extends Parameters<
    typeof claimBulkLoadChunkTx
  >[0]
    ? false
    : true = true;
  const sharedRefused: CitationGraphTransaction<
    Transaction,
    "shared"
  > extends Parameters<typeof recordBulkLoadChunkTx>[0]
    ? false
    : true = true;
  expect([plainRefused, sharedRefused]).toEqual([true, true]);
});

test("the last chunk marks the shard loaded, and nothing moves it past its decisions", async () => {
  (await open()).unwrap("the shard opens");
  const decisions = shard.manifest.decisions;
  const last = await inGate(
    async (tx) =>
      await recordBulkLoadChunkTx(tx, {
        key,
        fromRecord: 0,
        toRecord: decisions,
        inserted: decisions - 1,
        exceptions: [
          {
            line: decisions - 1,
            sourceDocumentId: "4100009",
            kind: "slugs-exhausted",
          },
        ],
      }),
  );
  expect(last).toMatchObject({
    nextRecord: decisions,
    loaded: true,
    excepted: 1,
  });
  const beyond = await Promise.allSettled([
    inGate(
      async (tx) =>
        await recordBulkLoadChunkTx(tx, {
          key,
          fromRecord: decisions,
          toRecord: decisions + 1,
          inserted: 1,
          exceptions: [],
        }),
    ),
  ]);
  expect(beyond.at(0)?.status).toBe("rejected");
});

test("only a loaded shard's objects are marked, and marking again keeps the first mark", async () => {
  const mark = async () =>
    await inTx(async (tx) => await markBulkLoadShardObjectsTx(tx, key));
  const markedAt = async () =>
    (
      await db
        .select({ at: caseLawBulkLoadShards.objectsMarkedAt })
        .from(caseLawBulkLoadShards)
    ).at(0)?.at;
  // No load opened it yet, then it is open but not loaded.
  expect(await mark()).toBe(false);
  const opened = (await open()).unwrap("the shard opens");
  expect(opened.objectsMarked).toBe(false);
  expect(await mark()).toBe(false);
  expect(await markedAt()).toBeNull();

  const decisions = shard.manifest.decisions;
  await inGate(
    async (tx) =>
      await recordBulkLoadChunkTx(tx, {
        key,
        fromRecord: 0,
        toRecord: decisions,
        inserted: decisions,
        exceptions: [],
      }),
  );
  expect(await mark()).toBe(true);
  const first = await markedAt();
  expect(first).toBeInstanceOf(Date);
  expect(await mark()).toBe(true);
  expect(await markedAt()).toEqual(first);
  expect((await open()).unwrap("the shard reopens").objectsMarked).toBe(true);
});

test("a part is loaded only once every shard a load opened is marked", async () => {
  const isLoaded = async (named: { runId?: string; part?: string } = {}) =>
    await inTx(
      async (tx) =>
        await isBulkPartLoadedTx(tx, {
          sourceId: SOURCE_ID,
          runId: key.runId,
          part: TEST_PART,
          ...named,
        }),
    );
  expect(await isLoaded()).toBe(false);
  (await open()).unwrap("the shard opens");
  expect(await isLoaded()).toBe(false);
  const { decisions } = shard.manifest;
  await inGate(
    async (tx) =>
      await recordBulkLoadChunkTx(tx, {
        key,
        fromRecord: 0,
        toRecord: decisions,
        inserted: decisions,
        exceptions: [],
      }),
  );
  // Every row the ledger holds is loaded, and the part's next shard is not in it.
  expect(await isLoaded()).toBe(false);
  expect(
    await inTx(async (tx) => await markBulkLoadShardObjectsTx(tx, key)),
  ).toBe(true);
  expect(await isLoaded()).toBe(true);
  expect(await isLoaded({ part: `${TEST_PART}-other` })).toBe(false);
  expect(await isLoaded({ runId: `${key.runId}-other` })).toBe(false);
  // One shard still unmarked keeps the whole part from being loaded.
  const [marked] = await db.select().from(caseLawBulkLoadShards);
  await db.insert(caseLawBulkLoadShards).values({
    ...(marked ?? expect.unreachable()),
    shardId: `${key.shardId}-next`,
    objectsMarkedAt: null,
  });
  expect(await isLoaded()).toBe(false);
  await db
    .update(caseLawBulkLoadShards)
    .set({
      finalization: {
        location: TEST_EXTRACT,
        manifest: null,
        outcome: "retained-unversioned",
      },
    })
    .where(eq(caseLawBulkLoadShards.shardId, `${key.shardId}-next`));
  expect(await isLoaded()).toBe(true);
});

test("a restored shard is not loaded and does not open again, whatever its checkpoint held", async () => {
  const shardKey = key;
  const load = {
    sourceId: SOURCE_ID,
    runId: key.runId,
    extract: TEST_EXTRACT,
    part: TEST_PART,
  };
  for (const checkpoint of ["pinned", "absent"] as const) {
    // db-await-in-loop: each checkpoint is one case on an empty ledger
    await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
    await db.delete(caseLawBulkLoadShards).where(sql`true`);
    (await open()).unwrap("the shard opens");
    await db
      .update(caseLawBulkLoadShards)
      .set({
        nextRecord: shard.manifest.decisions,
        inserted: shard.manifest.decisions,
        loadedAt: sql`now()`,
        objectsMarkedAt: sql`now()`,
        ...(checkpoint === "absent" ? { finalization: null } : {}),
      })
      .where(eq(caseLawBulkLoadShards.shardId, key.shardId));
    expect(await inTx(async (tx) => await isBulkPartLoadedTx(tx, load))).toBe(
      true,
    );
    await inGate(async (tx) => await markBulkPartRestoredTx(tx, load));
    expect(await inTx(async (tx) => await isBulkPartLoadedTx(tx, load))).toBe(
      false,
    );
    // A finalizer that read the shard before the restore writes after it.
    const retained = {
      location: TEST_EXTRACT,
      manifest: null,
      outcome: "retained-unversioned",
    } as const;
    for (const late of [undefined, retained]) {
      expect(
        // db-await-in-loop: each late mark is one case
        await inTx(
          async (tx) => await markBulkLoadShardObjectsTx(tx, shardKey, late),
        ),
      ).toBe(false);
    }
    expect(await inTx(async (tx) => await isBulkPartLoadedTx(tx, load))).toBe(
      false,
    );
    const reopened = await open();
    expect(reopened.isErr() ? reopened.error : "opened").toMatchObject({
      message: expect.stringContaining("was restored"),
      refusal: { type: "ledger-mismatch" },
    });
  }
});

test("a load still running takes no chunk of a restored part, nor of a shard it opens later", async () => {
  (await open()).unwrap("the shard opens");
  const later = { ...key, shardId: `${key.shardId}-later` };
  const claim = async (shardKey: typeof key) =>
    await inGate(async (tx) => {
      await claimBulkLoadChunkTx(tx, { key: shardKey, fromRecord: 0 });
      return "claimed";
    });
  expect(await claim(key)).toBe("claimed");
  await inGate(
    async (tx) =>
      await markBulkPartRestoredTx(tx, {
        sourceId: SOURCE_ID,
        runId: key.runId,
        extract: TEST_EXTRACT,
        part: TEST_PART,
      }),
  );
  await db.execute(sql`
    INSERT INTO case_law_bulk_load_shards
      (source_id, run_id, shard_id, writes, extract, part, manifest_sha256,
       decisions, quarantined)
    SELECT source_id, run_id, ${later.shardId}, writes, extract, part,
           manifest_sha256, decisions, quarantined
      FROM case_law_bulk_load_shards
     WHERE shard_id = ${key.shardId}
  `);
  for (const shardKey of [key, later]) {
    expect(
      // db-await-in-loop: each shard is one case
      String(await rejectionOf(claim(shardKey))),
    ).toContain("was restored");
  }
});

test("a login the ledger does not admit reads whether a part is loaded", async () => {
  (await open()).unwrap("the shard opens");
  await db
    .update(caseLawBulkLoadShards)
    .set({
      nextRecord: shard.manifest.decisions,
      inserted: shard.manifest.decisions,
      loadedAt: sql`now()`,
      objectsMarkedAt: sql`now()`,
    })
    .where(eq(caseLawBulkLoadShards.shardId, key.shardId));
  await db.execute(sql`CREATE ROLE ledger_test_login NOLOGIN NOBYPASSRLS`);
  await db.execute(sql`GRANT stella_ingestion TO ledger_test_login`);
  try {
    const roles = await inTx(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE ledger_test_login`);
      const loaded = await isBulkPartLoadedTx(tx, {
        sourceId: SOURCE_ID,
        runId: key.runId,
        part: TEST_PART,
      });
      const [role] = executedRows(
        await tx.execute(sql`SELECT current_user::text AS name`),
      );
      return { loaded, role };
    });
    // The caller goes on in the role it had.
    expect(roles).toEqual({
      loaded: true,
      role: { name: "ledger_test_login" },
    });
  } finally {
    await db.execute(sql`DROP OWNED BY ledger_test_login`);
    await db.execute(sql`DROP ROLE ledger_test_login`);
  }
});

test("a chunk whose counts or exception lines do not tile its lines is refused before any write", async () => {
  (await open()).unwrap("the shard opens");
  const attempt = async (
    options: Omit<Parameters<typeof recordBulkLoadChunkTx>[1], "key">,
  ) => {
    const settled = await Promise.allSettled([
      inGate(
        async (tx) => await recordBulkLoadChunkTx(tx, { key, ...options }),
      ),
    ]);
    return settled.at(0);
  };
  expect({
    miscounted: await attempt({
      fromRecord: 0,
      toRecord: 3,
      inserted: 3,
      exceptions: [{ line: 0, sourceDocumentId: "1", kind: "stored" }],
    }),
    outside: await attempt({
      fromRecord: 0,
      toRecord: 2,
      inserted: 1,
      exceptions: [{ line: 2, sourceDocumentId: "1", kind: "stored" }],
    }),
    twice: await attempt({
      fromRecord: 0,
      toRecord: 2,
      inserted: 0,
      exceptions: [
        { line: 1, sourceDocumentId: "1", kind: "stored" },
        { line: 1, sourceDocumentId: "2", kind: "stored" },
      ],
    }),
    empty: await attempt({
      fromRecord: 0,
      toRecord: 0,
      inserted: 0,
      exceptions: [],
    }),
  }).toEqual({
    miscounted: expect.objectContaining({ status: "rejected" }),
    outside: expect.objectContaining({ status: "rejected" }),
    twice: expect.objectContaining({
      status: "rejected",
      reason: expect.objectContaining({
        message: expect.stringContaining("names an exception line twice"),
      }),
    }),
    empty: expect.objectContaining({ status: "rejected" }),
  });
  expect((await open()).unwrap("reopens").nextRecord).toBe(0);
});
