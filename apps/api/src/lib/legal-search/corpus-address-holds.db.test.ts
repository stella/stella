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
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSources,
  corpusAddressHolds,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { reserveNewCaseLawCorpusUploadIntents } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  CORPUS_ADDRESS_HOLD_SETTLE_MS,
  holdCorpusAddressTx,
  releaseCorpusAddressHold,
  sendHeldCorpusDelete,
} from "@/api/lib/legal-search/corpus-address-holds";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type { CorpusPackBatchEntry } from "@/api/lib/legal-search/corpus-pack-batch";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import { logger } from "@/api/lib/observability/logger";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-0000000004a0",
);
const DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000004a1",
);
const PREFIX = "legal-corpus/packs/jurisdiction=CZE/";
const ADDRESS = `${PREFIX}${"a".repeat(64)}.stlpack`;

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
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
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
    transfer: { layout: "packs", putPacks: putCorpusPacks },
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

test("only a whole pack key is held", async () => {
  for (const address of [
    "legal-corpus/text/standalone.txt",
    PREFIX,
    `${PREFIX}${"a".repeat(63)}.stlpack`,
    `${ADDRESS}@8+8`,
    `x/${ADDRESS}`,
  ]) {
    // db-await-in-loop: one refused insert per malformed key
    expect(await rejectionOf(hold(address))).toBeInstanceOf(Error);
  }
  expect(await heldAddresses()).toEqual([]);
});

test("the database closes the send window, and nothing is sent after it", async () => {
  expect(await send(ADDRESS)).toBe("refused");

  await hold(ADDRESS);
  await age(ADDRESS, 10 * MINUTE_MS);
  expect(await send(ADDRESS)).toBe("refused");
  expect(deleteRequests()).toEqual([]);

  // Another attempt opens it again.
  await hold(ADDRESS);
  await age(ADDRESS, 9 * MINUTE_MS);
  expect(await send(ADDRESS)).toBe("sent");
  expect(deleteRequests()).toHaveLength(1);
});

/** Send as a process whose clock is off by `ms`; the database's is not. */
const sendWithClockOffBy = async (ms: number) => {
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
      address: ADDRESS,
      scopedDb: onTime,
      signal,
    });
  } finally {
    setSystemTime();
  }
};

test("a delete signed by a clock that is off is not sent, and its hold stays", async () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  await hold(ADDRESS);

  for (const skewMs of [
    -20 * MINUTE_MS,
    -2 * MINUTE_MS,
    2 * MINUTE_MS,
    20 * MINUTE_MS,
  ]) {
    warn.mockClear();
    expect(await sendWithClockOffBy(skewMs)).toBe("clock_skew");
    expect(warn.mock.calls.map(([event]) => event)).toEqual([
      "corpus_address_holds.clock_skew",
    ]);
  }
  expect(deleteRequests()).toEqual([]);
  expect(await heldAddresses()).toEqual([ADDRESS]);

  for (const skewMs of [-MINUTE_MS / 2, MINUTE_MS / 2]) {
    warn.mockClear();
    expect(await sendWithClockOffBy(skewMs)).toBe("sent");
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
  const refused = `${PREFIX}${"b".repeat(64)}.stlpack`;
  await hold(refused);
  fake.failNext({
    method: "DELETE",
    key: refused,
    code: "SlowDown",
    status: 503,
    times: 5,
  });

  expect(await rejectionOf(send(refused))).toBeInstanceOf(Error);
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
  await endSettleTime(ADDRESS);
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

test("a store that does not answer keeps the hold", async () => {
  await hold(ADDRESS);
  await endSettleTime(ADDRESS);
  fake.failNext({ method: "HEAD", code: "AccessDenied", status: 403 });

  expect(
    await rejectionOf(
      releaseCorpusAddressHold({ address: ADDRESS, scopedDb, signal }),
    ),
  ).toBeInstanceOf(Error);
  expect(await heldAddresses()).toEqual([ADDRESS]);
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
