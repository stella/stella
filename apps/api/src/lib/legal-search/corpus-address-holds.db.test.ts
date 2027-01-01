import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { eq, getColumnTable, getTableName, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSources,
  corpusAddressHoldReports,
  corpusAddressHolds,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { eraseCorpusObjects } from "@/api/handlers/case-law/erasure";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import * as ingestionDatabase from "@/api/lib/case-law-ingestion-db";
import { lockCaseLawSourceRows } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { fenceTransactions } from "@/api/lib/db/fenced-transaction";
import {
  CORPUS_OBJECT_USE_COLUMNS,
  enqueueStoredCaseLawCorpusKeyCleanupsTx,
  isCorpusObjectInUseTx,
  reconcileCaseLawCorpusUploadIntents,
  reserveNewCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  areStillUnheldTx,
  askForUnheldCorpusAddresses,
  CORPUS_ADDRESS_HOLD_OVERDUE_MS,
  CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS,
  CORPUS_ADDRESS_HOLD_SETTLE_MS,
  CorpusObjectNotDeletedError,
  deleteHeldCorpusObject,
  holdCorpusAddressTx,
  isHoldableCorpusAddress,
  lockCorpusAddressesTx,
  releaseCorpusAddressHold,
  reportCorpusAddressHoldAges,
  sendHeldCorpusDelete,
  settleCorpusAddressHolds,
} from "@/api/lib/legal-search/corpus-address-holds";
import type { UnheldCorpusAddresses } from "@/api/lib/legal-search/corpus-address-holds";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import { encodePack } from "@/api/lib/legal-search/corpus-pack";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type { CorpusPackBatchEntry } from "@/api/lib/legal-search/corpus-pack-batch";
import { packKeyOfPointerSql } from "@/api/lib/legal-search/corpus-pack-pointer-sql";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { reconcileCaseLawCorpusUploadIntentsTask } from "@/api/lib/scheduler/tasks/case-law-corpus-upload-cleanup";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-0000000004a0",
);
const DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000004a1",
);
const PREFIX = "legal-corpus/packs/jurisdiction=CZE/";
const ADDRESS = `${PREFIX}${"a".repeat(64)}.stlpack`;
const STANDALONE = {
  ...corpusKeys({
    documentId: DECISION_ID,
    jurisdiction: "CZE",
    contentHash: "c".repeat(64),
  }),
  contentHash: "c".repeat(64),
};
const corpusBucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fake: ReturnType<typeof startFakeS3>;

beforeAll(async () => {
  fake = startFakeS3();
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);
});

afterAll(async () => {
  fake.stop();
  await client.close();
});

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  fake.objects.clear();
  fake.requests.length = 0;
  await db.delete(corpusAddressHolds).where(sql`true`);
  await db.delete(corpusAddressHoldReports).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.delete(legislationDocuments).where(sql`true`);
  await db.delete(legislationSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "address-holds",
    name: "Address holds",
  });
  await db.insert(caseLawDecisions).values({
    id: DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "4 As 1/2008",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
  });
});

const nobody = async (): Promise<null> => await Promise.resolve(null);
const { signal } = new AbortController();

const hold = async (address: string) =>
  await scopedDb(
    async (tx) => await holdCorpusAddressTx(tx, { address, findUser: nobody }),
  );

const heldAddresses = async (): Promise<string[]> =>
  (
    await db
      .select({ address: corpusAddressHolds.address })
      .from(corpusAddressHolds)
  ).map(({ address }) => address);

const send = async (address: string, by: AbortSignal = signal) =>
  await sendHeldCorpusDelete({ address, scopedDb, signal: by });

const MINUTE_MS = 60 * 1000;

/** As if the last attempt had been recorded this much earlier. */
const age = async (address: string, ms: number): Promise<void> => {
  await db
    .update(corpusAddressHolds)
    .set({
      attemptedAt: sql`${corpusAddressHolds.attemptedAt} - make_interval(secs => ${ms / 1000})`,
    })
    .where(eq(corpusAddressHolds.address, address));
};

const endSettleTime = async (address: string): Promise<void> => {
  await age(address, CORPUS_ADDRESS_HOLD_SETTLE_MS);
};

const deleteRequests = () =>
  fake.requests.filter(({ method }) => method === "DELETE");

const storedKeys = (): string[] =>
  [...fake.objects.keys()].map((id) => id.slice(id.indexOf("/") + 1));

const putRequests = () =>
  fake.requests.filter(({ method }) => method === "PUT");

/** One page with one decision, written through the real pack writer. */
const writePage = async ({
  stored = null,
}: { stored?: WriteCorpusResult | null } = {}) => {
  const settled: (WriteCorpusResult | null)[] = [];
  const settle: CorpusPackBatchEntry["settle"] = async ({
    intentId,
    written,
  }) => {
    settled.push(written);
    await db
      .delete(caseLawCorpusUploadIntents)
      .where(eq(caseLawCorpusUploadIntents.id, intentId));
    return { type: "settled" };
  };
  const batch = openCorpusPackBatch({
    scopedDb,
    transfer: {
      layout: "packs",
      putPacks: putCorpusPacks,
      writeObjects: refuseObjectWrites,
    },
  });
  batch
    .enqueue({
      decisionId: DECISION_ID,
      jurisdiction: "CZE",
      payload: {
        text: "Rozsudek jménem republiky.",
        sections: null,
        ast: null,
      },
      stored,
      settle,
    })
    .unwrap();
  const flushed = await batch.flush();
  if (Result.isError(flushed)) {
    throw flushed.error;
  }
  return { outcome: flushed.value.get(DECISION_ID), written: settled.at(0) };
};

const packOf = (written: WriteCorpusResult | null | undefined): string => {
  const location = parseCorpusLocation(
    written?.textKey ?? panic("The page settled no address"),
  );
  return location.type === "packed"
    ? location.packKey
    : panic("The page settled a standalone address");
};

test("an address somebody uses is not held", async () => {
  const outcome = await scopedDb(
    async (tx) =>
      await holdCorpusAddressTx(tx, {
        address: ADDRESS,
        findUser: async () => await Promise.resolve("a reservation"),
      }),
  );

  expect(outcome).toEqual({ type: "in-use", user: "a reservation" });
  expect(await heldAddresses()).toEqual([]);
});

test("only a whole object key is held", async () => {
  const { textKey } = STANDALONE;
  for (const address of [
    "legal-corpus/text/standalone.txt",
    PREFIX,
    `${PREFIX}${"a".repeat(63)}.stlpack`,
    `${ADDRESS}@8+8`,
    `x/${ADDRESS}`,
    textKey.slice(0, textKey.lastIndexOf("/") + 1),
    textKey.replace(DECISION_ID, "a-document"),
    textKey.replace("text.zst", "raw.zst"),
    `${textKey}/text.zst`,
    `x/${textKey}`,
  ]) {
    // db-await-in-loop: one refused insert per malformed key
    expect(await rejectionOf(hold(address))).toMatchObject({
      cause: { constraint: "corpus_address_holds_address_is_object" },
    });
    expect(isHoldableCorpusAddress(address)).toBe(false);
  }
  expect(await heldAddresses()).toEqual([]);

  const keys = [
    STANDALONE.textKey,
    STANDALONE.sectionsKey,
    STANDALONE.astKey,
    ADDRESS,
  ];
  for (const address of keys) {
    // db-await-in-loop: one address lock per transaction
    expect(await hold(address)).toEqual({ type: "held" });
    expect(isHoldableCorpusAddress(address)).toBe(true);
  }
  expect((await heldAddresses()).toSorted()).toEqual(keys.toSorted());
});

/** A stored pack of one decision, with the publisher's original or without. */
const storePack = async (
  kind: "text" | "raw",
  member = "a member",
): Promise<string> => {
  const { packKey, bytes } = await encodePack({
    jurisdiction: "CZE",
    members: [
      {
        kind,
        documentId: DECISION_ID,
        contentHash: "c".repeat(64),
        bytes: new TextEncoder().encode(member),
      },
    ],
  });
  fake.put(corpusBucket, packKey, bytes);
  return packKey;
};

test("the database closes the send window, and nothing is sent after it", async () => {
  const packKey = await storePack("text");
  expect(await send(packKey)).toBe("refused");

  await hold(packKey);
  await age(packKey, 10 * MINUTE_MS);
  expect(await send(packKey)).toBe("refused");
  expect(deleteRequests()).toEqual([]);

  // Another attempt opens it again.
  await hold(packKey);
  await age(packKey, 9 * MINUTE_MS);
  expect(await send(packKey)).toBe("sent");
  expect(deleteRequests()).toHaveLength(1);
});

/** Send as a process whose clock is off by `ms`; the database's is not. */
const sendWithClockOffBy = async (address: string, ms: number) => {
  const { rows } = await db.execute<{ now: string }>(
    sql`select extract(epoch from clock_timestamp()) * 1000 as now`,
  );
  const databaseNow = Number(rows.at(0)?.now);
  const skew = () => {
    setSystemTime(new Date(databaseNow + ms));
  };
  // The test database runs in this process and reads its clock.
  const onTime: ScopedDb = async (run) => {
    setSystemTime();
    const answer = await scopedDb(run);
    skew();
    return answer;
  };
  skew();
  try {
    return await sendHeldCorpusDelete({
      address,
      scopedDb: onTime,
      signal,
    });
  } finally {
    setSystemTime();
  }
};

test("a delete signed by a clock that is off is not sent, and its hold stays", async () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  const { textKey } = STANDALONE;
  await hold(textKey);

  for (const skewMs of [
    -20 * MINUTE_MS,
    -2 * MINUTE_MS,
    2 * MINUTE_MS,
    20 * MINUTE_MS,
  ]) {
    warn.mockClear();
    expect(await sendWithClockOffBy(textKey, skewMs)).toBe("clock_skew");
    expect(warn.mock.calls.map(([event]) => event)).toEqual([
      "corpus_address_holds.clock_skew",
    ]);
  }
  expect(deleteRequests()).toEqual([]);
  expect(await heldAddresses()).toEqual([textKey]);

  for (const skewMs of [-MINUTE_MS / 2, MINUTE_MS / 2]) {
    warn.mockClear();
    expect(await sendWithClockOffBy(textKey, skewMs)).toBe("sent");
    expect(warn).not.toHaveBeenCalled();
  }
  expect(deleteRequests()).toHaveLength(2);
});

test("a hold outlives the latest request S3 could still take for it", async () => {
  const SEND_WINDOW_MS = 10 * MINUTE_MS;
  // Dated 15 minutes ahead by its sender's clock, and good for 15 after that.
  const SIGNATURE_MS = 2 * 15 * MINUTE_MS;

  await hold(ADDRESS);
  await age(ADDRESS, SEND_WINDOW_MS + SIGNATURE_MS);

  expect(
    await releaseCorpusAddressHold({ address: ADDRESS, scopedDb, signal }),
  ).toEqual({ type: "unsettled" });
});

test("a delete the store refuses for now is not sent again", async () => {
  // A key of its own: the refusals nobody asks for must not meet another test.
  const refused = await storePack("text", "a member nobody else stores");
  await hold(refused);
  fake.failNext({
    method: "DELETE",
    key: refused,
    code: "SlowDown",
    status: 503,
    times: 5,
  });

  expect(await rejectionOf(send(refused))).toMatchObject({
    name: "SlowDown",
    $metadata: { httpStatusCode: 503 },
  });
  expect(deleteRequests()).toHaveLength(1);
  expect(await heldAddresses()).toEqual([refused]);
});

test("a decision without a row is not reserved into a held pack", async () => {
  const { written } = await writePage();
  const stored = written ?? panic("The page settled no address");
  const packKey = packOf(written);
  const decisionId = createSafeId<"caseLawDecision">();
  const reserve = async () =>
    await reserveNewCaseLawCorpusUploadIntents({
      scopedDb,
      reservations: [
        {
          decisionId,
          contentHash: stored.contentHash,
          written: stored,
          packKey,
          origin: "transfer",
        },
      ],
    });

  await hold(packKey);
  expect(await reserve()).toEqual({ type: "none" });
  expect(await db.select().from(caseLawCorpusUploadIntents)).toEqual([]);

  await db.delete(corpusAddressHolds).where(sql`true`);
  expect(await reserve()).toMatchObject({ type: "reserved" });
});

test("a writer meeting an open delete uploads nothing and keeps nothing until it settles", async () => {
  const first = await writePage();
  const packKey = packOf(first.written);
  expect(storedKeys()).toEqual([packKey]);

  // The sender gives up while the store still has the request.
  expect(await hold(packKey)).toEqual({ type: "held" });
  const inFlight = fake.holdNext({ method: "DELETE", keyIncludes: packKey });
  const sender = new AbortController();
  const abandoned = rejectionOf(send(packKey, sender.signal));
  await inFlight.reached;
  sender.abort(new Error("delete timed out"));
  await abandoned;

  // The object is still there, so without the hold this write would point its
  // row at it.
  const during = await writePage();
  expect(during).toEqual({ outcome: { type: "busy" }, written: undefined });
  expect(putRequests()).toHaveLength(1);
  expect(await db.select().from(caseLawCorpusUploadIntents)).toEqual([]);
  expect(
    await releaseCorpusAddressHold({ address: packKey, scopedDb, signal }),
  ).toEqual({ type: "unsettled" });

  inFlight.release();
  await inFlight.completed;
  // The fake drops a request whose sender left; a store may still apply it.
  fake.objects.clear();
  expect(await writePage()).toMatchObject({ outcome: { type: "busy" } });

  await endSettleTime(packKey);
  expect(
    await releaseCorpusAddressHold({ address: packKey, scopedDb, signal }),
  ).toEqual({ type: "released" });

  const after = await writePage();
  expect(after).toEqual({
    outcome: { type: "settled" },
    written: first.written,
  });
  expect(storedKeys()).toEqual([packKey]);
  expect(putRequests()).toHaveLength(2);
});

test("a delete that never landed keeps its hold until it is sent again", async () => {
  const packKey = packOf((await writePage()).written);
  await hold(packKey);
  await endSettleTime(packKey);

  expect(
    await releaseCorpusAddressHold({ address: packKey, scopedDb, signal }),
  ).toEqual({ type: "stored" });
  expect(await heldAddresses()).toEqual([packKey]);

  await hold(packKey);
  expect(await send(packKey)).toBe("sent");
  // The new attempt has a settle time of its own.
  expect(
    await releaseCorpusAddressHold({ address: packKey, scopedDb, signal }),
  ).toEqual({ type: "unsettled" });
  await endSettleTime(packKey);
  expect(
    await releaseCorpusAddressHold({ address: packKey, scopedDb, signal }),
  ).toEqual({ type: "released" });
  expect(
    await releaseCorpusAddressHold({ address: packKey, scopedDb, signal }),
  ).toEqual({ type: "not-held" });
});

test("an attempt recorded while the store is asked keeps the hold", async () => {
  await hold(ADDRESS);
  await endSettleTime(ADDRESS);

  expect(
    await releaseCorpusAddressHold({
      address: ADDRESS,
      scopedDb,
      signal,
      exists: async () => {
        await hold(ADDRESS);
        return false;
      },
    }),
  ).toEqual({ type: "unsettled" });
  expect(await heldAddresses()).toEqual([ADDRESS]);
});

test("a hold another release ended while the store was asked is not held", async () => {
  await hold(ADDRESS);
  await endSettleTime(ADDRESS);
  const release = async (exists?: () => Promise<boolean>) =>
    await releaseCorpusAddressHold({
      address: ADDRESS,
      scopedDb,
      signal,
      ...(exists === undefined ? {} : { exists }),
    });

  expect(
    await release(async () => {
      expect(await release()).toEqual({ type: "released" });
      return false;
    }),
  ).toEqual({ type: "not-held" });
});

test("a settled hold that took the place of the one asked about is asked about itself", async () => {
  await hold(ADDRESS);
  // The attempt timestamp identifies the hold. Keep the two settled
  // attempts distinct even when the database clock has not advanced.
  await age(ADDRESS, CORPUS_ADDRESS_HOLD_SETTLE_MS + MINUTE_MS);
  const answers: boolean[] = [];
  let stored = false;
  const exists = async () => {
    const answer = stored;
    answers.push(answer);
    if (answers.length === 1) {
      // The hold ends, the pack is written again, and its next removal has
      // had its whole settle time without deleting it.
      await db.delete(corpusAddressHolds).where(sql`true`);
      stored = true;
      await hold(ADDRESS);
      await endSettleTime(ADDRESS);
    }
    return answer;
  };

  expect(
    await releaseCorpusAddressHold({
      address: ADDRESS,
      scopedDb,
      signal,
      exists,
    }),
  ).toEqual({ type: "stored" });
  expect(answers).toEqual([false, true]);
  expect(await heldAddresses()).toEqual([ADDRESS]);
});

test("a writer without a reservation relies on an upload only while no removal can have taken it", async () => {
  const other = `${PREFIX}${"b".repeat(64)}.stlpack`;
  const stillUnheld = async (asked: UnheldCorpusAddresses) =>
    await scopedDb(async (tx) => {
      await lockCorpusAddressesTx(tx, asked.addresses);
      return await areStillUnheldTx(tx, asked);
    });
  const asked =
    (await askForUnheldCorpusAddresses(scopedDb, [ADDRESS, other])) ??
    panic("Nobody holds these addresses");
  expect(await stillUnheld(asked)).toBe(true);
  // A removal that began after the question may be over by now.
  expect(
    await stillUnheld({
      addresses: asked.addresses,
      askedAtMs: asked.askedAtMs - CORPUS_ADDRESS_HOLD_SETTLE_MS,
    }),
  ).toBe(false);

  await hold(other);
  expect(await stillUnheld(asked)).toBe(false);
  expect(
    await askForUnheldCorpusAddresses(scopedDb, [ADDRESS, other]),
  ).toBeNull();
});

test("a store that does not answer keeps the hold", async () => {
  await hold(ADDRESS);
  await endSettleTime(ADDRESS);
  fake.failNext({ method: "HEAD", code: "AccessDenied", status: 403 });

  expect(
    await rejectionOf(
      releaseCorpusAddressHold({ address: ADDRESS, scopedDb, signal }),
    ),
  ).toMatchObject({ $metadata: { httpStatusCode: 403 } });
  expect(await heldAddresses()).toEqual([ADDRESS]);
});

const deleteHeld = async (address: string, by: ScopedDb = scopedDb) => {
  await deleteHeldCorpusObject({
    isInUse: isCorpusObjectInUseTx,
    scopedDb: by,
  })(address, signal);
};

const settle = async (limit = 10) =>
  await settleCorpusAddressHolds({
    isInUse: isCorpusObjectInUseTx,
    limit,
    scopedDb,
    signal,
  });

/** Reserve the standalone objects for a decision that has no row yet. */
const reserveStandalone = async () =>
  await reserveNewCaseLawCorpusUploadIntents({
    scopedDb,
    reservations: [
      {
        decisionId: createSafeId<"caseLawDecision">(),
        contentHash: STANDALONE.contentHash,
        written: STANDALONE,
        packKey: null,
        origin: "transfer",
      },
    ],
  });

/** Make every reservation due for the cleanup now. */
const endReservations = async (): Promise<void> => {
  const past = new Date("2020-01-01T00:00:00.000Z");
  await db
    .update(caseLawCorpusUploadIntents)
    .set({ leaseExpiresAt: past })
    .where(sql`true`);
};

const cleanUp = async () =>
  await reconcileCaseLawCorpusUploadIntents({ limit: 10, scopedDb, signal });

const NOTHING_SETTLED = {
  released: 0,
  "sent-again": 0,
  kept: 0,
  "in-use": 0,
  unsent: 0,
  left: 0,
  failed: 0,
};

test("a pack with a raw member is never deleted, and its hold ends", async () => {
  const packKey = await storePack("raw");
  await hold(packKey);

  expect(await send(packKey)).toBe("raw-members");
  expect(await settle()).toEqual(NOTHING_SETTLED);
  expect(await heldAddresses()).toEqual([packKey]);

  await endSettleTime(packKey);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, kept: 1 });
  expect(await heldAddresses()).toEqual([]);
  expect(storedKeys()).toEqual([packKey]);
  expect(deleteRequests()).toEqual([]);
});

test("a pack's members are read from its end, never the whole object", async () => {
  const packKey = await storePack("text");
  await hold(packKey);

  expect(await send(packKey)).toBe("sent");
  const reads = fake.requests.filter(({ method }) => method === "GET");
  expect(reads).toHaveLength(2);
  expect(reads.map(({ range }) => range)).not.toContain(null);
});

test("a pack that arrives after its removal began is read before anything is deleted", async () => {
  const packKey = await storePack("raw");
  const late = fake.objects.get(`${corpusBucket}/${packKey}`);
  fake.objects.clear();
  await hold(packKey);

  expect(await send(packKey)).toBe("absent");
  expect(await heldAddresses()).toEqual([packKey]);

  fake.put(
    corpusBucket,
    packKey,
    late?.bytes ?? panic("The fixture pack is missing"),
  );
  await endSettleTime(packKey);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, kept: 1 });
  expect(storedKeys()).toEqual([packKey]);
  expect(deleteRequests()).toEqual([]);
});

test("an object a row names again is not deleted from its hold", async () => {
  const { sectionsKey } = STANDALONE;
  const setRow = async (values: {
    normalizedS3Key?: string;
    redactedAt?: Date;
  }) => {
    await db
      .update(caseLawDecisions)
      .set(values)
      .where(eq(caseLawDecisions.id, DECISION_ID));
  };
  fake.put(corpusBucket, sectionsKey, "payload");
  await setRow({ normalizedS3Key: sectionsKey });
  await hold(sectionsKey);
  await endSettleTime(sectionsKey);

  expect(await settle()).toEqual({ ...NOTHING_SETTLED, "in-use": 1 });
  expect(await heldAddresses()).toEqual([]);
  expect(storedKeys()).toEqual([sectionsKey]);
  expect(deleteRequests()).toEqual([]);

  // A redacted row keeps its pointers only to say what is left to delete.
  await setRow({ redactedAt: new Date("2026-01-01T00:00:00.000Z") });
  await hold(sectionsKey);
  await endSettleTime(sectionsKey);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, "sent-again": 1 });
  expect(storedKeys()).toEqual([]);
});

test.each([
  { kind: "text", pointTo: (member: string) => ({ textS3Key: member }) },
  {
    kind: "sections",
    pointTo: (member: string) => ({ normalizedS3Key: member }),
  },
  { kind: "ast", pointTo: (member: string) => ({ astS3Key: member }) },
])(
  "a pack a statute's $kind is stored in is not deleted from its hold",
  async ({ pointTo }) => {
    const packKey = await storePack("text");
    const member = formatCorpusLocation({
      type: "packed",
      packKey,
      offset: 0,
      length: 1,
      sha256: "d".repeat(64),
    });
    const sourceId = toSafeId<"legislationSource">(
      "0198e331-e578-7000-8000-0000000004b0",
    );
    await db.insert(legislationSources).values({
      id: sourceId,
      adapterKey: "address-holds",
      name: "Address holds",
    });
    await db.insert(legislationDocuments).values({
      sourceId,
      eli: "eli/cze/sb/2020/1",
      title: "Zákon 1",
      country: "CZE",
      language: "cs",
      ...pointTo(member),
    });
    await hold(packKey);
    await endSettleTime(packKey);

    expect(await settle()).toEqual({ ...NOTHING_SETTLED, "in-use": 1 });
    expect(storedKeys()).toEqual([packKey]);
    expect(deleteRequests()).toEqual([]);

    // The statute moves on, and nothing else names the pack.
    await db.delete(legislationDocuments).where(sql`true`);
    await hold(packKey);
    await endSettleTime(packKey);
    expect(await settle()).toEqual({ ...NOTHING_SETTLED, "sent-again": 1 });
    expect(storedKeys()).toEqual([]);
  },
);

test("the pack a pointer names is read in SQL as it is in code, through an index", async () => {
  const pointers = [
    formatCorpusLocation({
      type: "packed",
      packKey: ADDRESS,
      offset: 12,
      length: 345,
      sha256: "d".repeat(64),
    }),
    STANDALONE.textKey,
    ADDRESS,
  ];
  for (const pointer of pointers) {
    const location = parseCorpusLocation(pointer);
    // db-await-in-loop: three literals
    const [row] = executedRows(
      await db.execute(
        sql`SELECT ${packKeyOfPointerSql(sql`${pointer}::text`)} AS pack_key`,
      ),
    );
    expect(row).toEqual({
      pack_key: location.type === "packed" ? location.packKey : null,
    });
  }

  const columns = Object.entries({
    legislation_documents_text_pack_idx: legislationDocuments.textS3Key,
    legislation_documents_normalized_pack_idx:
      legislationDocuments.normalizedS3Key,
    legislation_documents_ast_pack_idx: legislationDocuments.astS3Key,
  });
  for (const [index, column] of columns) {
    // db-await-in-loop: three columns
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return executedRows(
        await tx.execute(
          sql`EXPLAIN SELECT id FROM ${legislationDocuments} WHERE ${inArray(packKeyOfPointerSql(column), [ADDRESS])}`,
        ),
      );
    });
    expect(JSON.stringify(plan)).toContain(index);
  }
});

/**
 * Columns that can hold an object's address and keep no document object in
 * use, each with the reason. A publisher original is never deleted through a
 * hold: a pack that holds one is kept, and no other original can be held.
 */
const NOT_IN_USE_BY: Readonly<Record<string, readonly string[]>> = {
  "publisher originals": [
    "case_law_decision_source_identities.source_raw_s3_key",
    "case_law_decision_supplements.source_raw_s3_key",
    "case_law_decisions.parsed_source_raw_s3_key",
    "case_law_decisions.source_raw_s3_key",
    "case_law_held_decision_attachments.document_body_s3_key",
    "case_law_held_decision_attachments.source_raw_s3_key",
    "case_law_isir_attachment_raw.raw_key",
    "case_law_isir_attachment_raw_scans.after_key",
    "case_law_replay_batches.source_raw_s3_key",
    "case_law_replay_blocked.source_raw_s3_key",
    "legislation_documents.source_raw_s3_key",
  ],
  "an address that is refused, removed, or named by the pack key beside it": [
    "case_law_corpus_pack_refs.location",
    "case_law_corpus_tombstones.location",
    "case_law_corpus_tombstones.pack_key",
    "corpus_address_holds.address",
  ],
  // An erasure removes what it names, so it must not keep that alive. Its
  // record goes only once its own removal is done, whoever deleted the object
  // first, so a delete from here loses no removal still owed.
  "a former copy no row names any more": ["case_law_dropped_copies.address"],
  // Holds are placed on documents and packs only; an erasure rewrites a save.
  "a load's save of former rows, neither a document nor a pack": [
    "case_law_saved_states.save_key",
  ],
  "a picture, outside the corpus's keys": ["case_law_judges.portrait_s3_key"],
  "no address: an identifier, a name or a text": [
    "case_law_browse_facet_counts.value",
    "case_law_calendar_counts.court",
    "case_law_calendar_deltas.court",
    "case_law_calendar_projections.court",
    "case_law_citations.citation_text",
    "case_law_court_weights.court_pattern",
    "case_law_decision_reviews.reviewed_court",
    "case_law_decision_supplements.court",
    "case_law_decisions.court",
    "case_law_decisions.language_group_key",
    "case_law_isir_attachment_raw.source_document_id",
    "case_law_judges.court",
    "case_law_judges.portrait_attribution",
    "case_law_polarity_rules.pattern",
    "case_law_population_counts.value",
    "case_law_population_deltas.value",
    "case_law_population_projections.court",
    "case_law_research_columns.question",
    "case_law_statute_citation_counts.work_eli",
    "case_law_statute_citation_memberships.work_eli",
    "legislation_amendment_snapshots.target_eli",
    "legislation_amendments.amending_eli",
    "legislation_amendments.publisher_id",
    "legislation_amendments.target_eli",
    "legislation_correction_places.eli",
    "legislation_corrigenda.eli",
    "legislation_documents.eli",
    "legislation_matter_links.statute_id",
    "legislation_work_changes.eli",
    "legislation_work_identifiers.eli",
    "legislation_work_identifiers.identifier",
    "legislation_work_names.cited_key",
    "legislation_work_names.match_key",
  ],
};

/** The columns the question about this address compares, in what it sends. */
const columnsAskedAbout = async (address: string): Promise<string[]> => {
  const statements: string[] = [];
  const logged = transactionScopedDb(
    drizzle({
      client,
      logger: {
        logQuery: (statement) => {
          statements.push(statement);
        },
      },
    }),
  );
  expect(
    await logged(async (tx) => await isCorpusObjectInUseTx(tx, address)),
  ).toBe(false);
  const compared = statements.flatMap((statement) =>
    statement
      .split(/\bunion all\b/iu)
      .flatMap((leg) => leg.split(/\bwhere\b/iu).slice(1)),
  );
  return [
    ...new Set(
      compared.flatMap((filter) =>
        [...filter.matchAll(/"[a-z_0-9]+"\."[a-z_0-9]+"/gu)].map(([name]) =>
          name.replaceAll('"', ""),
        ),
      ),
    ),
  ];
};

test("every column that can name a corpus object is asked before a delete, or has a reason not to be", async () => {
  // Object keys are varchar(512) in these tables; a column of another type
  // counts when its name says it holds one.
  const rows = executedRows(
    await db.execute(sql`
      SELECT c.table_name || '.' || c.column_name AS name
        FROM information_schema.columns AS c
        JOIN information_schema.tables AS t
          USING (table_schema, table_name)
       WHERE c.table_schema = current_schema()
         AND t.table_type = 'BASE TABLE'
         AND c.table_name ~ '^(case_law|corpus|legislation|soft_law|statute)_'
         AND (
           c.character_maximum_length = 512
           OR c.column_name ~ '(^|_)(s3_keys?|raw_keys?|pack_keys?|object_keys?|locations?|address|addresses)$'
         )
    `),
  );
  const inSchema = v
    .parse(v.array(v.object({ name: v.string() })), rows)
    .map(({ name }) => name);
  // Each question is read off the statements it sends, not off the list it is
  // built from: a listed group that one of them passes over fails here.
  const askedAbout = async (address: string) =>
    (await columnsAskedAbout(address)).filter((name) =>
      inSchema.includes(name),
    );
  const aboutPack = await askedAbout(ADDRESS);
  const aboutObject = await askedAbout(STANDALONE.textKey);
  const listed = (
    asks: (use: (typeof CORPUS_OBJECT_USE_COLUMNS)[number]) => boolean,
  ) =>
    CORPUS_OBJECT_USE_COLUMNS.filter(asks).flatMap(({ columns }) =>
      Object.values(columns).map(
        (column) =>
          `${getTableName(getColumnTable<PgTable>(column))}.${column.name}`,
      ),
    );
  expect(aboutPack.toSorted()).toEqual(
    listed(
      ({ names }) => names.type === "pack" || names.packs === "by-pointer",
    ).toSorted(),
  );
  expect(aboutObject.toSorted()).toEqual(
    listed(({ names }) => names.type === "document").toSorted(),
  );

  const asked = new Set([...aboutPack, ...aboutObject]);
  // A new column belongs in CORPUS_OBJECT_USE_COLUMNS when a document's
  // object stays in use through it, and here with its reason otherwise.
  expect([...asked, ...Object.values(NOT_IN_USE_BY).flat()].toSorted()).toEqual(
    inSchema.toSorted(),
  );
});

test("an object an open reservation names is not deleted from its hold", async () => {
  const { textKey } = STANDALONE;
  fake.put(corpusBucket, textKey, "payload");
  expect(await reserveStandalone()).toMatchObject({ type: "reserved" });
  await db
    .update(caseLawCorpusUploadIntents)
    .set({ decisionId: DECISION_ID })
    .where(sql`true`);
  await hold(textKey);
  await endSettleTime(textKey);

  expect(await settle()).toEqual({ ...NOTHING_SETTLED, "in-use": 1 });
  expect(storedKeys()).toEqual([textKey]);
});

test("a pack whose members cannot be read is not deleted and stays held", async () => {
  fake.put(corpusBucket, ADDRESS, "not a pack");
  await hold(ADDRESS);

  expect(await rejectionOf(send(ADDRESS))).toMatchObject({
    message: "A pack is kept unless its list of members can be read",
    cause: { name: "CorpusPackError" },
  });
  await endSettleTime(ADDRESS);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, failed: 1 });
  expect(deleteRequests()).toEqual([]);
  expect(await heldAddresses()).toEqual([ADDRESS]);
});

test("settling ends what is gone, sends again what is stored, and passes over a failure", async () => {
  const stored = await storePack("text");
  fake.put(corpusBucket, ADDRESS, "not a pack");
  const addresses = [ADDRESS, stored, STANDALONE.textKey];
  for (const [index, address] of addresses.entries()) {
    // db-await-in-loop: one address lock per transaction
    await hold(address);
    // Oldest first: the failure comes before the two others.
    await age(
      address,
      CORPUS_ADDRESS_HOLD_SETTLE_MS + (addresses.length - index) * MINUTE_MS,
    );
  }

  expect(await settle()).toEqual({
    ...NOTHING_SETTLED,
    failed: 1,
    "sent-again": 1,
    released: 1,
  });
  expect(deleteRequests().map(({ key }) => key)).toEqual([stored]);
  expect((await heldAddresses()).toSorted()).toEqual(
    [ADDRESS, stored].toSorted(),
  );

  // Both attempts started a settle time of their own.
  expect(await settle()).toEqual(NOTHING_SETTLED);
  await endSettleTime(stored);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, released: 1 });
  expect(await heldAddresses()).toEqual([ADDRESS]);
});

test("a limited run does not let one failing hold keep the others waiting", async () => {
  fake.put(corpusBucket, ADDRESS, "not a pack");
  await hold(ADDRESS);
  await hold(STANDALONE.textKey);
  await age(ADDRESS, CORPUS_ADDRESS_HOLD_SETTLE_MS + MINUTE_MS);
  await endSettleTime(STANDALONE.textKey);

  expect(await settle(1)).toEqual({ ...NOTHING_SETTLED, failed: 1 });
  expect(await settle(1)).toEqual({ ...NOTHING_SETTLED, released: 1 });
});

test("a hold the store gives no answer for goes to the end of the queue", async () => {
  const { textKey, sectionsKey } = STANDALONE;
  await hold(textKey);
  await hold(sectionsKey);
  await age(textKey, CORPUS_ADDRESS_HOLD_SETTLE_MS + MINUTE_MS);
  await endSettleTime(sectionsKey);
  fake.failNext({
    method: "HEAD",
    key: textKey,
    code: "AccessDenied",
    status: 403,
  });

  expect(await settle(1)).toEqual({ ...NOTHING_SETTLED, failed: 1 });
  expect(await settle(1)).toEqual({ ...NOTHING_SETTLED, released: 1 });
  expect(await heldAddresses()).toEqual([textKey]);
});

test("a turn that fails is a warning, whatever the cause", async () => {
  const { textKey, sectionsKey } = STANDALONE;
  // Oldest first: no answer in time, a refusal, a pack that cannot be read.
  fake.put(corpusBucket, ADDRESS, "not a pack");
  for (const [index, address] of [textKey, sectionsKey, ADDRESS].entries()) {
    // db-await-in-loop: one address lock per transaction
    await hold(address);
    await age(address, CORPUS_ADDRESS_HOLD_SETTLE_MS + (3 - index) * MINUTE_MS);
  }
  const limit = spyOn(AbortSignal, "timeout").mockImplementationOnce(() =>
    AbortSignal.abort(new DOMException("No answer", "TimeoutError")),
  );
  fake.failNext({
    method: "HEAD",
    key: sectionsKey,
    code: "AccessDenied",
    status: 403,
  });
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  const error = spyOn(logger, "error").mockImplementation(() => undefined);

  expect(await settle()).toEqual({ ...NOTHING_SETTLED, failed: 3 });
  const unfinished = {
    event: "corpus_address_holds.settle_failed",
    reason: "corpus_removal_unfinished",
  };
  expect(
    warn.mock.calls.map(([event, attributes]) => ({
      event,
      reason: attributes?.["failure.reason"],
    })),
  ).toEqual([unfinished, unfinished, unfinished]);
  expect(error).toHaveBeenCalledTimes(0);
  limit.mockRestore();
  warn.mockRestore();
  error.mockRestore();
});

test("a failed hold that cannot be put off is an error", async () => {
  const { textKey } = STANDALONE;
  await hold(textKey);
  await endSettleTime(textKey);
  fake.failNext({
    method: "HEAD",
    key: textKey,
    code: "AccessDenied",
    status: 403,
  });
  // The holds that are due, then the state of this one; the third puts it off.
  let transactions = 0;
  const database: ScopedDb = async (work) => {
    transactions += 1;
    if (transactions === 3) {
      throw new TypeError("Fixture database failure");
    }
    return await scopedDb(work);
  };
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  const error = spyOn(logger, "error").mockImplementation(() => undefined);

  expect(
    await settleCorpusAddressHolds({
      isInUse: isCorpusObjectInUseTx,
      limit: 10,
      scopedDb: database,
      signal,
    }),
  ).toEqual({ ...NOTHING_SETTLED, failed: 1 });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(
    error.mock.calls.map(([event, attributes]) => ({
      event,
      step: attributes?.["step"],
    })),
  ).toEqual([
    { event: "corpus_address_holds.settle_failed", step: "postpone" },
  ]);
  warn.mockRestore();
  error.mockRestore();
});

test("a runner that locks its source first gives up an object and settles it", async () => {
  // As an ingestion lease does: its source lock ranks after the address lock.
  const fencedDb: ScopedDb = fenceTransactions({
    open: scopedDb,
    enter: async (tx) => {
      await lockCaseLawSourceRows({
        tx,
        sourceIds: [SOURCE_ID],
        strength: "update",
      });
    },
  });
  const { textKey } = STANDALONE;
  fake.put(corpusBucket, textKey, "payload");
  fake.failNext({
    method: "DELETE",
    key: textKey,
    code: "AccessDenied",
    status: 403,
  });
  const settleFenced = async () =>
    await settleCorpusAddressHolds({
      isInUse: isCorpusObjectInUseTx,
      limit: 10,
      scopedDb: fencedDb,
      signal,
    });

  expect(await rejectionOf(deleteHeld(textKey, fencedDb))).not.toBeInstanceOf(
    CorpusObjectNotDeletedError,
  );
  expect(await heldAddresses()).toEqual([textKey]);

  await endSettleTime(textKey);
  expect(await settleFenced()).toEqual({ ...NOTHING_SETTLED, "sent-again": 1 });
  await endSettleTime(textKey);
  expect(await settleFenced()).toEqual({ ...NOTHING_SETTLED, released: 1 });

  await deleteHeld(textKey, fencedDb);
  expect(storedKeys()).toEqual([]);
});

test("an object its owner gives up is held until its delete is over", async () => {
  fake.put(corpusBucket, STANDALONE.textKey, "payload");

  await deleteHeld(STANDALONE.textKey);

  expect(storedKeys()).toEqual([]);
  expect(await heldAddresses()).toEqual([STANDALONE.textKey]);
  await endSettleTime(STANDALONE.textKey);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, released: 1 });
});

test("an object whose delete fails stays held, and settling removes it", async () => {
  const { sectionsKey } = STANDALONE;
  fake.put(corpusBucket, sectionsKey, "payload");
  fake.failNext({
    method: "DELETE",
    key: sectionsKey,
    code: "AccessDenied",
    status: 403,
  });

  expect(await rejectionOf(deleteHeld(sectionsKey))).toMatchObject({
    name: "AccessDenied",
    $metadata: { httpStatusCode: 403 },
  });
  expect(storedKeys()).toEqual([sectionsKey]);
  expect(await heldAddresses()).toEqual([sectionsKey]);

  await endSettleTime(sectionsKey);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, "sent-again": 1 });
  expect(storedKeys()).toEqual([]);
  await endSettleTime(sectionsKey);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, released: 1 });
});

/** What the report logs, by level, with the age it gives. */
const reportedHold = async () => {
  const info = spyOn(logger, "info").mockImplementation(() => undefined);
  const error = spyOn(logger, "error").mockImplementation(() => undefined);
  await reportCorpusAddressHoldAges(scopedDb);
  const calls = { info: [...info.mock.calls], error: [...error.mock.calls] };
  info.mockRestore();
  error.mockRestore();
  return calls;
};

const heldFor = async (address: string, ms: number): Promise<void> => {
  await db
    .update(corpusAddressHolds)
    .set({
      createdAt: sql`clock_timestamp() - make_interval(secs => ${ms / 1000})`,
    })
    .where(eq(corpusAddressHolds.address, address));
};

/** Let the last report of overdue holds be this long ago. */
const reportedAgo = async (ms: number): Promise<void> => {
  await db
    .update(corpusAddressHoldReports)
    .set({
      reportedAt: sql`clock_timestamp() - make_interval(secs => ${ms / 1000})`,
    })
    .where(sql`true`);
};

/** The level of the next report, which every run makes while a hold stands. */
const nextReportLevel = async (): Promise<string> => {
  const { info, error } = await reportedHold();
  expect(info.length + error.length).toBe(1);
  return error.length === 1 ? "error" : "info";
};

test("the oldest hold is reported with its age, and as an error once overdue", async () => {
  const overdueMinutes = CORPUS_ADDRESS_HOLD_OVERDUE_MS / MINUTE_MS;
  expect(await reportedHold()).toEqual({ info: [], error: [] });

  await hold(STANDALONE.textKey);
  await hold(ADDRESS);
  await heldFor(
    STANDALONE.textKey,
    CORPUS_ADDRESS_HOLD_OVERDUE_MS - MINUTE_MS / 2,
  );
  const attributes = {
    "corpusAddressHolds.held": "2",
    "corpusAddressHolds.oldestAddress": STANDALONE.textKey,
  };
  expect(await reportedHold()).toEqual({
    info: [
      [
        "corpus_address_holds.oldest",
        {
          ...attributes,
          "corpusAddressHolds.overdue": "0",
          "corpusAddressHolds.oldestAgeMinutes": overdueMinutes - 1,
        },
      ],
    ],
    error: [],
  });

  await heldFor(
    STANDALONE.textKey,
    CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS / 2,
  );
  expect(await reportedHold()).toEqual({
    info: [],
    error: [
      [
        "corpus_address_holds.overdue",
        {
          ...attributes,
          "corpusAddressHolds.overdue": "1",
          "corpusAddressHolds.oldestAgeMinutes": overdueMinutes,
        },
      ],
    ],
  });
});

test("an overdue hold is an error once an hour and information in between", async () => {
  await hold(ADDRESS);
  await heldFor(ADDRESS, CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS);

  expect(await nextReportLevel()).toBe("error");
  expect(await nextReportLevel()).toBe("info");
  await reportedAgo(CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS - MINUTE_MS / 2);
  expect(await nextReportLevel()).toBe("info");
  // A new attempt is the same hold: its report is not due any sooner.
  await hold(ADDRESS);
  expect(await nextReportLevel()).toBe("info");

  await reportedAgo(CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS + MINUTE_MS / 2);
  expect(await nextReportLevel()).toBe("error");
  expect(await nextReportLevel()).toBe("info");
});

test("one report an hour covers every overdue hold, whichever stay", async () => {
  await hold(ADDRESS);
  await heldFor(ADDRESS, CORPUS_ADDRESS_HOLD_OVERDUE_MS + 2 * MINUTE_MS);
  expect(await nextReportLevel()).toBe("error");

  await hold(STANDALONE.textKey);
  await heldFor(STANDALONE.textKey, CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS);
  expect(await nextReportLevel()).toBe("info");
  await reportedAgo(CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS + MINUTE_MS);
  expect((await reportedHold()).error).toMatchObject([
    [
      "corpus_address_holds.overdue",
      {
        "corpusAddressHolds.overdue": "2",
        "corpusAddressHolds.oldestAddress": ADDRESS,
      },
    ],
  ]);

  // The one that was reported first ends; the other's report is not due.
  await endSettleTime(ADDRESS);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, released: 1 });
  expect(await nextReportLevel()).toBe("info");
});

test("a backlog is counted up to a bound and is one error an hour", async () => {
  await db.execute(sql`
    INSERT INTO ${corpusAddressHolds} (address, attempted_at, created_at)
    SELECT
      'legal-corpus/packs/jurisdiction=CZE/' || lpad(to_hex(n), 64, '0') || '.stlpack',
      now(),
      now() - make_interval(secs => ${CORPUS_ADDRESS_HOLD_OVERDUE_MS / 1000} + n)
    FROM generate_series(1, 5000) AS generated(n)
  `);

  expect((await reportedHold()).error).toMatchObject([
    [
      "corpus_address_holds.overdue",
      {
        "corpusAddressHolds.held": "1000+",
        "corpusAddressHolds.overdue": "1000+",
        "corpusAddressHolds.oldestAddress": `legal-corpus/packs/jurisdiction=CZE/${(5000).toString(16).padStart(64, "0")}.stlpack`,
      },
    ],
  ]);
  expect(await nextReportLevel()).toBe("info");
});

test("the end is logged once no hold is overdue, and the next error still waits its hour", async () => {
  const { textKey } = STANDALONE;
  const becomeOverdue = async () => {
    await hold(textKey);
    await heldFor(textKey, CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS);
  };
  const end = async () => {
    await endSettleTime(textKey);
    expect(await settle()).toEqual({ ...NOTHING_SETTLED, released: 1 });
  };
  const nextEvents = async () => {
    const { info, error } = await reportedHold();
    return [...info, ...error].map(([event]) => event);
  };
  const oldest = "corpus_address_holds.oldest";
  const overdue = "corpus_address_holds.overdue";
  const ended = "corpus_address_holds.overdue_ended";
  // Stands all along and is never overdue.
  await hold(ADDRESS);
  expect(await nextEvents()).toEqual([oldest]);

  await becomeOverdue();
  expect(await nextEvents()).toEqual([overdue]);
  await end();
  expect(await nextEvents()).toEqual([ended, oldest]);
  expect(await nextEvents()).toEqual([oldest]);

  // Overdue and over again within the hour: no error, so no end either.
  await becomeOverdue();
  expect(await nextEvents()).toEqual([oldest]);
  await end();
  expect(await nextEvents()).toEqual([oldest]);

  await becomeOverdue();
  await reportedAgo(CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS + MINUTE_MS);
  expect(await nextEvents()).toEqual([overdue]);
  await end();
  expect(await nextEvents()).toEqual([ended, oldest]);
});

test("a report dated after the present does not silence the next one", async () => {
  await hold(ADDRESS);
  await heldFor(ADDRESS, CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS);
  expect(await nextReportLevel()).toBe("error");

  // The clock was set back after that report.
  await reportedAgo(-CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS);
  expect(await nextReportLevel()).toBe("error");
  expect(await nextReportLevel()).toBe("info");
});

test("a hold that becomes overdue while a report runs does not end the reports", async () => {
  await hold(ADDRESS);
  await heldFor(ADDRESS, CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS);
  expect(await nextReportLevel()).toBe("error");
  const left = 500;
  await heldFor(ADDRESS, CORPUS_ADDRESS_HOLD_OVERDUE_MS - left);

  // The report read the hold in time; before it writes, the time is over. A
  // slow machine may find it over at the read, with the same result.
  const passing: Promise<unknown>[] = [];
  const database: ScopedDb = async (work) =>
    await scopedDb(
      async (tx) =>
        await work(
          new Proxy(tx, {
            get: (target, key) => {
              if (key === "update") {
                passing.push(
                  Promise.resolve(
                    target.execute(sql`SELECT pg_sleep(${(2 * left) / 1000})`),
                  ),
                );
              }
              const member: unknown = Reflect.get(target, key);
              return member;
            },
          }),
        ),
    );
  const info = spyOn(logger, "info").mockImplementation(() => undefined);
  await reportCorpusAddressHoldAges(database);
  await Promise.all(passing);

  expect(info.mock.calls.map(([event]) => event)).toEqual([
    "corpus_address_holds.oldest",
  ]);
  info.mockRestore();
  expect(
    await db
      .select({ endedAt: corpusAddressHoldReports.endedAt })
      .from(corpusAddressHoldReports),
  ).toEqual([{ endedAt: null }]);
});

/** Run the scheduled cleanup; how it ended and the overdue holds it logged. */
const runCleanupTask = async (database: ScopedDb) => {
  const handle = spyOn(
    ingestionDatabase,
    "getCaseLawIngestionDb",
  ).mockReturnValue(database);
  const error = spyOn(logger, "error").mockImplementation(() => undefined);
  const run = await Result.tryPromise({
    try: async () =>
      await reconcileCaseLawCorpusUploadIntentsTask(
        asTestRaw<SchedulerTaskContext>({ logger, signal }),
      ),
    catch: (cause) => cause,
  });
  const overdue = error.mock.calls.filter(
    ([message]) => message === "corpus_address_holds.overdue",
  ).length;
  handle.mockRestore();
  error.mockRestore();
  return { ended: run.isOk() ? "finished" : "failed", overdue };
};

test("the scheduled cleanup reports a removal that keeps failing every hour until it ends", async () => {
  const { textKey } = STANDALONE;
  const database = createIngestionRoleScopedDb(db);
  fake.put(corpusBucket, textKey, "payload");
  await hold(textKey);
  await heldFor(textKey, CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS);

  for (const _attempt of ["first", "second"]) {
    fake.failNext({
      method: "DELETE",
      key: textKey,
      code: "AccessDenied",
      status: 403,
    });
    // db-await-in-loop: each attempt starts once the one before it has settled
    await endSettleTime(textKey);
    expect(await runCleanupTask(database)).toEqual({
      ended: "finished",
      overdue: 1,
    });
    expect(await runCleanupTask(database)).toEqual({
      ended: "finished",
      overdue: 0,
    });
    expect(storedKeys()).toEqual([textKey]);
    await reportedAgo(CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS + MINUTE_MS);
  }

  await endSettleTime(textKey);
  expect(await runCleanupTask(database)).toEqual({
    ended: "finished",
    overdue: 1,
  });
  await reportedAgo(CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS + MINUTE_MS);
  await endSettleTime(textKey);
  expect(await runCleanupTask(database)).toEqual({
    ended: "finished",
    overdue: 0,
  });
  expect(await heldAddresses()).toEqual([]);
});

test("the scheduled cleanup reports an overdue hold though both its steps fail", async () => {
  const { textKey } = STANDALONE;
  await hold(textKey);
  await heldFor(textKey, CORPUS_ADDRESS_HOLD_OVERDUE_MS + MINUTE_MS);
  // Each step ends with its first read; the report comes after both.
  let failing = 2;
  const database: ScopedDb = async (work) => {
    if (failing > 0) {
      failing -= 1;
      throw new TypeError("Fixture database failure");
    }
    return await scopedDb(work);
  };

  expect(await runCleanupTask(database)).toEqual({
    ended: "failed",
    overdue: 1,
  });
});

test("an erasure is complete only when the store took every delete, and each object is held", async () => {
  const keys = [STANDALONE.textKey, STANDALONE.sectionsKey, STANDALONE.astKey];
  for (const key of keys) {
    fake.put(corpusBucket, key, "payload");
  }
  const erase = async () =>
    await eraseCorpusObjects({
      keys: {
        textKey: STANDALONE.textKey,
        sectionsKey: STANDALONE.sectionsKey,
        astKey: STANDALONE.astKey,
      },
      decisionId: DECISION_ID,
      tombstone: async () => await Promise.resolve(),
      scopedDb,
    });

  fake.failNext({
    method: "DELETE",
    key: STANDALONE.astKey,
    code: "AccessDenied",
    status: 403,
  });
  expect(await erase()).toMatchObject({ type: "incomplete" });
  expect(storedKeys()).toContain(STANDALONE.astKey);

  expect(await erase()).toEqual({ type: "deleted" });
  expect(storedKeys()).toEqual([]);
  expect((await heldAddresses()).toSorted()).toEqual(keys.toSorted());
});

test("a delete that was not sent is reported to the owner", async () => {
  const packKey = await storePack("raw");

  expect(await rejectionOf(deleteHeld(packKey))).toBeInstanceOf(
    CorpusObjectNotDeletedError,
  );
  expect(storedKeys()).toEqual([packKey]);
});

test("an owner that gives up an object its row names again deletes nothing", async () => {
  const { astKey } = STANDALONE;
  fake.put(corpusBucket, astKey, "payload");
  await db
    .update(caseLawDecisions)
    .set({ astS3Key: astKey })
    .where(eq(caseLawDecisions.id, DECISION_ID));

  expect(await rejectionOf(deleteHeld(astKey))).toBeInstanceOf(
    CorpusObjectNotDeletedError,
  );
  expect(await heldAddresses()).toEqual([]);
  expect(storedKeys()).toEqual([astKey]);
  expect(deleteRequests()).toEqual([]);
});

test("a held pack something reaches into again is not deleted", async () => {
  const packKey = await storePack("text");
  await db.insert(caseLawCorpusPackRefs).values({
    decisionId: DECISION_ID,
    kind: "text",
    packKey,
    location: formatCorpusLocation({
      type: "packed",
      packKey,
      offset: 0,
      length: 1,
      sha256: "d".repeat(64),
    }),
  });
  await hold(packKey);
  await endSettleTime(packKey);

  expect(await settle()).toEqual({ ...NOTHING_SETTLED, "in-use": 1 });
  expect(await heldAddresses()).toEqual([]);
  expect(storedKeys()).toEqual([packKey]);
  expect(deleteRequests()).toEqual([]);
});

test("a hold the store never answers about does not keep the others waiting", async () => {
  const { textKey, sectionsKey } = STANDALONE;
  await hold(textKey);
  await hold(sectionsKey);
  await age(textKey, CORPUS_ADDRESS_HOLD_SETTLE_MS + MINUTE_MS);
  await endSettleTime(sectionsKey);
  // The limit of its first object has passed before the store answers.
  const limit = spyOn(AbortSignal, "timeout").mockImplementationOnce(() =>
    AbortSignal.abort(new DOMException("No answer", "TimeoutError")),
  );

  expect(await settle()).toEqual({
    ...NOTHING_SETTLED,
    failed: 1,
    released: 1,
  });
  expect(limit.mock.calls.at(0)).toEqual([LIMITS.corpusObjectIoTimeoutMs]);
  expect(await heldAddresses()).toEqual([textKey]);
});

test("a decision is not reserved onto a standalone object being removed", async () => {
  await hold(STANDALONE.astKey);
  expect(await reserveStandalone()).toEqual({ type: "none" });

  await endSettleTime(STANDALONE.astKey);
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, released: 1 });
  expect(await reserveStandalone()).toMatchObject({ type: "reserved" });
});

test("a cleanup whose deletes fail has dropped the reservation and left the holds", async () => {
  const keys = [STANDALONE.textKey, STANDALONE.sectionsKey, STANDALONE.astKey];
  expect(await reserveStandalone()).toMatchObject({ type: "reserved" });
  for (const key of keys) {
    fake.put(corpusBucket, key, "payload");
    fake.failNext({ method: "DELETE", key, code: "AccessDenied", status: 403 });
  }
  await endReservations();

  expect(await cleanUp()).toMatchObject({ claimed: 1, cleaned: 1 });
  expect(await db.select().from(caseLawCorpusUploadIntents)).toEqual([]);
  expect(storedKeys().toSorted()).toEqual(keys.toSorted());
  expect((await heldAddresses()).toSorted()).toEqual(keys.toSorted());

  await Promise.all(keys.map(endSettleTime));
  expect(await settle()).toEqual({ ...NOTHING_SETTLED, "sent-again": 3 });
  expect(storedKeys()).toEqual([]);
});

test("a stored key that is no object's key neither fails nor joins a cleanup", async () => {
  const packed = formatCorpusLocation({
    type: "packed",
    packKey: ADDRESS,
    offset: 0,
    length: 8,
    sha256: "d".repeat(64),
  });
  const unknown = "legal-corpus/text/standalone.txt";
  const enqueue = async (key: string) => {
    const decisionId = createSafeId<"caseLawDecision">();
    await scopedDb(async (tx) => {
      await enqueueStoredCaseLawCorpusKeyCleanupsTx({
        tx,
        stored: [{ decisionId, textKey: key, sectionsKey: key, astKey: key }],
      });
    });
    return decisionId;
  };
  await enqueue(packed);
  const refused = await enqueue(unknown);
  expect(await reserveStandalone()).toMatchObject({ type: "reserved" });
  await endReservations();

  // The pack member leaves its pack alone, the unknown key waits for a person,
  // and the objects of the third reservation are removed as ever.
  expect(await cleanUp()).toEqual({ claimed: 3, cleaned: 2 });
  expect((await heldAddresses()).toSorted()).toEqual(
    [STANDALONE.textKey, STANDALONE.sectionsKey, STANDALONE.astKey].toSorted(),
  );
  expect(
    await db
      .select({ decisionId: caseLawCorpusUploadIntents.decisionId })
      .from(caseLawCorpusUploadIntents),
  ).toEqual([{ decisionId: refused }]);
});

test("a decision keeps its packed payload only while its row still names it", async () => {
  const { written } = await writePage();
  const stored = written ?? panic("The page settled no address");
  const keep = { stored };

  // The row was repointed after this write read it.
  expect(await writePage(keep)).toEqual({
    outcome: { type: "busy" },
    written: undefined,
  });
  expect(await db.select().from(caseLawCorpusUploadIntents)).toEqual([]);

  await db
    .update(caseLawDecisions)
    .set({
      textS3Key: stored.textKey,
      normalizedS3Key: stored.sectionsKey,
      astS3Key: stored.astKey,
    })
    .where(eq(caseLawDecisions.id, DECISION_ID));
  expect(await writePage(keep)).toEqual({
    outcome: { type: "settled" },
    written: stored,
  });
});
