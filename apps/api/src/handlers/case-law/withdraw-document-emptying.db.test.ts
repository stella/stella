import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSources,
  corpusAddressHolds,
  relations,
} from "@/api/db/schema";
import { settleCaseLawCorpusMirrorTx } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import type { DocumentRemoval } from "@/api/handlers/case-law/withdraw-document";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { readCaseLawVisibilityRevisionTx } from "@/api/lib/case-law/visibility-revision";
import type { sendRecordedCorpusDeletes } from "@/api/lib/legal-search/corpus-address-holds";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import {
  interruptedScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The withdrawal empties a row only as its first step read it: the same
 * withdrawal and the same corpus pointers. A write that lands between the
 * mark and the emptying is never emptied unread (`superseded`), and a corpus
 * settlement never lands on a marked row. The objects the row named are held
 * by the commit that empties it, and deleted only after it.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
const sourceId = createSafeId<"caseLawSource">();
const FIRST_TEXT = "První znění rozhodnutí.";
const LATER_TEXT = "Pozdější znění rozhodnutí.";
const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("inline test must not transfer");
    },
  },
} satisfies CaseLawCorpusDependencies;

const input = (documentId: string, fulltext: string) =>
  plainTextIngestionResult({
    sourceDocumentId: documentId,
    caseNumber: `8 As ${documentId}/2026`,
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    fulltext,
    rawHash: fulltext,
    documentAst: {
      version: 1,
      source: { system: "test", documentId, webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [],
    },
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  });

const observe = async (
  documentId: string,
  fulltext: string,
  observationOrder: bigint,
) => {
  (
    await processDecision({
      input: input(documentId, fulltext),
      sourceId,
      scopedDb,
      observedAt: new Date(`2026-02-0${String(observationOrder)}T00:00:00Z`),
      observationOrder,
      refresh: DECISION_REFRESH.ALWAYS,
      corpus,
    })
  ).unwrap();
};

const rowOf = async (documentId: string) => {
  const row = (
    await db
      .select({
        id: caseLawDecisions.id,
        fulltext: caseLawDecisions.fulltext,
        textS3Key: caseLawDecisions.textS3Key,
        textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
        sourceHash: caseLawDecisions.sourceHash,
        sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
        corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId))
  ).at(0);
  if (row === undefined) {
    throw new TypeError(`fixture row ${documentId} is missing`);
  }
  return row;
};

const textObjectKey = (
  documentId: SafeId<"caseLawDecision">,
  content: string,
): string =>
  corpusKeys({
    documentId,
    jurisdiction: "CZE",
    contentHash: sha256Hex(content),
  }).textKey;

/** A stored row naming one standalone corpus object. */
const storedWithObject = async (documentId: string) => {
  await observe(documentId, FIRST_TEXT, 1n);
  const { id } = await rowOf(documentId);
  const key = textObjectKey(id, FIRST_TEXT);
  await db
    .update(caseLawDecisions)
    .set({ textS3Key: key })
    .where(eq(caseLawDecisions.id, id));
  return { id, key };
};

const heldAddresses = async (): Promise<string[]> =>
  (
    await db
      .select({ address: corpusAddressHolds.address })
      .from(corpusAddressHolds)
  ).map(({ address }) => address);

/** The objects of this decision the scheduled cleanup has to remove. */
const queuedCleanups = async (
  decisionId: SafeId<"caseLawDecision">,
): Promise<string[]> => {
  const rows = await db
    .select({
      textKey: caseLawCorpusUploadIntents.textS3Key,
      sectionsKey: caseLawCorpusUploadIntents.normalizedS3Key,
      astKey: caseLawCorpusUploadIntents.astS3Key,
    })
    .from(caseLawCorpusUploadIntents)
    .where(
      and(
        eq(caseLawCorpusUploadIntents.decisionId, decisionId),
        eq(
          caseLawCorpusUploadIntents.status,
          CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
        ),
      ),
    );
  return [
    ...new Set(
      rows.flatMap(({ textKey, sectionsKey, astKey }) => [
        textKey,
        sectionsKey,
        astKey,
      ]),
    ),
  ];
};

type WithdrawWithOptions = {
  /** What another writer commits between the mark and the emptying. */
  between?: () => Promise<void>;
  removal?: DocumentRemoval;
  sendDeletes?: typeof sendRecordedCorpusDeletes;
};

/** The withdrawal's outcome, and the objects it asked the store to delete. */
const withdrawWith = async (
  decisionId: SafeId<"caseLawDecision">,
  {
    between = async () => await Promise.resolve(),
    removal = DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
    sendDeletes = async () => await Promise.resolve([]),
  }: WithdrawWithOptions = {},
) => {
  const sent: string[] = [];
  const outcome = await withdrawCaseLawDecisionDocument({
    decisionId,
    removal,
    reason: "Fixture document state changed",
    scopedDb: interruptedScopedDb(scopedDb, { nth: 2, between }),
    sendDeletes: async (options) => {
      sent.push(...options.addresses);
      return await sendDeletes(options);
    },
  });
  return { outcome: outcome.unwrap(), sent };
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "withdrawal-emptying-test",
    name: "Withdrawal emptying test",
  });
});

beforeEach(async () => {
  await db.delete(corpusAddressHolds).where(sql`true`);
});

afterAll(async () => {
  await client.close();
});

test("a publisher document written between the mark and the emptying is kept and stays withdrawn", async () => {
  const stored = await storedWithObject("emptying-1");

  const withdrawal = await withdrawWith(stored.id, {
    between: async () => {
      await observe("emptying-1", LATER_TEXT, 2n);
    },
  });

  expect(withdrawal).toEqual({ outcome: { type: "superseded" }, sent: [] });
  const row = await rowOf("emptying-1");
  // Its document stays on the row, not served: only the withdrawal's owner
  // ends it.
  expect(row.textWithdrawnAt).not.toBeNull();
  expect(row.fulltext).toBe(LATER_TEXT);
  // The row let go of the withdrawn copy, so the next attempt cannot know of
  // it: the write that moved the pointer left it to the cleanup.
  expect(await queuedCleanups(stored.id)).toEqual([stored.key]);
  expect(await withdrawWith(stored.id)).toEqual({
    outcome: { type: "withdrawn" },
    sent: [],
  });
  expect(await queuedCleanups(stored.id)).toEqual([stored.key]);
});

test("a write onto a row that is not withdrawn leaves its stored copy alone", async () => {
  const stored = await storedWithObject("emptying-8");

  await observe("emptying-8", LATER_TEXT, 2n);

  expect((await rowOf("emptying-8")).textS3Key).toBeNull();
  expect(await queuedCleanups(stored.id)).toEqual([]);
});

test("corpus pointers moved between the mark and the emptying are kept", async () => {
  const stored = await storedWithObject("emptying-2");
  const moved = textObjectKey(stored.id, LATER_TEXT);
  const revision = BigInt(await scopedDb(readCaseLawVisibilityRevisionTx));

  const withdrawal = await withdrawWith(stored.id, {
    between: async () => {
      expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
        (revision + 1n).toString(),
      );
      const refused = await rejectionOf(
        db
          .update(caseLawDecisions)
          .set({ textS3Key: moved })
          .where(eq(caseLawDecisions.id, stored.id)),
      );
      expect(Bun.inspect(refused)).toContain(
        "Cannot write corpus object addresses onto a withdrawn case-law decision",
      );
      // A corpus pointer can only move after the withdrawal ends, then a later
      // withdrawal marks the row again.
      await db
        .update(caseLawDecisions)
        .set({ textWithdrawnAt: null, textS3Key: moved })
        .where(eq(caseLawDecisions.id, stored.id));
      await db
        .update(caseLawDecisions)
        .set({ textWithdrawnAt: new Date("2026-12-25T12:00:00.000Z") })
        .where(eq(caseLawDecisions.id, stored.id));
    },
  });

  expect(withdrawal).toEqual({ outcome: { type: "superseded" }, sent: [] });
  const row = await rowOf("emptying-2");
  // Still withdrawn by the mark, and still naming the object this attempt
  // did not give up, for the next attempt.
  expect(row.textWithdrawnAt).not.toBeNull();
  expect(row.textS3Key).toBe(moved);
  expect(row.fulltext).toBe(FIRST_TEXT);
  const afterRemark = await scopedDb(readCaseLawVisibilityRevisionTx);
  expect(afterRemark).toBe((revision + 3n).toString());
  expect(
    await withdrawWith(stored.id, {
      between: async () => {
        expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
          afterRemark,
        );
      },
    }),
  ).toEqual({ outcome: { type: "withdrawn" }, sent: [moved] });
  expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(afterRemark);
});

test("the row is emptied and its object held before the delete is sent", async () => {
  const stored = await storedWithObject("emptying-3");
  const seen: unknown[] = [];

  const withdrawal = await withdrawWith(stored.id, {
    sendDeletes: async () => {
      const { textS3Key } = await rowOf("emptying-3");
      seen.push({ textS3Key, held: await heldAddresses() });
      return [];
    },
  });

  expect(withdrawal).toEqual({
    outcome: { type: "withdrawn" },
    sent: [stored.key],
  });
  expect(seen).toEqual([{ textS3Key: null, held: [stored.key] }]);
  const row = await rowOf("emptying-3");
  expect(row.textWithdrawnAt).not.toBeNull();
  expect(row.textS3Key).toBeNull();
});

test("a withdrawal that ended before the emptying keeps the row and its object", async () => {
  const stored = await storedWithObject("emptying-6");

  const withdrawal = await withdrawWith(stored.id, {
    between: async () => {
      await db
        .update(caseLawDecisions)
        .set({ textWithdrawnAt: null })
        .where(eq(caseLawDecisions.id, stored.id));
    },
  });

  expect(withdrawal).toEqual({ outcome: { type: "superseded" }, sent: [] });
  expect((await rowOf("emptying-6")).textS3Key).toBe(stored.key);
  expect(await heldAddresses()).toEqual([]);
});

test.each([
  DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT,
  DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
])(
  "%s: a delete that fails leaves no row naming the object, and its hold stands",
  async (removal) => {
    const documentId = `emptying-failed-${removal}`;
    const stored = await storedWithObject(documentId);

    const withdrawal = await withdrawWith(stored.id, {
      removal,
      sendDeletes: async ({ addresses }) =>
        await Promise.resolve(
          addresses.map((address) => ({
            address,
            sent: Result.err(new TypeError("synthetic store failure")),
          })),
        ),
    });

    expect(withdrawal.outcome).toEqual({ type: "withdrawn" });
    expect(await rowOf(documentId)).toMatchObject({
      fulltext: null,
      textS3Key: null,
    });
    expect(await heldAddresses()).toEqual([stored.key]);
  },
);

test("an object no hold can take stops the withdrawal at its mark", async () => {
  const stored = await storedWithObject("emptying-7");
  const foreign = "synthetic-corpus/emptying-7/text";
  await db
    .update(caseLawDecisions)
    .set({ textS3Key: foreign })
    .where(eq(caseLawDecisions.id, stored.id));

  const { outcome, sent } = await withdrawWith(stored.id);

  expect(outcome.type).toBe("corpus-objects-remain");
  expect(sent).toEqual([]);
  const row = await rowOf("emptying-7");
  expect(row.textWithdrawnAt).not.toBeNull();
  expect(row.textS3Key).toBe(foreign);
});

test("a corpus settlement does not land on a withdrawn row", async () => {
  const settle = async (documentId: string) => {
    const row = await rowOf(documentId);
    return await scopedDb(
      async (tx) =>
        await settleCaseLawCorpusMirrorTx({
          decisionId: row.id,
          sourceId,
          persistedSourceHash: row.sourceHash,
          observationOrder: row.sourceObservationOrder ?? 0n,
          mirrorCarriesDocument: true,
          mode: "off",
          written: null,
          fulltextBytes: fulltextBytesOf(FIRST_TEXT),
          tx,
        }),
    );
  };
  // Two rows pending the same settlement; only one is marked withdrawn.
  for (const documentId of ["emptying-4", "emptying-5"]) {
    await observe(documentId, FIRST_TEXT, 1n);
    await db
      .update(caseLawDecisions)
      .set({ corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING })
      .where(eq(caseLawDecisions.sourceDocumentId, documentId));
  }
  await db
    .update(caseLawDecisions)
    .set({ textWithdrawnAt: new Date("2026-02-05T00:00:00Z") })
    .where(eq(caseLawDecisions.sourceDocumentId, "emptying-4"));

  expect(await settle("emptying-4")).toBe(false);
  expect(await settle("emptying-5")).toBe(true);
  expect((await rowOf("emptying-4")).corpusMirrorStatus).toBe(
    CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
  );
});
