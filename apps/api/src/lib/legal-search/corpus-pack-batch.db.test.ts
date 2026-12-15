import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { persistedDocumentAstSchema } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSources,
  corpusAddressHolds,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { zstdDecompressToString } from "@/api/lib/compression";
import {
  cancelCaseLawCorpusUploadIntents,
  claimStagedCaseLawCorpusUploadsTx,
  completeCaseLawCorpusUploadIntentCleanups,
  CORPUS_UPLOAD_TRANSFER_MARGIN_MS,
  giveUpWithdrawnCorpusCopyTx,
  isCorpusObjectInUseTx,
  reconcileCaseLawCorpusUploadIntents,
  recordCorpusPackRefsTx,
  settleReservedCaseLawCorpusUpload,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  CORPUS_ADDRESS_HOLD_SETTLE_MS,
  settleCorpusAddressHolds,
} from "@/api/lib/legal-search/corpus-address-holds";
import {
  corpusContentHash,
  type CorpusPayload,
} from "@/api/lib/legal-search/corpus-content-hash";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  CorpusPackError,
  decodePackFooter,
} from "@/api/lib/legal-search/corpus-pack";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import {
  openCorpusPackBatch,
  reservedTransferSignal,
  stageFramedCorpusPayloads,
  stageNewCorpusPayloads,
} from "@/api/lib/legal-search/corpus-pack-batch";
import type {
  CorpusPackBatch,
  CorpusPackBatchEntry,
  CorpusPackBatchOutcomes,
  CorpusPackStageEntry,
  CorpusTransfer,
  FramedCorpusStageEntry,
} from "@/api/lib/legal-search/corpus-pack-batch";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { corpusPayloadFrames } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  CORPUS_TRANSFER_MAX_BYTES,
  planCorpusDocumentWrite,
  readCorpusBytesAt,
  storedCorpusWrite,
} from "@/api/lib/legal-search/corpus-storage";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import {
  CORPUS_TOMBSTONE_REASON,
  writeCaseLawWithdrawalTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The batch is what makes an ingestion page one transfer instead of one per
 * decision, so what it has to prove is not that a pack encodes: it is that a
 * page's decisions land in the same pack, that the reservations that own that
 * pack exist before it is transferred, and that one decision failing to
 * settle costs the page nothing but that decision.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-0000000003a0",
);
const FIRST_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000003a1",
);
const SECOND_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000003a2",
);
const THIRD_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000003a3",
);
const DECISION_IDS = [FIRST_DECISION_ID, SECOND_DECISION_ID, THIRD_DECISION_ID];

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fake: ReturnType<typeof startFakeS3>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);
  fake = startFakeS3();
});

afterAll(async () => {
  fake.stop();
  await client.close();
});

const cleanUp = async () =>
  await reconcileCaseLawCorpusUploadIntents({
    limit: 10,
    scopedDb,
    signal: new AbortController().signal,
  });

/** The objects the store was asked to delete. */
const deletedKeys = (): string[] =>
  fake.requests.flatMap(({ method, key }) =>
    method === "DELETE" ? [key] : [],
  );

/** The test's clock: no delete request sent so far can still be applied. */
const endEveryHoldSettleTime = async () => {
  await db
    .update(corpusAddressHolds)
    .set({
      attemptedAt: sql`${corpusAddressHolds.attemptedAt} - make_interval(secs => ${CORPUS_ADDRESS_HOLD_SETTLE_MS / 1000})`,
    })
    .where(sql`true`);
};

beforeEach(async () => {
  fake.objects.clear();
  fake.requests.length = 0;
  await db.delete(corpusAddressHolds).where(sql`true`);
  await db.delete(caseLawCorpusTombstones).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "pack-batch",
    name: "Pack batch",
  });
  await db.insert(caseLawDecisions).values(
    DECISION_IDS.map((id, index) => ({
      id,
      sourceId: SOURCE_ID,
      caseNumber: `4 As ${index}/2008`,
      court: "Nejvyšší správní soud",
      country: "CZE",
      language: "cs",
    })),
  );
});

/** A batch that could not answer at all is a failure of the test, not a case. */
const unwrapOutcomes = (
  flushed: Awaited<ReturnType<CorpusPackBatch["flush"]>>,
): CorpusPackBatchOutcomes => {
  if (Result.isError(flushed)) {
    throw flushed.error;
  }
  return flushed.value;
};

type SettledWrite = {
  decisionId: SafeId<"caseLawDecision">;
  written: WriteCorpusResult | null;
};

const entryFor = (
  decisionId: SafeId<"caseLawDecision">,
  text: string,
  settled: SettledWrite[],
  settle?: CorpusPackBatchEntry["settle"],
): CorpusPackBatchEntry => ({
  decisionId,
  jurisdiction: "CZE",
  payload: {
    text,
    sections: [{ index: 0, type: "ruling", title: null, text }],
    ast: null,
  },
  stored: null,
  settle:
    settle ??
    (async ({ intentId, written }) => {
      settled.push({ decisionId, written });
      // What the real settlement does in the transaction that repoints the
      // row: the reservation stops owning addresses the row now carries.
      await db
        .delete(caseLawCorpusUploadIntents)
        .where(eq(caseLawCorpusUploadIntents.id, intentId));
      return { type: "settled" };
    }),
});

/** The denial list as the corpus reader asks for it, over the test database. */
const tombstonesFrom =
  (database: typeof db) =>
  async (locations: readonly string[]): Promise<ReadonlySet<string>> => {
    const rows = await database
      .select({ location: caseLawCorpusTombstones.location })
      .from(caseLawCorpusTombstones)
      .where(inArray(caseLawCorpusTombstones.location, [...locations]));
    return new Set(rows.map((row) => row.location));
  };

/** Records what was transferred, and what the database held at that moment. */
const recordingTransfer = () => {
  const transferred: EncodedPack[] = [];
  const reservedAtTransfer: string[] = [];
  const transfer = {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: async ({ packs }) => {
      transferred.push(...packs);
      const rows = await db
        .select({ packKey: caseLawCorpusUploadIntents.packKey })
        .from(caseLawCorpusUploadIntents);
      reservedAtTransfer.push(
        ...rows.flatMap(({ packKey }) => (packKey === null ? [] : [packKey])),
      );
      return await Promise.resolve(Result.ok(undefined));
    },
  } as const satisfies CorpusTransfer;
  return { transferred, reservedAtTransfer, transfer };
};

test("a page of decisions becomes one pack whose members they all address", async () => {
  const settled: SettledWrite[] = [];
  const { transferred, reservedAtTransfer, transfer } = recordingTransfer();
  const batch = openCorpusPackBatch({ scopedDb, transfer });
  for (const [index, decisionId] of DECISION_IDS.entries()) {
    batch.enqueue(entryFor(decisionId, `Rozsudek ${index}.`, settled)).unwrap();
  }

  const outcomes = unwrapOutcomes(await batch.flush());

  expect([...outcomes.values()]).toEqual(
    DECISION_IDS.map(() => ({ type: "settled" })),
  );
  expect(transferred).toHaveLength(1);
  const pack = transferred.at(0) ?? expect.unreachable();
  // Three payloads for each of three decisions, in one object.
  const decoded = await decodePackFooter(pack.bytes);
  if (Result.isError(decoded)) {
    throw decoded.error;
  }
  const footer = decoded.value;
  expect(footer.members).toHaveLength(9);
  expect(new Set(footer.members.map(({ documentId }) => documentId))).toEqual(
    new Set(DECISION_IDS),
  );

  expect(settled).toHaveLength(3);
  for (const { written } of settled) {
    const location = parseCorpusLocation(written?.textKey ?? "");
    expect(location.type).toBe("packed");
    if (location.type !== "packed") {
      continue;
    }
    expect(location.packKey).toBe(pack.packKey);
    // The address carries the digest the reader verifies against.
    expect(location.sha256).toMatch(/^[0-9a-f]{64}$/u);
  }

  // Every one of those addresses was owned by a reservation before the pack
  // left the process, which is what makes an orphaned pack recoverable.
  expect(reservedAtTransfer).toEqual(DECISION_IDS.map(() => pack.packKey));
  expect(
    await db
      .select({ id: caseLawCorpusUploadIntents.id })
      .from(caseLawCorpusUploadIntents),
  ).toEqual([]);
});

test("a decision whose payload is unchanged contributes no member", async () => {
  const settled: SettledWrite[] = [];
  const first = recordingTransfer();
  const firstBatch = openCorpusPackBatch({
    scopedDb,
    transfer: first.transfer,
  });
  firstBatch
    .enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek.", settled))
    .unwrap();
  unwrapOutcomes(await firstBatch.flush());
  const stored = settled.at(0)?.written ?? expect.unreachable();
  await db
    .update(caseLawDecisions)
    .set({
      textS3Key: stored.textKey,
      normalizedS3Key: stored.sectionsKey,
      astS3Key: stored.astKey,
    })
    .where(eq(caseLawDecisions.id, FIRST_DECISION_ID));

  const resettled: SettledWrite[] = [];
  const second = recordingTransfer();
  const secondBatch = openCorpusPackBatch({
    scopedDb,
    transfer: second.transfer,
  });
  secondBatch
    .enqueue({
      ...entryFor(FIRST_DECISION_ID, "Rozsudek.", resettled),
      stored,
    })
    .unwrap();

  unwrapOutcomes(await secondBatch.flush());

  // A re-observation of the same document re-packs nothing: the addresses the
  // row already carries name this jurisdiction's partition and this payload.
  expect(second.transferred).toEqual([]);
  expect(resettled.at(0)?.written).toEqual(stored);
});

test("one decision that cannot settle leaves the rest of the page settled", async () => {
  const settled: SettledWrite[] = [];
  const failure = new Error("row fence lost");
  const { transfer } = recordingTransfer();
  const batch = openCorpusPackBatch({ scopedDb, transfer });
  batch.enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled)).unwrap();
  batch
    .enqueue(
      entryFor(SECOND_DECISION_ID, "Rozsudek 1.", settled, async () => {
        await Promise.resolve();
        throw failure;
      }),
    )
    .unwrap();
  batch.enqueue(entryFor(THIRD_DECISION_ID, "Rozsudek 2.", settled)).unwrap();

  const outcomes = unwrapOutcomes(await batch.flush());

  expect(outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  expect(outcomes.get(THIRD_DECISION_ID)).toEqual({ type: "settled" });
  expect(outcomes.get(SECOND_DECISION_ID)).toEqual({
    type: "failed",
    error: failure,
  });
  // Its members stay in the pack unreferenced; the reservation left behind is
  // what makes them reclaimable.
  expect(
    await db
      .select({
        decisionId: caseLawCorpusUploadIntents.decisionId,
        status: caseLawCorpusUploadIntents.status,
      })
      .from(caseLawCorpusUploadIntents)
      .where(eq(caseLawCorpusUploadIntents.decisionId, SECOND_DECISION_ID)),
  ).toEqual([
    {
      decisionId: SECOND_DECISION_ID,
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    },
  ]);
});

/**
 * A settlement that records the pointer and its pack reference the way the
 * fenced one does, so the liveness question below has something to answer.
 */
/**
 * The test's clock: every reservation's lease has ended, and so has the wait
 * of every one released for cleanup.
 */
const endEveryLease = async () => {
  const past = new Date("2020-01-01T00:00:00.000Z");
  await db
    .update(caseLawCorpusUploadIntents)
    .set({
      leaseExpiresAt: past,
      nextCleanupAt: sql`CASE WHEN ${caseLawCorpusUploadIntents.nextCleanupAt} IS NULL THEN NULL ELSE ${past.toISOString()}::timestamptz END`,
    })
    .where(sql`true`);
};

const recordingSettle =
  (decisionId: SafeId<"caseLawDecision">): CorpusPackBatchEntry["settle"] =>
  async ({ intentId, written }) => {
    const textLocation = parseCorpusLocation(written?.textKey ?? "");
    await db
      .update(caseLawDecisions)
      .set({
        textS3Key: written?.textKey ?? null,
        normalizedS3Key: written?.sectionsKey ?? null,
        astS3Key: written?.astKey ?? null,
        contentHash: written?.contentHash ?? null,
      })
      .where(eq(caseLawDecisions.id, decisionId));
    if (textLocation.type === "packed") {
      await db.insert(caseLawCorpusPackRefs).values({
        decisionId,
        kind: "text",
        packKey: textLocation.packKey,
        location: written?.textKey ?? "",
      });
    }
    await db
      .delete(caseLawCorpusUploadIntents)
      .where(eq(caseLawCorpusUploadIntents.id, intentId));
    return { type: "settled" };
  };

test("a decision that fails after the transfer leaves its members discoverable", async () => {
  const settled: SettledWrite[] = [];
  const { transferred, transfer } = recordingTransfer();
  const batch = openCorpusPackBatch({ scopedDb, transfer });
  batch.enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled)).unwrap();
  batch
    .enqueue(
      entryFor(SECOND_DECISION_ID, "Rozsudek 1.", settled, async () => {
        await Promise.resolve();
        throw new Error("row fence lost after the pack landed");
      }),
    )
    .unwrap();

  await batch.flush();

  const pack = transferred.at(0) ?? expect.unreachable();
  // The pack holds both decisions' payloads whatever became of the rows.
  const decoded = await decodePackFooter(pack.bytes);
  if (Result.isError(decoded)) {
    throw decoded.error;
  }
  expect(decoded.value.members).toHaveLength(6);
  const orphaned = (
    await db
      .select({
        status: caseLawCorpusUploadIntents.status,
        packKey: caseLawCorpusUploadIntents.packKey,
        textKey: caseLawCorpusUploadIntents.textS3Key,
      })
      .from(caseLawCorpusUploadIntents)
      .where(eq(caseLawCorpusUploadIntents.decisionId, SECOND_DECISION_ID))
  ).at(0);
  // Its row points nowhere, so the only record of the bytes it left behind
  // is the reservation: it names the pack and the exact addresses inside it.
  expect(orphaned?.status).toBe(CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP);
  expect(orphaned?.packKey).toBe(pack.packKey);
  expect(parseCorpusLocation(orphaned?.textKey ?? "")).toMatchObject({
    type: "packed",
    packKey: pack.packKey,
  });
});

test("a reclaimed reservation never releases a pack another row still reaches into", async () => {
  const settled: SettledWrite[] = [];
  const { transferred, transfer } = recordingTransfer();
  const first = openCorpusPackBatch({ scopedDb, transfer });
  first
    .enqueue({
      ...entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled),
      settle: recordingSettle(FIRST_DECISION_ID),
    })
    .unwrap();
  first
    .enqueue(
      entryFor(SECOND_DECISION_ID, "Rozsudek 1.", settled, async () => {
        await Promise.resolve();
        throw new Error("row fence lost after the pack landed");
      }),
    )
    .unwrap();
  unwrapOutcomes(await first.flush());
  const sharedPack = (transferred.at(0) ?? expect.unreachable()).packKey;

  // The abandoned reservation's lease runs out, which is what makes a later
  // batch free to take the decision over.
  await db
    .update(caseLawCorpusUploadIntents)
    .set({
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
      nextCleanupAt: null,
      leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z"),
    })
    .where(eq(caseLawCorpusUploadIntents.decisionId, SECOND_DECISION_ID));

  const reclaimed: SettledWrite[] = [];
  const second = openCorpusPackBatch({
    scopedDb,
    transfer: recordingTransfer().transfer,
  });
  second
    .enqueue({
      ...entryFor(SECOND_DECISION_ID, "Rozsudek 1 v2.", reclaimed),
      settle: recordingSettle(SECOND_DECISION_ID),
    })
    .unwrap();

  expect(unwrapOutcomes(await second.flush()).get(SECOND_DECISION_ID)).toEqual({
    type: "settled",
  });

  // Cleanup now runs against the reservation the reclaim superseded. Its
  // addresses sit in the pack the first decision's row still reaches into,
  // so nothing about that pack may be released.
  const reconciled = await cleanUp();

  // The cleanup did claim it, so a vacuous run proves nothing here. Its row
  // goes — a reservation inside a pack other rows keep alive has nothing to
  // reclaim, and keeping it would retry it for ever — but the pack itself is
  // untouched.
  expect(reconciled.claimed).toBeGreaterThan(0);
  expect(reconciled.cleaned).toBeGreaterThan(0);
  expect(deletedKeys()).toEqual([]);
  expect(
    await db
      .select({ location: caseLawCorpusTombstones.location })
      .from(caseLawCorpusTombstones),
  ).toEqual([]);
  expect(
    (
      await db
        .select({ packKey: caseLawCorpusPackRefs.packKey })
        .from(caseLawCorpusPackRefs)
        .where(eq(caseLawCorpusPackRefs.decisionId, FIRST_DECISION_ID))
    ).map(({ packKey }) => packKey),
  ).toEqual([sharedPack]);
});

test("a staged transfer that fails in any way leaves no reservation holding its decisions", async () => {
  // Decisions nothing has stored yet: the stage reserves them before the
  // transfer. Whether the transfer answers with an error or throws, the
  // decisions take the unstaged path, which must not meet these reservations.
  const fresh = [
    toSafeId<"caseLawDecision">("0198e331-e578-7000-8000-0000000003b1"),
    toSafeId<"caseLawDecision">("0198e331-e578-7000-8000-0000000003b2"),
  ];
  const entries = fresh.map((decisionId, index): CorpusPackStageEntry => ({
    decisionId,
    jurisdiction: "CZE",
    payload: {
      text: `Rozsudek ${index}.`,
      sections: [
        { index: 0, type: "ruling", title: null, text: `Rozsudek ${index}.` },
      ],
      ast: null,
    },
  }));
  const failures = [
    async () =>
      await Promise.resolve(
        Result.err(new CorpusPackError({ message: "bucket unreachable" })),
      ),
    async () =>
      await Promise.reject(
        new CorpusPackError({ message: "connection reset mid-transfer" }),
      ),
  ];
  for (const putPacks of failures) {
    await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
    const staged = await stageNewCorpusPayloads({
      scopedDb,
      putPacks,
      entries,
    });
    expect(staged.size).toBe(0);
    const intents = await db
      .select({ status: caseLawCorpusUploadIntents.status })
      .from(caseLawCorpusUploadIntents)
      .where(inArray(caseLawCorpusUploadIntents.decisionId, fresh));
    // Reserved, then handed to cleanup: none left active.
    expect(intents.map(({ status }) => status)).toEqual([
      CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
      CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    ]);
  }
});

test("a batch transfer that throws leaves its reservations to cleanup", async () => {
  const settled: SettledWrite[] = [];
  const throwing = openCorpusPackBatch({
    scopedDb,
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
      putPacks: async () =>
        await Promise.reject(
          new CorpusPackError({ message: "connection reset mid-transfer" }),
        ),
    },
  });
  throwing
    .enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled))
    .unwrap();
  throwing
    .enqueue(entryFor(SECOND_DECISION_ID, "Rozsudek 1.", settled))
    .unwrap();
  const outcomes = unwrapOutcomes(await throwing.flush());
  expect(
    [FIRST_DECISION_ID, SECOND_DECISION_ID].map(
      (decisionId) => outcomes.get(decisionId)?.type,
    ),
  ).toEqual(["failed", "failed"]);
  expect(settled).toEqual([]);
  const intents = await db
    .select({ status: caseLawCorpusUploadIntents.status })
    .from(caseLawCorpusUploadIntents);
  expect(intents.map(({ status }) => status)).toEqual([
    CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
  ]);
});

test("a failed transfer is reclaimed without denying the addresses its retry reuses", async () => {
  const settled: SettledWrite[] = [];
  const failing = openCorpusPackBatch({
    scopedDb,
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
      putPacks: async () =>
        await Promise.resolve(
          Result.err(new CorpusPackError({ message: "bucket unreachable" })),
        ),
    },
  });
  failing.enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled)).unwrap();
  failing
    .enqueue(entryFor(SECOND_DECISION_ID, "Rozsudek 1.", settled))
    .unwrap();
  unwrapOutcomes(await failing.flush());

  // Cleanup owns the reservations of a transfer that never landed, once
  // their lease ends: until then a write the transfer started may still land.
  expect((await cleanUp()).claimed).toBe(0);
  await endEveryLease();
  expect((await cleanUp()).claimed).toBe(2);
  // The pack is not there, so there is nothing to delete, only to hold.
  expect(deletedKeys()).toEqual([]);
  const released = (await db.select().from(corpusAddressHolds)).map(
    ({ address }) => address,
  );
  expect(released).toHaveLength(1);

  // The page is retried: the same payloads derive the same addresses.
  const retried: SettledWrite[] = [];
  const { transferred, transfer } = recordingTransfer();
  const retryPage = async () => {
    const retry = openCorpusPackBatch({ scopedDb, transfer });
    retry
      .enqueue({
        ...entryFor(FIRST_DECISION_ID, "Rozsudek 0.", retried),
        settle: recordingSettle(FIRST_DECISION_ID),
      })
      .unwrap();
    retry
      .enqueue({
        ...entryFor(SECOND_DECISION_ID, "Rozsudek 1.", retried),
        settle: recordingSettle(SECOND_DECISION_ID),
      })
      .unwrap();
    return unwrapOutcomes(await retry.flush());
  };

  // The removal is not over, so the retry uploads nothing yet.
  const early = await retryPage();
  expect([...early.values()].map(({ type }) => type)).not.toContain("settled");
  expect(transferred).toEqual([]);

  await endEveryHoldSettleTime();
  expect(
    await settleCorpusAddressHolds({
      isInUse: isCorpusObjectInUseTx,
      limit: 10,
      scopedDb,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ released: 1 });
  const outcomes = await retryPage();

  expect(outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  expect(outcomes.get(SECOND_DECISION_ID)).toEqual({ type: "settled" });
  const pack = transferred.at(0) ?? expect.unreachable();

  // Nothing about the abandoned attempt may deny the retry: a reservation
  // whose PUT never landed owns no bytes any reader was ever told about, so
  // tombstoning its planned addresses would make the settled rows above
  // unreadable for good.
  expect(
    await db
      .select({ location: caseLawCorpusTombstones.location })
      .from(caseLawCorpusTombstones),
  ).toEqual([]);
  const readFromPack = async (
    storedKey: string,
    bytes: Uint8Array,
  ): Promise<number> => {
    const location = parseCorpusLocation(storedKey);
    if (location.type !== "packed") {
      throw new Error("the retry did not settle a packed address");
    }
    const read = await readCorpusBytesAt({
      location,
      maxBytes: CORPUS_TRANSFER_MAX_BYTES,
      signal: AbortSignal.timeout(1000),
      readRange: async ({ offset, length }) =>
        await Promise.resolve(bytes.subarray(offset, offset + length)),
      readTombstones: tombstonesFrom(db),
    });
    return read.byteLength;
  };
  const read = await Promise.all(
    retried.map(
      async ({ written }) =>
        await readFromPack(written?.textKey ?? "", pack.bytes),
    ),
  );
  // Every settled address serves its member: the digest in the address
  // matches the bytes, and no tombstone refuses them.
  expect(read).toEqual(
    retried.map(({ written }) => {
      const location = parseCorpusLocation(written?.textKey ?? "");
      return location.type === "packed" ? location.length : 0;
    }),
  );
  // It is the pack the cleanup had held.
  expect(released).toEqual([pack.packKey]);
});

test("a reservation withdrawn while its transfer runs is cleaned once that transfer can no longer land", async () => {
  const settled: SettledWrite[] = [];
  const batch = openCorpusPackBatch({
    scopedDb,
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
      putPacks: async (transfer) => {
        // The decision is withdrawn while its pack is on the wire: the
        // withdrawal cancels the reservation, deletes what it names, and
        // completes the cleanup of what it deleted.
        const cancelled = await db.transaction(
          async (tx) =>
            await cancelCaseLawCorpusUploadIntents({
              decisionIds: [FIRST_DECISION_ID],
              tx: testTransaction(tx),
            }),
        );
        await completeCaseLawCorpusUploadIntentCleanups({
          intentIds: cancelled.map(({ id }) => id),
          scopedDb,
        });
        return await putCorpusPacks(transfer);
      },
    },
  });
  batch
    .enqueue(
      entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled, async () => {
        await Promise.resolve();
        return { type: "redacted-or-missing" };
      }),
    )
    .unwrap();
  unwrapOutcomes(await batch.flush());

  // A sweep before the lease ends would confirm a deletion the landing
  // write then undoes, and drop the only record of those bytes.
  expect((await cleanUp()).claimed).toBe(0);
  expect(deletedKeys()).toEqual([]);
  await endEveryLease();
  expect(fake.objects.size).toBe(1);
  expect((await cleanUp()).claimed).toBe(1);
  expect(deletedKeys()).toHaveLength(1);
  expect(fake.objects.size).toBe(0);
});

/** Another writer is transferring for these decisions, its lease still live. */
const heldByAnotherWriter = async (
  decisionIds: readonly SafeId<"caseLawDecision">[],
) => {
  await db.insert(caseLawCorpusUploadIntents).values(
    decisionIds.map((decisionId) => ({
      decisionId,
      textS3Key: `other-writer/${decisionId}/text`,
      normalizedS3Key: `other-writer/${decisionId}/sections`,
      astS3Key: `other-writer/${decisionId}/ast`,
      leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })),
  );
};

test("a pack none of whose decisions this batch reserved is never transferred", async () => {
  await heldByAnotherWriter([FIRST_DECISION_ID, SECOND_DECISION_ID]);
  const { transferred, transfer } = recordingTransfer();
  const batch = openCorpusPackBatch({ scopedDb, transfer });
  batch.enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek 0.", [])).unwrap();
  batch.enqueue(entryFor(SECOND_DECISION_ID, "Rozsudek 1.", [])).unwrap();

  const outcomes = unwrapOutcomes(await batch.flush());

  // Its bytes would land with no reservation naming them, so no cleanup
  // could ever find them.
  expect(transferred).toEqual([]);
  expect(outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "busy" });
  expect(outcomes.get(SECOND_DECISION_ID)).toEqual({ type: "busy" });
});

test("in the object layout a decision this batch did not reserve writes nothing", async () => {
  await heldByAnotherWriter([THIRD_DECISION_ID]);
  const wroteFor: string[] = [];
  const batch = openCorpusPackBatch({
    scopedDb,
    transfer: {
      layout: "objects",
      writeObjects: async (input) => {
        wroteFor.push(input.documentId);
        const planned = planCorpusDocumentWrite(input);
        return await Promise.resolve(
          Result.ok(
            planned.type === "put"
              ? { type: "written" as const, written: planned.written }
              : planned,
          ),
        );
      },
    },
  });
  for (const [decisionId, text] of [
    [FIRST_DECISION_ID, "Rozsudek 0."],
    [THIRD_DECISION_ID, "Rozsudek 2."],
  ] as const) {
    batch
      .enqueue({
        ...entryFor(decisionId, text, []),
        settle: recordingSettle(decisionId),
      })
      .unwrap();
  }

  const outcomes = unwrapOutcomes(await batch.flush());

  expect(wroteFor).toEqual([FIRST_DECISION_ID]);
  expect(outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  expect(outcomes.get(THIRD_DECISION_ID)).toEqual({ type: "busy" });
});

test("a transfer runs under its reservations' deadline, before their lease ends", async () => {
  const seen: (AbortSignal | undefined)[] = [];
  const batch = openCorpusPackBatch({
    scopedDb,
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
      putPacks: async ({ signal }) => {
        seen.push(signal);
        return await Promise.resolve(Result.ok(undefined));
      },
    },
  });
  batch
    .enqueue({
      ...entryFor(FIRST_DECISION_ID, "Rozsudek 0.", []),
      settle: recordingSettle(FIRST_DECISION_ID),
    })
    .unwrap();
  unwrapOutcomes(await batch.flush());

  // The batch was given no signal of its own; the transfer still has one.
  const [signal] = seen;
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(signal?.aborted).toBe(false);

  // The deadline is read against the clock the caller passes.
  const now = new Date("2026-06-01T12:00:00.000Z").getTime();
  const reservedUntil = (leaseExpiresAt: Date) =>
    new Map([
      [
        FIRST_DECISION_ID,
        {
          type: "reserved" as const,
          intentId: toSafeId<"caseLawCorpusUploadIntent">(
            "0198e331-e578-7000-8000-0000000003b1",
          ),
          written: {
            textKey: "t",
            sectionsKey: "n",
            astKey: "a",
            contentHash: "h",
          },
          leaseExpiresAt,
        },
      ],
    ]);
  // Inside the margin: the transfer must not start.
  const lapsed = reservedTransferSignal({
    reserved: reservedUntil(
      new Date(now + CORPUS_UPLOAD_TRANSFER_MARGIN_MS - 1),
    ),
    signal: undefined,
    nowMs: now,
  });
  expect(lapsed?.aborted).toBe(true);
  expect(lapsed?.reason).toBeInstanceOf(DOMException);
  // Just outside it: running, then stopped at the deadline.
  const closing = reservedTransferSignal({
    reserved: reservedUntil(
      new Date(now + CORPUS_UPLOAD_TRANSFER_MARGIN_MS + 50),
    ),
    signal: undefined,
    nowMs: now,
  });
  expect(closing?.aborted).toBe(false);
  await new Promise<undefined>((resolve) => {
    closing?.addEventListener("abort", () => resolve(undefined), {
      once: true,
    });
  });
  expect(closing?.aborted).toBe(true);
  // The batch's own signal still stops it.
  const caller = new AbortController();
  const joined = reservedTransferSignal({
    reserved: reservedUntil(
      new Date(now + 10 * CORPUS_UPLOAD_TRANSFER_MARGIN_MS),
    ),
    signal: caller.signal,
    nowMs: now,
  });
  caller.abort();
  expect(joined?.aborted).toBe(true);
});

test("the object layout writes one object per payload and settles the same rows", async () => {
  const settled: SettledWrite[] = [];
  const written: string[] = [];
  const batch = openCorpusPackBatch({
    scopedDb,
    transfer: {
      layout: "objects",
      writeObjects: async (input) => {
        const planned = planCorpusDocumentWrite(input);
        if (planned.type !== "put") {
          return Result.ok(planned);
        }
        written.push(planned.written.textKey);
        return Result.ok({
          type: "written",
          written: planned.written,
        });
      },
    },
  });
  batch.enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled)).unwrap();
  batch.enqueue(entryFor(SECOND_DECISION_ID, "Rozsudek 1.", settled)).unwrap();

  const outcomes = unwrapOutcomes(await batch.flush());

  // The deployment that has nowhere to put a pack's erasure debt keeps the
  // layout the corpus has always had, through the same batch, the same
  // reservations and the same settlement.
  expect([...outcomes.values()]).toEqual([
    { type: "settled" },
    { type: "settled" },
  ]);
  // Nothing is packed: an `objects` transfer carries no pack client at all,
  // so the pack path is unreachable rather than merely unused.
  expect(written).toHaveLength(2);
  for (const { written: addresses } of settled) {
    expect(parseCorpusLocation(addresses?.textKey ?? "").type).toBe("object");
  }
});

/** A packed transfer that records the decisions it stores as objects too. */
const recordingBothLayouts = () => {
  const { transferred, transfer } = recordingTransfer();
  const objectsFor: string[] = [];
  return {
    transferred,
    objectsFor,
    transfer: {
      ...transfer,
      writeObjects: async (input) => {
        objectsFor.push(input.documentId);
        const planned = planCorpusDocumentWrite(input);
        return await Promise.resolve(
          Result.ok(
            planned.type === "put"
              ? { type: "written" as const, written: planned.written }
              : planned,
          ),
        );
      },
    } as const satisfies CorpusTransfer,
  };
};

type StoreBatchOptions = {
  texts: readonly (readonly [SafeId<"caseLawDecision">, string])[];
  stored?: WriteCorpusResult;
};

/** Store these documents in one batch and say where each one settled. */
const storeBatch = async ({ texts, stored }: StoreBatchOptions) => {
  const settled: SettledWrite[] = [];
  const { transferred, objectsFor, transfer } = recordingBothLayouts();
  const batch = openCorpusPackBatch({ scopedDb, transfer });
  for (const [decisionId, text] of texts) {
    batch
      .enqueue({
        ...entryFor(decisionId, text, settled),
        stored: stored ?? null,
      })
      .unwrap();
  }
  const outcomes = unwrapOutcomes(await batch.flush());
  return {
    outcomes,
    transferred,
    objectsFor,
    writtenFor: (decisionId: SafeId<"caseLawDecision">): WriteCorpusResult =>
      settled.find((write) => write.decisionId === decisionId)?.written ??
      expect.unreachable(),
  };
};

const memberAddresses = ({
  textKey,
  sectionsKey,
  astKey,
}: WriteCorpusResult): string[] => [textKey, sectionsKey, astKey];

const tombstoneRows = (
  decisionId: SafeId<"caseLawDecision">,
  addresses: readonly string[],
) =>
  addresses.map((location) => {
    const parsed = parseCorpusLocation(location);
    return {
      location,
      packKey: parsed.type === "packed" ? parsed.packKey : expect.unreachable(),
      decisionId,
      reason: CORPUS_TOMBSTONE_REASON.REDACTION,
    };
  });

/** Readers refuse these members from now on, as after a removal. */
const denyMembers = async (
  decisionId: SafeId<"caseLawDecision">,
  written: WriteCorpusResult,
) => {
  await db
    .insert(caseLawCorpusTombstones)
    .values(tombstoneRows(decisionId, memberAddresses(written)));
};

const refusedAddresses = async (
  written: readonly WriteCorpusResult[],
): Promise<string[]> => [
  ...(await tombstonesFrom(db)(written.flatMap(memberAddresses))),
];

const PAGE = DECISION_IDS.map(
  (decisionId, index) => [decisionId, `Rozsudek ${index}.`] as const,
);

test.each([
  { name: "one decision", denied: [FIRST_DECISION_ID] },
  { name: "two decisions", denied: [FIRST_DECISION_ID, THIRD_DECISION_ID] },
  { name: "every decision", denied: DECISION_IDS },
])(
  "the same page stored again never settles on a refused address: $name",
  async ({ denied }) => {
    const first = await storeBatch({ texts: PAGE });
    for (const decisionId of denied) {
      // db-await-in-loop: at most three fixture rows, one decision each
      await denyMembers(decisionId, first.writtenFor(decisionId));
    }

    const second = await storeBatch({ texts: PAGE });

    expect([...second.outcomes.values()]).toEqual(
      DECISION_IDS.map(() => ({ type: "settled" })),
    );
    expect(await refusedAddresses(DECISION_IDS.map(second.writtenFor))).toEqual(
      [],
    );
    // Only the refused ones leave the pack; the rest keep its addresses.
    expect(second.objectsFor).toHaveLength(denied.length);
    expect(new Set(second.objectsFor)).toEqual(new Set(denied));
    for (const decisionId of DECISION_IDS) {
      const isDenied = denied.includes(decisionId);
      const { textKey } = second.writtenFor(decisionId);
      expect(parseCorpusLocation(textKey).type).toBe(
        isDenied ? "object" : "packed",
      );
      expect(textKey === first.writtenFor(decisionId).textKey).toBe(!isDenied);
    }
    // No pack is sent for a page none of whose decisions it would serve.
    expect(second.transferred).toHaveLength(
      denied.length === DECISION_IDS.length ? 0 : 1,
    );
    // Nothing is left reserved at either address.
    expect(
      await db
        .select({ id: caseLawCorpusUploadIntents.id })
        .from(caseLawCorpusUploadIntents),
    ).toEqual([]);
  },
);

test("a text that returns after its pack was refused is stored as objects", async () => {
  const firstText = [[FIRST_DECISION_ID, "První znění."]] as const;
  const first = await storeBatch({ texts: firstText });
  await denyMembers(FIRST_DECISION_ID, first.writtenFor(FIRST_DECISION_ID));

  const other = await storeBatch({
    texts: [[FIRST_DECISION_ID, "Druhé znění."]],
  });
  const again = await storeBatch({ texts: firstText });

  // Other words are other addresses, which nobody refuses.
  expect(other.objectsFor).toEqual([]);
  expect(again.objectsFor).toEqual([FIRST_DECISION_ID]);
  expect(
    await refusedAddresses([
      other.writtenFor(FIRST_DECISION_ID),
      again.writtenFor(FIRST_DECISION_ID),
    ]),
  ).toEqual([]);
});

test("a row still naming refused members is stored again, not kept as unchanged", async () => {
  const texts = [[FIRST_DECISION_ID, "Rozsudek."]] as const;
  const first = await storeBatch({ texts });
  const stored = first.writtenFor(FIRST_DECISION_ID);
  await denyMembers(FIRST_DECISION_ID, stored);
  await db
    .update(caseLawDecisions)
    .set({
      textS3Key: stored.textKey,
      normalizedS3Key: stored.sectionsKey,
      astS3Key: stored.astKey,
    })
    .where(eq(caseLawDecisions.id, FIRST_DECISION_ID));

  const second = await storeBatch({ texts, stored });

  expect(second.outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  expect(second.objectsFor).toEqual([FIRST_DECISION_ID]);
  expect(
    await refusedAddresses([second.writtenFor(FIRST_DECISION_ID)]),
  ).toEqual([]);
});

/** A settlement that points the decision's row at the stored copy. */
const repointRow =
  (
    decisionId: SafeId<"caseLawDecision">,
    settlements: string[] = [],
  ): CorpusPackBatchEntry["settle"] =>
  async ({ intentId, written }) => {
    const { type } = await settleReservedCaseLawCorpusUpload({
      apply: async ({ tx, written: applied }) => {
        await tx
          .update(caseLawDecisions)
          .set({
            textS3Key: applied?.textKey ?? null,
            normalizedS3Key: applied?.sectionsKey ?? null,
            astS3Key: applied?.astKey ?? null,
          })
          .where(eq(caseLawDecisions.id, decisionId));
        return { type: "applied" };
      },
      decisionId,
      intentId,
      preflight: async () => await Promise.resolve(true),
      scopedDb,
      written,
    });
    settlements.push(type);
    return type === "applied" ? { type: "settled" } : { type: "retry" };
  };

const textKeyOf = async (
  decisionId: SafeId<"caseLawDecision">,
): Promise<string | null> => {
  const [row] = await db
    .select({ textKey: caseLawDecisions.textS3Key })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId));
  return row === undefined ? expect.unreachable() : row.textKey;
};

const referencedBy = async (): Promise<
  ReadonlySet<SafeId<"caseLawDecision">>
> =>
  new Set(
    (
      await db
        .select({ decisionId: caseLawCorpusPackRefs.decisionId })
        .from(caseLawCorpusPackRefs)
    ).map(({ decisionId }) => decisionId),
  );

test("of two decisions with one text in one pack, refusing one's copy leaves the other's served", async () => {
  const settlements: string[] = [];
  const { transferred, objectsFor, transfer } = recordingBothLayouts();
  const reserved = new Map<SafeId<"caseLawDecision">, WriteCorpusResult>();
  const store = async (during: () => Promise<void>) => {
    const batch = openCorpusPackBatch({
      scopedDb,
      transfer: {
        ...transfer,
        putPacks: async (transferring) => {
          await during();
          return await transfer.putPacks(transferring);
        },
      },
    });
    for (const decisionId of [FIRST_DECISION_ID, SECOND_DECISION_ID]) {
      const settle = repointRow(decisionId, settlements);
      batch
        .enqueue(
          entryFor(decisionId, "Stejný text.", [], async (settling) => {
            if (settling.written !== null && !reserved.has(decisionId)) {
              reserved.set(decisionId, settling.written);
            }
            return await settle(settling);
          }),
        )
        .unwrap();
    }
    return unwrapOutcomes(await batch.flush());
  };

  // The reservation stays active: only the question under the row lock can
  // tell the settlement that readers refuse what it is about to record.
  const raced = await store(async () => {
    const [intent] = await db
      .select({
        textKey: caseLawCorpusUploadIntents.textS3Key,
        sectionsKey: caseLawCorpusUploadIntents.normalizedS3Key,
        astKey: caseLawCorpusUploadIntents.astS3Key,
      })
      .from(caseLawCorpusUploadIntents)
      .where(eq(caseLawCorpusUploadIntents.decisionId, FIRST_DECISION_ID));
    await denyMembers(FIRST_DECISION_ID, {
      ...(intent ?? expect.unreachable()),
      contentHash: "",
    });
  });

  expect(raced.get(FIRST_DECISION_ID)).toEqual({ type: "retry" });
  expect(raced.get(SECOND_DECISION_ID)).toEqual({ type: "settled" });
  expect(settlements.toSorted()).toEqual(["applied", "refused"]);

  // One pack holds both, and no address is shared: the pack's key and layout
  // cover whose member each one is, not only its bytes.
  const pack = transferred.at(0) ?? expect.unreachable();
  expect(transferred).toHaveLength(1);
  const first = memberAddresses(
    reserved.get(FIRST_DECISION_ID) ?? expect.unreachable(),
  );
  const second = memberAddresses(
    reserved.get(SECOND_DECISION_ID) ?? expect.unreachable(),
  );
  expect(
    [...first, ...second].map((address) => {
      const location = parseCorpusLocation(address);
      return location.type === "packed" ? location.packKey : null;
    }),
  ).toEqual([...first, ...second].map(() => pack.packKey));
  expect(first.filter((address) => second.includes(address))).toEqual([]);
  expect([...(await tombstonesFrom(db)(second))]).toEqual([]);

  expect(await textKeyOf(FIRST_DECISION_ID)).toBeNull();
  expect(await textKeyOf(SECOND_DECISION_ID)).toBe(second.at(0) ?? "");
  expect(await referencedBy()).toEqual(new Set([SECOND_DECISION_ID]));
  // The refused reservation is cleanup's, so nothing it stored is forgotten.
  expect(
    await db
      .select({
        decisionId: caseLawCorpusUploadIntents.decisionId,
        status: caseLawCorpusUploadIntents.status,
      })
      .from(caseLawCorpusUploadIntents),
  ).toEqual([
    {
      decisionId: FIRST_DECISION_ID,
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    },
  ]);

  const next = await store(async () => await Promise.resolve());
  expect(next.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  expect(objectsFor).toEqual([FIRST_DECISION_ID]);
  const textKey = await textKeyOf(FIRST_DECISION_ID);
  expect(parseCorpusLocation(textKey ?? expect.unreachable()).type).toBe(
    "object",
  );
});

test("giving up a withdrawn copy cancels the one being stored and refuses its members", async () => {
  const settlements: string[] = [];
  const { transfer } = recordingBothLayouts();
  const batch = openCorpusPackBatch({
    scopedDb,
    transfer: {
      ...transfer,
      putPacks: async (transferring) => {
        await scopedDb(async (tx) => {
          await giveUpWithdrawnCorpusCopyTx(tx, {
            decisionId: FIRST_DECISION_ID,
            addresses: [null, null, null],
          });
        });
        return await transfer.putPacks(transferring);
      },
    },
  });
  for (const decisionId of [FIRST_DECISION_ID, SECOND_DECISION_ID]) {
    batch
      .enqueue(
        entryFor(
          decisionId,
          "Rozsudek.",
          [],
          repointRow(decisionId, settlements),
        ),
      )
      .unwrap();
  }
  const outcomes = unwrapOutcomes(await batch.flush());

  expect(outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "retry" });
  expect(outcomes.get(SECOND_DECISION_ID)).toEqual({ type: "settled" });
  expect(settlements.toSorted()).toEqual(["applied", "intent-reclaimed"]);
  expect(await textKeyOf(FIRST_DECISION_ID)).toBeNull();
  const [cancelled, ...others] = await db
    .select({
      decisionId: caseLawCorpusUploadIntents.decisionId,
      status: caseLawCorpusUploadIntents.status,
      textKey: caseLawCorpusUploadIntents.textS3Key,
      sectionsKey: caseLawCorpusUploadIntents.normalizedS3Key,
      astKey: caseLawCorpusUploadIntents.astS3Key,
    })
    .from(caseLawCorpusUploadIntents);
  expect(others).toEqual([]);
  const { decisionId, status, ...members } = cancelled ?? expect.unreachable();
  expect({ decisionId, status }).toEqual({
    decisionId: FIRST_DECISION_ID,
    status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
  });
  const addresses = Object.values(members);
  expect(await tombstonesFrom(db)(addresses)).toEqual(new Set(addresses));
});

test("recording pack references names the refused members and keeps the rest", async () => {
  const stored = await storeBatch({ texts: PAGE });
  const refusedCopy = stored.writtenFor(FIRST_DECISION_ID);
  for (const decisionId of DECISION_IDS) {
    const { textKey, sectionsKey, astKey } = stored.writtenFor(decisionId);
    // db-await-in-loop: three fixture rows
    await db
      .update(caseLawDecisions)
      .set({
        textS3Key: textKey,
        normalizedS3Key: sectionsKey,
        astS3Key: astKey,
      })
      .where(eq(caseLawDecisions.id, decisionId));
  }
  await db
    .insert(caseLawCorpusTombstones)
    .values(
      tombstoneRows(FIRST_DECISION_ID, [
        refusedCopy.textKey,
        refusedCopy.astKey,
      ]),
    );

  const recorded = await scopedDb(
    async (tx) => await recordCorpusPackRefsTx(tx, DECISION_IDS),
  );

  expect(recorded).toEqual({
    type: "refused",
    refused: [
      { decisionId: FIRST_DECISION_ID, kind: "text" },
      { decisionId: FIRST_DECISION_ID, kind: "ast" },
    ],
  });
  const references = await db
    .select({ location: caseLawCorpusPackRefs.location })
    .from(caseLawCorpusPackRefs);
  expect(new Set(references.map(({ location }) => location))).toEqual(
    new Set([
      refusedCopy.sectionsKey,
      ...memberAddresses(stored.writtenFor(SECOND_DECISION_ID)),
      ...memberAddresses(stored.writtenFor(THIRD_DECISION_ID)),
    ]),
  );
  expect(
    await scopedDb(
      async (tx) => await recordCorpusPackRefsTx(tx, [SECOND_DECISION_ID]),
    ),
  ).toEqual({ type: "recorded" });
});

test("a copy refused while it is transferred never reaches its row, and the next write does", async () => {
  const settle = repointRow(FIRST_DECISION_ID);
  const { objectsFor, transfer } = recordingBothLayouts();
  const store = async (during: () => Promise<void>) => {
    const batch = openCorpusPackBatch({
      scopedDb,
      transfer: {
        ...transfer,
        putPacks: async (transferring) => {
          await during();
          return await transfer.putPacks(transferring);
        },
      },
    });
    batch
      .enqueue(entryFor(FIRST_DECISION_ID, "Rozsudek.", [], settle))
      .unwrap();
    const outcome = unwrapOutcomes(await batch.flush()).get(FIRST_DECISION_ID);
    return { outcome, textKey: await textKeyOf(FIRST_DECISION_ID) };
  };

  const raced = await store(async () => {
    // As a withdrawal does: the reservation goes, and what it names is
    // refused, in one transaction.
    await db.transaction(async (tx) => {
      const cancelled = await cancelCaseLawCorpusUploadIntents({
        decisionIds: [FIRST_DECISION_ID],
        tx: testTransaction(tx),
      });
      await writeCaseLawWithdrawalTombstonesTx(testTransaction(tx), {
        decisionId: FIRST_DECISION_ID,
        addresses: cancelled.flatMap(({ textKey, sectionsKey, astKey }) => [
          textKey,
          sectionsKey,
          astKey,
        ]),
      });
    });
  });
  expect(raced).toEqual({ outcome: { type: "retry" }, textKey: null });
  expect(objectsFor).toEqual([]);

  const next = await store(async () => await Promise.resolve());
  expect(next.outcome).toEqual({ type: "settled" });
  expect(objectsFor).toEqual([FIRST_DECISION_ID]);
  expect(parseCorpusLocation(next.textKey ?? expect.unreachable()).type).toBe(
    "object",
  );
});

test("a new decision is not staged at addresses readers refuse", async () => {
  const fresh = toSafeId<"caseLawDecision">(
    "0198e331-e578-7000-8000-0000000003c1",
  );
  const text = "Nový rozsudek.";
  const entries: CorpusPackStageEntry[] = [
    {
      decisionId: fresh,
      jurisdiction: "CZE",
      payload: {
        text,
        sections: [{ index: 0, type: "ruling", title: null, text }],
        ast: null,
      },
    },
  ];
  const { transferred, transfer } = recordingTransfer();
  const stage = async () =>
    await stageNewCorpusPayloads({
      scopedDb,
      putPacks: transfer.putPacks,
      entries,
    });
  const landed = (await stage()).get(fresh) ?? expect.unreachable();
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await denyMembers(fresh, landed.written);

  expect((await stage()).size).toBe(0);
  expect(transferred).toHaveLength(1);
});

test("a staged copy refused before its row is inserted is not claimed, its pack-mate is", async () => {
  const [refusedId, servedId] = [
    toSafeId<"caseLawDecision">("0198e331-e578-7000-8000-0000000003c2"),
    toSafeId<"caseLawDecision">("0198e331-e578-7000-8000-0000000003c3"),
  ];
  const text = "Nový rozsudek.";
  const staged = await stageNewCorpusPayloads({
    scopedDb,
    putPacks: recordingTransfer().transfer.putPacks,
    entries: [refusedId, servedId].map((decisionId) => ({
      decisionId,
      jurisdiction: "CZE",
      payload: {
        text,
        sections: [{ index: 0, type: "ruling", title: null, text }],
        ast: null,
      },
    })),
  });
  const refused = staged.get(refusedId) ?? expect.unreachable();
  const served = staged.get(servedId) ?? expect.unreachable();
  await denyMembers(refusedId, refused.written);

  const claimed = await scopedDb(
    async (tx) =>
      await claimStagedCaseLawCorpusUploadsTx(tx, [
        {
          decisionId: refusedId,
          intentId: refused.intentId,
          written: refused.written,
        },
        {
          decisionId: servedId,
          intentId: served.intentId,
          written: served.written,
        },
      ]),
  );

  expect(claimed).toEqual(new Set([served.intentId]));
});

test("in the object layout one failed write costs only its own decision", async () => {
  const settled: SettledWrite[] = [];
  const failure = new Error("AccessDenied");
  const wroteFor = new Set<string>();
  const objectBatch = () =>
    openCorpusPackBatch({
      scopedDb,
      transfer: {
        layout: "objects",
        writeObjects: async (input) => {
          if (input.documentId === THIRD_DECISION_ID) {
            // Deterministic: the same decision fails on every attempt, which
            // is what a poisoned payload looks like to the page that carries
            // it.
            throw failure;
          }
          const planned = planCorpusDocumentWrite(input);
          if (planned.type !== "put") {
            return Result.ok(planned);
          }
          wroteFor.add(input.documentId);
          return Result.ok({
            type: "written",
            written: planned.written,
          });
        },
      },
    });

  const batch = objectBatch();
  batch
    .enqueue({
      ...entryFor(FIRST_DECISION_ID, "Rozsudek 0.", settled),
      settle: recordingSettle(FIRST_DECISION_ID),
    })
    .unwrap();
  batch
    .enqueue({
      ...entryFor(SECOND_DECISION_ID, "Rozsudek 1.", settled),
      settle: recordingSettle(SECOND_DECISION_ID),
    })
    .unwrap();
  batch
    .enqueue({
      ...entryFor(THIRD_DECISION_ID, "Rozsudek 2.", settled),
      settle: recordingSettle(THIRD_DECISION_ID),
    })
    .unwrap();

  const outcomes = unwrapOutcomes(await batch.flush());

  // Standalone objects share nothing, so a write that fails is one
  // decision's failure. Failing its page-mates would reclaim objects that
  // already landed and leave a deterministic failure stalling the source.
  expect(outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  expect(outcomes.get(SECOND_DECISION_ID)).toEqual({ type: "settled" });
  expect(outcomes.get(THIRD_DECISION_ID)).toEqual({
    type: "failed",
    error: failure,
  });
  const settledRows = await db
    .select({
      id: caseLawDecisions.id,
      textS3Key: caseLawDecisions.textS3Key,
    })
    .from(caseLawDecisions)
    .where(
      inArray(caseLawDecisions.id, [FIRST_DECISION_ID, SECOND_DECISION_ID]),
    );
  expect(settledRows.map(({ textS3Key }) => textS3Key !== null)).toEqual([
    true,
    true,
  ]);
  // Only the failed decision keeps a reservation for cleanup to reclaim.
  expect(
    (
      await db
        .select({ decisionId: caseLawCorpusUploadIntents.decisionId })
        .from(caseLawCorpusUploadIntents)
    ).map(({ decisionId }) => decisionId),
  ).toEqual([THIRD_DECISION_ID]);

  // The page is retried: the two settled decisions have nothing left to
  // write, and the third still reports its failure rather than the page.
  const retried: SettledWrite[] = [];
  wroteFor.clear();
  const retry = objectBatch();
  const rows = await db
    .select({
      id: caseLawDecisions.id,
      textS3Key: caseLawDecisions.textS3Key,
      normalizedS3Key: caseLawDecisions.normalizedS3Key,
      astS3Key: caseLawDecisions.astS3Key,
      contentHash: caseLawDecisions.contentHash,
    })
    .from(caseLawDecisions);
  for (const [decisionId, text] of [
    [FIRST_DECISION_ID, "Rozsudek 0."],
    [SECOND_DECISION_ID, "Rozsudek 1."],
    [THIRD_DECISION_ID, "Rozsudek 2."],
  ] as const) {
    // What the pipeline hands a retry: the write the row records, which for
    // the two settled decisions is this exact payload.
    const row = rows.find(({ id }) => id === decisionId);
    retry
      .enqueue({
        ...entryFor(decisionId, text, retried),
        stored: row === undefined ? null : storedCorpusWrite(row),
        settle: recordingSettle(decisionId),
      })
      .unwrap();
  }

  const retryOutcomes = unwrapOutcomes(await retry.flush());

  expect([...wroteFor]).toEqual([]);
  expect(retryOutcomes.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  expect(retryOutcomes.get(THIRD_DECISION_ID)).toEqual({
    type: "failed",
    error: failure,
  });
});

test("pack enqueue retains text and repairs repeated anchors", async () => {
  const settled: SettledWrite[] = [];
  const { transferred, transfer } = recordingTransfer();
  const batch = openCorpusPackBatch({ scopedDb, transfer });
  const entry = entryFor(
    FIRST_DECISION_ID,
    "Synthetic retained decision.",
    settled,
  );
  entry.payload.ast = {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "synthetic",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      ecli: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      {
        id: "p1",
        anchorId: "p1",
        type: "paragraph",
        inlines: [{ type: "text", text: "Body." }],
        plainText: "Body.",
      },
      {
        id: "p2",
        anchorId: "p1",
        type: "paragraph",
        inlines: [{ type: "text", text: "Body." }],
        plainText: "Body.",
      },
    ],
  };
  expect(
    v.safeParse(persistedDocumentAstSchema, entry.payload.ast).success,
  ).toBe(true);
  batch.enqueue(entry).unwrap();
  const outcomes = unwrapOutcomes(await batch.flush());
  expect(outcomes.get(FIRST_DECISION_ID)).toEqual({ type: "settled" });
  const pack = transferred.at(0) ?? expect.unreachable();
  const footer = await decodePackFooter(pack.bytes);
  if (Result.isError(footer)) {
    throw footer.error;
  }
  const stored: Record<string, unknown> = {};
  for (const member of footer.value.members) {
    const decoded = zstdDecompressToString(
      pack.bytes.subarray(member.offset, member.offset + member.length),
    );
    stored[member.kind] =
      member.kind === "text" ? decoded : JSON.parse(decoded);
  }
  expect(stored).toEqual({
    text: "Synthetic retained decision.",
    sections: entry.payload.sections,
    ast: v.parse(persistedDocumentAstSchema, entry.payload.ast),
  });
  const ast = v.parse(persistedDocumentAstSchema, stored["ast"]);
  expect(new Set(ast.blocks.map(({ anchorId }) => anchorId)).size).toBe(2);
  expect(ast.blocks.map(({ plainText }) => plainText)).toEqual([
    "Body.",
    "Body.",
  ]);
  expect(settled).toHaveLength(1);
});

test("invalid structure without text is rejected before reservation or transfer", async () => {
  const settled: SettledWrite[] = [];
  const { transferred, transfer } = recordingTransfer();
  const batch = openCorpusPackBatch({ scopedDb, transfer });
  const entry = entryFor(FIRST_DECISION_ID, " \n", settled);
  entry.payload.ast = {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "synthetic",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      ecli: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      {
        id: "body",
        anchorId: "body",
        type: "paragraph",
        inlines: [{ type: "text", text: "Decision text." }],
        plainText: "Decision text.",
      },
      {
        id: "plain-http-image",
        anchorId: "plain-http-image",
        type: "image",
        src: "http://example.test/i.png",
        plainText: "",
      },
    ],
  };
  expect(
    v.safeParse(persistedDocumentAstSchema, entry.payload.ast).success,
  ).toBe(false);
  const queued = batch.enqueue(entry);
  expect(queued.isErr()).toBe(true);
  if (queued.isOk()) {
    expect.unreachable("Unreadable structure without text cannot be queued");
  }
  expect(queued.error.code).toBe("stored_corpus_invalid");
  expect(unwrapOutcomes(await batch.flush()).size).toBe(0);
  expect(transferred).toHaveLength(0);
  expect(settled).toHaveLength(0);
  expect(await db.select().from(caseLawCorpusUploadIntents)).toHaveLength(0);
});

const FRAMED_KINDS = ["text", "sections", "ast"] as const;

/** Decisions nothing stores yet, framed as a bulk transform frames them. */
const framedEntries = async (
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<FramedCorpusStageEntry[]> =>
  await Promise.all(
    decisionIds.map(async (decisionId, index) => {
      const text = `Rozsudek ${index} ve věci 6 Ads ${index}/2019.`;
      const payload: CorpusPayload = {
        text,
        sections: [{ index: 0, type: "ruling", title: null, text }],
        ast: null,
      };
      const frames = await corpusPayloadFrames(payload);
      const contentHash = corpusContentHash(payload);
      return {
        decisionId,
        jurisdiction: "CZE",
        contentHash,
        fulltextBytes: new TextEncoder().encode(text).byteLength,
        members: FRAMED_KINDS.map((kind) => ({
          kind,
          contentHash,
          bytes: frames[kind],
          sha256: sha256Hex(frames[kind]),
        })),
      };
    }),
  );

const FRAMED_DECISION_IDS = [
  toSafeId<"caseLawDecision">("0198e331-e578-7000-8000-0000000003c1"),
  toSafeId<"caseLawDecision">("0198e331-e578-7000-8000-0000000003c2"),
];

test("framed members land in one pack byte for byte, reserved before the transfer", async () => {
  const entries = await framedEntries(FRAMED_DECISION_IDS);
  const { transferred, reservedAtTransfer, transfer } = recordingTransfer();

  const { staged, packFailures } = await stageFramedCorpusPayloads({
    scopedDb,
    putPacks: transfer.putPacks,
    rows: { type: "new" },
    entries,
  });

  expect(packFailures).toEqual([]);
  expect(transferred).toHaveLength(1);
  const pack = transferred.at(0) ?? expect.unreachable();
  expect(reservedAtTransfer).toEqual([pack.packKey, pack.packKey]);
  for (const entry of entries) {
    const landed = staged.get(entry.decisionId) ?? expect.unreachable();
    expect(landed.write.written.contentHash).toBe(entry.contentHash);
    expect(landed.write.fulltextBytes).toBe(entry.fulltextBytes);
    for (const member of entry.members) {
      const location = landed.locations[member.kind] ?? expect.unreachable();
      expect(location.packKey).toBe(pack.packKey);
      // Kept as the transform framed it: same digest, same bytes.
      expect(location.sha256).toBe(member.sha256);
      expect(
        pack.bytes.subarray(location.offset, location.offset + location.length),
      ).toEqual(member.bytes);
    }
  }
});

test("a framed reservation failure keeps its cause for bulk-load recovery", async () => {
  const entries = await framedEntries(FRAMED_DECISION_IDS);
  const failure = Object.assign(new TypeError("statement timeout"), {
    code: "57014",
  });
  const unavailable: ScopedDb = async () => {
    throw failure;
  };
  const { transferred, transfer } = recordingTransfer();
  const outcome = await stageFramedCorpusPayloads({
    scopedDb: unavailable,
    putPacks: transfer.putPacks,
    rows: { type: "new" },
    entries,
  });
  expect(outcome.staged.size).toBe(0);
  expect(outcome.packFailures.at(0)).toBe(failure);
  expect(transferred).toHaveLength(0);
});

test("a framed member that differs from its digest, or a missing frame, stops the stage before any reservation", async () => {
  const [first, second] = await framedEntries(FRAMED_DECISION_IDS);
  const entry = first ?? expect.unreachable();
  const tampered = {
    ...entry,
    members: entry.members.map((member) =>
      member.kind === "sections"
        ? { ...member, bytes: member.bytes.toReversed() }
        : member,
    ),
  };
  const withoutAst = {
    ...entry,
    members: entry.members.filter(({ kind }) => kind !== "ast"),
  };
  const { transferred, transfer } = recordingTransfer();
  for (const bad of [tampered, withoutAst]) {
    // db-await-in-loop: two refused stages, each checked on its own.
    expect(
      String(
        await rejectionOf(
          stageFramedCorpusPayloads({
            scopedDb,
            putPacks: transfer.putPacks,
            rows: { type: "new" },
            entries: [bad, second ?? expect.unreachable()],
          }),
        ),
      ),
    ).toMatch(/does not match its digest|not one text, sections and ast/u);
  }
  expect(transferred).toHaveLength(0);
  expect(await db.select().from(caseLawCorpusUploadIntents)).toHaveLength(0);
});
