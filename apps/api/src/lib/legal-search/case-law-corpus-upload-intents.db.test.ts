import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { asc, eq, getColumnTable, getTableName, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawDroppedCopies,
  caseLawIndexJobs,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSearchDocuments,
  caseLawSources,
  corpusAddressHolds,
  schedulerJobs,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { claimNext } from "@/api/lib/case-law/reread-ledger";
import {
  clearExpiredRereadPriorStates,
  createSealedRereadRunTx,
} from "@/api/lib/case-law/reread-store";
import {
  CORPUS_OBJECT_USE_COLUMNS,
  isCorpusObjectInUseTx,
  reconcileCaseLawCorpusUploadIntents,
  reserveCaseLawCorpusUploadIntents,
  settleReservedCaseLawCorpusUpload,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { ReserveCaseLawCorpusUploadIntentResult } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { indexDecision } from "@/api/lib/legal-search/case-law-search-index";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
  backfillCaseLawRedactionTombstones,
} from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { rereadFixtureEntries } from "@/api/tests/helpers/decision-reread";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What a reservation promises about a decision's stored text: nobody else
 * writes it meanwhile, its row moves to the new copy whole or not at all, and
 * a copy no row came to use is deleted. Two sessions meeting on one row is
 * `corpus-upload-owner.postgres.test.ts` and
 * `case-law-row-lock-order.postgres.test.ts`.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-0000000005a0",
);
const DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000005a1",
);
const PACK_KEY = `legal-corpus/packs/jurisdiction=CZE/${"e".repeat(64)}.stlpack`;
const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");
const FAR_AHEAD = new Date("2100-01-01T00:00:00.000Z");

let client: PGlite;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fake: ReturnType<typeof startFakeS3>;

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);
  fake = startFakeS3();
}, 120_000);

afterAll(async () => {
  fake.stop();
  await client.close();
});

beforeEach(async () => {
  fake.objects.clear();
  fake.requests.length = 0;
  const tables: PgTable[] = [
    corpusAddressHolds,
    caseLawCorpusPackRefs,
    caseLawCorpusTombstones,
    caseLawCorpusUploadIntents,
    caseLawIndexJobs,
    caseLawRereadRuns,
    schedulerJobs,
    caseLawDecisions,
    caseLawDroppedCopies,
    caseLawSources,
  ];
  for (const table of tables) {
    await db.delete(table).where(sql`true`);
  }
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "cz-ns",
    name: "Upload intents",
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

/** The three object keys a decision's text is stored under. */
const objectsOf = (
  decisionId: SafeId<"caseLawDecision">,
  text: string,
): WriteCorpusResult => {
  const planned = planCorpusDocumentWrite({
    documentId: decisionId,
    jurisdiction: "CZE",
    text,
    sections: null,
    ast: null,
    stored: null,
  });
  return planned.written ?? panic("A text is a document to store");
};

const keysOf = ({ astKey, sectionsKey, textKey }: WriteCorpusResult) =>
  [astKey, sectionsKey, textKey].toSorted();

const packMembers = (): WriteCorpusResult => {
  const member = (offset: number, digit: string) =>
    formatCorpusLocation({
      type: "packed",
      packKey: PACK_KEY,
      offset,
      length: 10,
      sha256: digit.repeat(64),
    });
  return {
    textKey: member(0, "a"),
    sectionsKey: member(10, "b"),
    astKey: member(20, "c"),
    contentHash: "d".repeat(64),
  };
};

type IntentRow = typeof caseLawCorpusUploadIntents.$inferInsert;

const intentRow = (
  written: WriteCorpusResult,
  overrides: Partial<IntentRow> = {},
): IntentRow & { id: SafeId<"caseLawCorpusUploadIntent"> } => {
  const id = createSafeId<"caseLawCorpusUploadIntent">();
  return {
    decisionId: DECISION_ID,
    textS3Key: written.textKey,
    normalizedS3Key: written.sectionsKey,
    astS3Key: written.astKey,
    status: "active",
    leaseExpiresAt: FAR_AHEAD,
    ...overrides,
    id,
  };
};

const reservations = async () =>
  await db
    .select({
      id: caseLawCorpusUploadIntents.id,
      status: caseLawCorpusUploadIntents.status,
      textKey: caseLawCorpusUploadIntents.textS3Key,
    })
    .from(caseLawCorpusUploadIntents)
    .orderBy(asc(caseLawCorpusUploadIntents.createdAt));

const storedPointers = async () =>
  (
    await db
      .select({
        text: caseLawDecisions.textS3Key,
        sections: caseLawDecisions.normalizedS3Key,
        ast: caseLawDecisions.astS3Key,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, DECISION_ID))
  ).at(0);

const cleanUp = async (limit: number, over: ScopedDb = scopedDb) =>
  await reconcileCaseLawCorpusUploadIntents({
    limit,
    scopedDb: over,
    signal: new AbortController().signal,
  });

const deletedKeys = (): string[] =>
  fake.requests
    .flatMap(({ method, key }) => (method === "DELETE" ? [key] : []))
    .toSorted();

const retain = async (written: WriteCorpusResult, expires: Date) => {
  const { runId } = await scopedDb(
    async (tx) =>
      await createSealedRereadRunTx(tx, {
        sourceId: SOURCE_ID,
        parserVersion: 1,
        entries: rereadFixtureEntries([DECISION_ID]),
      }),
  );
  await db
    .update(caseLawRereadItems)
    .set({
      state: "done",
      settleNo: 1,
      completedAt: LONG_AGO,
      priorExpiresAt: expires,
      priorTextS3Key: written.textKey,
      priorNormalizedS3Key: written.sectionsKey,
      priorAstS3Key: written.astKey,
      priorSnapshot: {
        decisionState: JSON.stringify({
          row: { contentHash: written.contentHash },
        }),
        textS3Key: written.textKey,
        normalizedS3Key: written.sectionsKey,
        astS3Key: written.astKey,
        contentHash: written.contentHash,
        sourceRawS3Key: null,
        parsedSourceRawS3Key: null,
        caseNumber: "4 As 1/2008",
        caseNumberType: "docket",
        court: "Nejvyšší správní soud",
        courtId: null,
        ecli: null,
        decisionDate: null,
        decisionType: null,
        sourceDocumentId: null,
        judge: null,
        identifiers: [],
        parserVersion: 1,
        observationOrder: "1",
        newObservationOrder: "2",
      },
    })
    .where(eq(caseLawRereadItems.runId, runId));
  await db
    .update(caseLawRereadRuns)
    .set({ settledCount: 1 })
    .where(eq(caseLawRereadRuns.id, runId));
  expect(await claimNext(scopedDb, runId, 1)).toBe(0);
};

test("cleanup consults every corpus owner before releasing standalone and packed reservations", async () => {
  const standalone = objectsOf(DECISION_ID, "Návrh se zamítá.");
  const packed = packMembers();
  await retain(standalone, FAR_AHEAD);
  await retain(packed, FAR_AHEAD);
  await db.insert(caseLawCorpusUploadIntents).values([
    intentRow(standalone, { status: "cleanup", nextCleanupAt: LONG_AGO }),
    intentRow(packed, {
      status: "cleanup",
      nextCleanupAt: LONG_AGO,
      packKey: PACK_KEY,
    }),
  ]);
  const statements: string[] = [];
  const observed = transactionScopedDb(
    drizzle({
      client,
      logger: {
        logQuery: (statement) => {
          statements.push(statement);
        },
      },
    }),
  );
  expect(await cleanUp(10, observed)).toEqual({ claimed: 2, cleaned: 2 });
  expect(deletedKeys()).toEqual([]);
  expect(await db.select().from(corpusAddressHolds)).toEqual([]);
  const reads = statements.filter((statement) =>
    /\bunion all\b/iu.test(statement),
  );
  for (const { columns, names } of CORPUS_OBJECT_USE_COLUMNS) {
    for (const column of Object.values(columns)) {
      const qualified = `"${getTableName(getColumnTable<PgTable>(column))}"."${column.name}"`;
      const expected =
        names.type === "document" && names.packs === "by-pointer" ? 2 : 1;
      expect(reads.filter((query) => query.includes(qualified))).toHaveLength(
        expected,
      );
    }
  }
});

test.each([
  { reason: "withdrawal", mark: { textWithdrawnAt: LONG_AGO } },
  { reason: "redaction", mark: { redactedAt: LONG_AGO } },
] as const)(
  "$reason hands former standalone objects and individual pack members to removal",
  async ({ reason, mark }) => {
    const prior = objectsOf(DECISION_ID, "Kasační stížnost se odmítá.");
    await retain(prior, FAR_AHEAD);
    await retain(packMembers(), FAR_AHEAD);
    await db
      .update(caseLawDecisions)
      .set(mark)
      .where(eq(caseLawDecisions.id, DECISION_ID));
    const owed = await db
      .select({ address: caseLawDroppedCopies.address })
      .from(caseLawDroppedCopies)
      .where(
        sql`${caseLawDroppedCopies.owedSince} IS NOT NULL AND ${caseLawDroppedCopies.nextAttemptAt} IS NOT NULL`,
      );
    expect(owed.map(({ address }) => address).toSorted()).toEqual(
      keysOf(prior),
    );
    const members = await db
      .select({ location: caseLawCorpusTombstones.location })
      .from(caseLawCorpusTombstones)
      .where(eq(caseLawCorpusTombstones.reason, reason));
    expect(members.map(({ location }) => location).toSorted()).toEqual(
      keysOf(packMembers()),
    );
    expect(await db.select().from(corpusAddressHolds)).toEqual([]);
    expect(await reservations()).toEqual([]);
  },
);

test("expiry omits a shared pack, a malformed pointer and a live key while releasing the other objects", async () => {
  const first = objectsOf(DECISION_ID, "Rozsudek se zrušuje.");
  const packed = packMembers();
  await retain(packed, FAR_AHEAD);
  await retain(packed, LONG_AGO);
  await retain({ ...first, astKey: "pack:unknown" }, LONG_AGO);
  await db
    .update(caseLawDecisions)
    .set({ textS3Key: first.textKey })
    .where(eq(caseLawDecisions.id, DECISION_ID));
  expect(await clearExpiredRereadPriorStates({ scopedDb })).toMatchObject({
    expired: 2,
  });
  expect(
    await db
      .select({ address: corpusAddressHolds.address })
      .from(corpusAddressHolds),
  ).toEqual([{ address: first.sectionsKey }]);
  expect(await reservations()).toEqual([]);
});

describe("cleanup of copies no row came to use", () => {
  test("takes the longest overdue first, a page at a time, and never a live upload", async () => {
    // None of these decisions has a row: a deleted decision's copies still
    // have to go, so the reservation outlives it.
    const orphan = (
      n: number,
      schedule: Pick<IntentRow, "status" | "leaseExpiresAt" | "nextCleanupAt">,
    ) => {
      const decisionId = toSafeId<"caseLawDecision">(
        `0198e331-e578-7000-8000-0000000006a${String(n)}`,
      );
      const written = objectsOf(decisionId, `Rozsudek ${String(n)}.`);
      return { written, row: intentRow(written, { decisionId, ...schedule }) };
    };
    const day = (date: number) => new Date(Date.UTC(2020, 0, date));
    const third = orphan(1, {
      status: "cleanup",
      leaseExpiresAt: LONG_AGO,
      nextCleanupAt: day(3),
    });
    const second = orphan(2, {
      status: "cleanup",
      leaseExpiresAt: LONG_AGO,
      nextCleanupAt: day(2),
    });
    // Its process stopped: still active, and nobody will settle it.
    const abandoned = orphan(3, { status: "active", leaseExpiresAt: day(1) });
    const uploading = orphan(4, {
      status: "active",
      leaseExpiresAt: FAR_AHEAD,
    });
    const notYetDue = orphan(5, {
      status: "cleanup",
      leaseExpiresAt: LONG_AGO,
      nextCleanupAt: FAR_AHEAD,
    });
    await db
      .insert(caseLawCorpusUploadIntents)
      .values(
        [third, second, abandoned, uploading, notYetDue].map(({ row }) => row),
      );

    expect(await cleanUp(2)).toEqual({ claimed: 2, cleaned: 2 });
    expect(deletedKeys()).toEqual(
      [...keysOf(abandoned.written), ...keysOf(second.written)].toSorted(),
    );

    expect(await cleanUp(2)).toEqual({ claimed: 1, cleaned: 1 });
    expect(await cleanUp(2)).toEqual({ claimed: 0, cleaned: 0 });
    expect(new Set((await reservations()).map(({ id }) => id))).toEqual(
      new Set([uploading.row.id, notYetDue.row.id]),
    );
    for (const key of [
      ...keysOf(uploading.written),
      ...keysOf(notYetDue.written),
    ]) {
      expect(deletedKeys()).not.toContain(key);
    }
  });

  test.each([
    { attempts: 0, waitSeconds: 60 },
    { attempts: 1, waitSeconds: 120 },
    { attempts: 5, waitSeconds: 1920 },
    { attempts: 40, waitSeconds: 86_400 },
  ])(
    "a copy still being uploaded again is kept, and asked about $waitSeconds s later after $attempts attempts",
    async ({ attempts, waitSeconds }) => {
      const written = objectsOf(DECISION_ID, "Rozsudek.");
      const waiting = intentRow(written, {
        status: "cleanup",
        leaseExpiresAt: LONG_AGO,
        nextCleanupAt: LONG_AGO,
        cleanupAttemptCount: attempts,
      });
      await db
        .insert(caseLawCorpusUploadIntents)
        .values([waiting, intentRow(written)]);
      const databaseClock = async () =>
        (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now"))
          .rows[0]?.now ?? panic("The database has a clock");

      const before = await databaseClock();
      expect(await cleanUp(10)).toEqual({ claimed: 1, cleaned: 0 });
      const after = await databaseClock();

      expect(deletedKeys()).toEqual([]);
      const row = (
        await db
          .select({
            attempts: caseLawCorpusUploadIntents.cleanupAttemptCount,
            next: caseLawCorpusUploadIntents.nextCleanupAt,
          })
          .from(caseLawCorpusUploadIntents)
          .where(eq(caseLawCorpusUploadIntents.id, waiting.id))
      ).at(0);
      expect(row?.attempts).toBe(attempts + 1);
      const askedAt = (row?.next?.getTime() ?? 0) - waitSeconds * 1000;
      expect(askedAt).toBeGreaterThanOrEqual(before.getTime());
      expect(askedAt).toBeLessThanOrEqual(after.getTime());
    },
  );
});

describe("reserving a decision's upload", () => {
  const reserve = async (
    written: WriteCorpusResult,
    reservedFor?: string,
  ): Promise<ReserveCaseLawCorpusUploadIntentResult> => {
    const outcomes = await reserveCaseLawCorpusUploadIntents({
      reservations: [
        {
          contentHash: written.contentHash,
          decisionId: DECISION_ID,
          written,
          packKey: null,
          origin: "transfer",
        },
      ],
      scopedDb,
      ...(reservedFor === undefined ? {} : { reservedFor }),
    });
    return (
      outcomes.unwrap().get(DECISION_ID) ?? panic("Every decision is answered")
    );
  };

  const reservedId = (outcome: ReserveCaseLawCorpusUploadIntentResult) =>
    outcome.type === "reserved"
      ? outcome.intentId
      : panic(`Expected a reservation, got ${outcome.type}`);

  test("another writer waits for the lease; the same work takes its own over", async () => {
    const first = objectsOf(DECISION_ID, "První znění.");
    const second = objectsOf(DECISION_ID, "Druhé znění.");
    const held = reservedId(await reserve(first, "load/shard-1"));

    for (const other of [undefined, "load/shard-2"]) {
      const refused = await reserve(second, other);
      expect(refused.type).toBe("busy");
      expect(
        refused.type === "busy" ? refused.leaseRemainingMs : 0,
      ).toBeGreaterThan(0);
    }
    expect(await reservations()).toEqual([
      { id: held, status: "active", textKey: first.textKey },
    ]);

    // Started again with the same text, it keeps the reservation; with
    // another, the copy the first may still land is left to cleanup.
    expect(reservedId(await reserve(first, "load/shard-1"))).toBe(held);
    const replaced = reservedId(await reserve(second, "load/shard-1"));
    const rows = await reservations();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({
      id: held,
      status: "cleanup",
      textKey: first.textKey,
    });
    expect(rows).toContainEqual({
      id: replaced,
      status: "active",
      textKey: second.textKey,
    });
    // That copy can land until the first lease ends, so it is not due yet.
    expect(await cleanUp(10)).toEqual({ claimed: 0, cleaned: 0 });
  });

  test("a stopped writer's decision is free once its lease has ended", async () => {
    const abandoned = intentRow(objectsOf(DECISION_ID, "První znění."), {
      leaseExpiresAt: LONG_AGO,
    });
    await db.insert(caseLawCorpusUploadIntents).values(abandoned);

    const second = objectsOf(DECISION_ID, "Druhé znění.");
    const taken = reservedId(await reserve(second));

    expect(
      (await reservations()).filter(({ status }) => status === "active"),
    ).toEqual([{ id: taken, status: "active", textKey: second.textKey }]);
  });

  test("the database refuses a decision's second active reservation, whoever writes it", async () => {
    await db
      .insert(caseLawCorpusUploadIntents)
      .values(intentRow(objectsOf(DECISION_ID, "První znění.")));
    const second = intentRow(objectsOf(DECISION_ID, "Druhé znění."));

    const refused = await rejectionOf(
      db.insert(caseLawCorpusUploadIntents).values(second),
    );
    expect(refused).toMatchObject({ cause: { code: "23505" } });
    await db.insert(caseLawCorpusUploadIntents).values({
      ...second,
      status: "cleanup",
      nextCleanupAt: LONG_AGO,
    });
    expect(await reservations()).toHaveLength(2);
  });
});

describe("moving a decision to its uploaded copy", () => {
  type Settle = Parameters<typeof settleReservedCaseLawCorpusUpload>[0];

  const reserved = async (overrides: Partial<IntentRow> = {}) => {
    const written = packMembers();
    const row = intentRow(written, { packKey: PACK_KEY, ...overrides });
    await db.insert(caseLawCorpusUploadIntents).values(row);
    return { intentId: row.id, written };
  };

  const repoint: Settle["apply"] = async ({ tx, written }) => {
    await tx
      .update(caseLawDecisions)
      .set({
        textS3Key: written?.textKey ?? null,
        normalizedS3Key: written?.sectionsKey ?? null,
        astS3Key: written?.astKey ?? null,
      })
      .where(eq(caseLawDecisions.id, DECISION_ID));
    return { type: "applied" };
  };

  const settle = async (
    { intentId, written }: Awaited<ReturnType<typeof reserved>>,
    steps: Partial<Pick<Settle, "apply" | "preflight">> = {},
  ) =>
    await settleReservedCaseLawCorpusUpload({
      apply: repoint,
      decisionId: DECISION_ID,
      intentId,
      preflight: async () => await Promise.resolve(true),
      scopedDb,
      written,
      ...steps,
    });

  const packRefs = async () =>
    await db
      .select({
        kind: caseLawCorpusPackRefs.kind,
        packKey: caseLawCorpusPackRefs.packKey,
        location: caseLawCorpusPackRefs.location,
      })
      .from(caseLawCorpusPackRefs)
      .orderBy(asc(caseLawCorpusPackRefs.kind));

  const NO_COPY = { text: null, sections: null, ast: null };

  test("the row, the pack's references and the end of the reservation land together", async () => {
    const upload = await reserved();
    const { astKey, sectionsKey, textKey } = upload.written;

    expect(await settle(upload)).toEqual({ type: "applied" });

    expect(await storedPointers()).toEqual({
      text: textKey,
      sections: sectionsKey,
      ast: astKey,
    });
    expect(await packRefs()).toEqual([
      { kind: "ast", packKey: PACK_KEY, location: astKey },
      { kind: "sections", packKey: PACK_KEY, location: sectionsKey },
      { kind: "text", packKey: PACK_KEY, location: textKey },
    ]);
    expect(await reservations()).toEqual([]);
  });

  test("a move that fails part way leaves the row and its reservation as they were", async () => {
    const upload = await reserved();
    const failure = new TypeError("the row changed");

    const rejection = await rejectionOf(
      settle(upload, {
        apply: async (args) => {
          await repoint(args);
          throw failure;
        },
      }),
    );

    expect(rejection).toBe(failure);
    expect(await storedPointers()).toEqual(NO_COPY);
    expect(await packRefs()).toEqual([]);
    expect(await reservations()).toEqual([
      {
        id: upload.intentId,
        status: "active",
        textKey: upload.written.textKey,
      },
    ]);
  });

  test("the caller's last check runs with the decision and the reservation already locked", async () => {
    const upload = await reserved();
    // A row this transaction locked carries its id as `xmax`.
    const locked = (table: PgTable) =>
      sql<boolean>`${table}.xmax::text = pg_current_xact_id()::xid::text`;
    const seen: unknown[] = [];

    await settle(upload, {
      preflight: async (tx) => {
        seen.push(
          await tx
            .select({ locked: locked(caseLawDecisions) })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, DECISION_ID)),
          await tx
            .select({ locked: locked(caseLawCorpusUploadIntents) })
            .from(caseLawCorpusUploadIntents)
            .where(eq(caseLawCorpusUploadIntents.id, upload.intentId)),
        );
        return true;
      },
    });

    expect(seen).toEqual([[{ locked: true }], [{ locked: true }]]);
  });

  const refusals: {
    name: string;
    arrange?: () => Promise<unknown>;
    reservation?: Partial<IntentRow>;
    steps?: Partial<Pick<Settle, "preflight" | "apply">>;
    outcome: Awaited<ReturnType<typeof settle>>["type"];
  }[] = [
    {
      name: "the caller's last check says no",
      steps: { preflight: async () => await Promise.resolve(false) },
      outcome: "superseded",
    },
    {
      name: "the row moved on to a newer text",
      steps: {
        apply: async () => await Promise.resolve({ type: "superseded" }),
      },
      outcome: "superseded",
    },
    {
      name: "the decision was redacted during the upload",
      arrange: async () =>
        await db
          .update(caseLawDecisions)
          .set({ redactedAt: LONG_AGO })
          .where(eq(caseLawDecisions.id, DECISION_ID)),
      outcome: "redacted-or-missing",
    },
    {
      name: "cleanup already took the reservation",
      reservation: { status: "cleanup", nextCleanupAt: LONG_AGO },
      outcome: "intent-reclaimed",
    },
  ];
  test.each(refusals)(
    "nothing is stored and the copy goes to cleanup when $name",
    async ({ arrange, outcome, reservation, steps }) => {
      const upload = await reserved(reservation);
      await arrange?.();

      expect(await settle(upload, steps)).toEqual({ type: outcome });

      expect(await storedPointers()).toEqual(NO_COPY);
      expect(await packRefs()).toEqual([]);
      expect((await reservations()).map(({ status }) => status)).toEqual([
        "cleanup",
      ]);
      expect(await cleanUp(10)).toEqual({ claimed: 1, cleaned: 1 });
      // The removal is on record; sending it is `corpus-address-holds.db.test.ts`.
      expect(
        await db
          .select({ address: corpusAddressHolds.address })
          .from(corpusAddressHolds),
      ).toEqual([{ address: PACK_KEY }]);
    },
  );
});

// A settlement records its pack reference and drops its reservation in one
// commit. Asked one after the other, the two could each be read on the wrong
// side of it, and the pack deleted under a row that uses it.
describe("whether a pack is in use is one question, so one snapshot", () => {
  const asks: { name: string; ask: (over: ScopedDb) => Promise<unknown> }[] = [
    {
      name: "a removal asking about one address",
      ask: async (over) =>
        await over(async (tx) => await isCorpusObjectInUseTx(tx, PACK_KEY)),
    },
    {
      name: "cleanup asking about the packs it claimed",
      ask: async (over) => await cleanUp(10, over),
    },
  ];
  test.each(asks)("$name", async ({ ask }) => {
    await db.insert(caseLawCorpusUploadIntents).values(
      intentRow(packMembers(), {
        packKey: PACK_KEY,
        status: "cleanup",
        nextCleanupAt: LONG_AGO,
      }),
    );
    const statements: string[] = [];
    await ask(
      transactionScopedDb(
        drizzle({
          client,
          logger: {
            logQuery: (statement) => {
              statements.push(statement);
            },
          },
        }),
      ),
    );

    const reads = statements.filter((statement) =>
      statement.includes('"case_law_corpus_pack_refs"'),
    );
    expect(reads).toHaveLength(1);
    expect(reads.at(0)).toContain('from "case_law_corpus_upload_intents"');
  });
});

test("a decision redacted while it is being indexed leaves no text in search", async () => {
  await db
    .update(caseLawDecisions)
    .set({ fulltext: "Rozsudek." })
    .where(eq(caseLawDecisions.id, DECISION_ID));
  const simple = { regconfig: "simple", useUnaccent: false } as const;
  const indexedTexts = async () =>
    (
      await db
        .select({ text: caseLawSearchDocuments.searchableText })
        .from(caseLawSearchDocuments)
    ).map(({ text }) => text);
  (
    await indexDecision(DECISION_ID, scopedDb, {
      resolveConfig: async () => await Promise.resolve(simple),
    })
  ).unwrap();
  expect(await indexedTexts()).toEqual([expect.stringContaining("Rozsudek.")]);

  (
    await indexDecision(DECISION_ID, scopedDb, {
      // The text is in hand here, and not yet written.
      resolveConfig: async () => {
        await db
          .update(caseLawDecisions)
          .set({ redactedAt: LONG_AGO, fulltext: null })
          .where(eq(caseLawDecisions.id, DECISION_ID));
        return simple;
      },
    })
  ).unwrap();
  expect(await indexedTexts()).toEqual([]);
});

test("the backfill erases a redacted decision's restored text everywhere, and its stored copies", async () => {
  const stored = objectsOf(DECISION_ID, "Rozsudek.");
  const uploading = objectsOf(DECISION_ID, "Nové znění.");
  await db
    .update(caseLawDecisions)
    .set({
      fulltext: "Rozsudek.",
      contentHash: stored.contentHash,
      textS3Key: stored.textKey,
      normalizedS3Key: stored.sectionsKey,
      astS3Key: stored.astKey,
    })
    .where(eq(caseLawDecisions.id, DECISION_ID));
  await db.insert(caseLawSearchDocuments).values({
    decisionId: DECISION_ID,
    searchableText: "Rozsudek.",
  });
  await db.insert(caseLawCorpusUploadIntents).values(intentRow(uploading));
  await db.insert(caseLawIndexJobs).values({
    decisionId: DECISION_ID,
    generation: "case_law_v1",
    operation: "redact",
    status: "succeeded",
  });
  const jobId = "test.upload-intents.redaction-tombstones";
  await db.insert(schedulerJobs).values({
    id: jobId,
    description: "redaction backfill",
    ...heldSchedulerLease("upload-intents-lease"),
    nextRunAt: LONG_AGO,
    schedule: { type: "interval", everyMs: 60_000 },
    task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
  });
  const readJob = async () =>
    (
      await db.select().from(schedulerJobs).where(eq(schedulerJobs.id, jobId))
    ).at(0) ?? panic("The job was inserted above");
  const runBackfill = async () => {
    const job = await readJob();
    const outcome = await backfillCaseLawRedactionTombstones(
      asTestRaw<SchedulerTaskContext>({
        db,
        job,
        payload: job.payload,
        dueAt: DueSlot.of(job),
        runId: createSafeId<"schedulerJobRun">(),
        scheduleContinuation: () => undefined,
        signal: new AbortController().signal,
        logger,
      }),
    );
    outcome.unwrap();
  };

  await runBackfill();

  expect(
    await db
      .select({
        fulltext: caseLawDecisions.fulltext,
        hash: caseLawDecisions.contentHash,
        redacted: sql<boolean>`${caseLawDecisions.redactedAt} IS NOT NULL`,
      })
      .from(caseLawDecisions),
  ).toEqual([{ fulltext: null, hash: null, redacted: true }]);
  expect(await storedPointers()).toEqual({
    text: null,
    sections: null,
    ast: null,
  });
  expect(await db.select().from(caseLawSearchDocuments)).toEqual([]);
  // The upload in flight can no longer settle, and what the row pointed at is
  // cleanup's to delete.
  expect((await reservations()).map(({ status }) => status)).toEqual([
    "cleanup",
    "cleanup",
  ]);
  await cleanUp(10);
  expect(deletedKeys()).toEqual(expect.arrayContaining(keysOf(stored)));
  expect(await readJob()).toMatchObject({
    enabled: true,
    payload: { cursor: DECISION_ID },
  });

  // The next run finds nothing after it and ends the job.
  await runBackfill();
  expect(await readJob()).toMatchObject({ enabled: false });
});
