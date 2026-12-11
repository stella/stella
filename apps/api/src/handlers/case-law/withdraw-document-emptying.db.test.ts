import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawSources,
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
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { readCaseLawVisibilityRevisionTx } from "@/api/lib/case-law/visibility-revision";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import { deleteCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The withdrawal empties a row only as its first step read it: the same
 * withdrawal and the same corpus pointers. A write that lands between the
 * mark and the emptying is never emptied unread (`superseded`), and a corpus
 * settlement never lands on a marked row.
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

/** A stored row naming one standalone corpus object. */
const storedWithObject = async (documentId: string) => {
  await observe(documentId, FIRST_TEXT, 1n);
  await db
    .update(caseLawDecisions)
    .set({ textS3Key: `synthetic-corpus/${documentId}/text` })
    .where(eq(caseLawDecisions.sourceDocumentId, documentId));
  return await rowOf(documentId);
};

/** A withdrawal whose object deletion runs `between` first. */
const withdrawWith = async (
  decisionId: Awaited<ReturnType<typeof rowOf>>["id"],
  between: () => Promise<void>,
) =>
  (
    await withdrawCaseLawDecisionDocument({
      decisionId,
      removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
      reason: "Fixture document state changed",
      scopedDb,
      deleteCorpus: async (keys, options) => {
        await between();
        return await deleteCorpusDocument(keys, {
          ...options,
          deleteObject: async () => {
            await Promise.resolve();
          },
        });
      },
    })
  ).unwrap();

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(asTestRaw(tx)));
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "withdrawal-emptying-test",
    name: "Withdrawal emptying test",
  });
});

afterAll(async () => {
  await client.close();
});

test("a publisher document written between the mark and the emptying is kept and stays withdrawn", async () => {
  const stored = await storedWithObject("emptying-1");

  const outcome = await withdrawWith(stored.id, async () => {
    await observe("emptying-1", LATER_TEXT, 2n);
  });

  expect(outcome).toEqual({ type: "superseded" });
  const row = await rowOf("emptying-1");
  // Its document stays on the row, not served: only the withdrawal's owner
  // ends it.
  expect(row.textWithdrawnAt).not.toBeNull();
  expect(row.fulltext).toBe(LATER_TEXT);
});

test("corpus pointers moved between the mark and the emptying are kept", async () => {
  const stored = await storedWithObject("emptying-2");
  const moved = "synthetic-corpus/emptying-2/moved";
  const revision = BigInt(await scopedDb(readCaseLawVisibilityRevisionTx));

  const outcome = await withdrawWith(stored.id, async () => {
    expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
      (revision + 1n).toString(),
    );
    await db
      .update(caseLawDecisions)
      .set({ textS3Key: moved })
      .where(eq(caseLawDecisions.id, stored.id));
  });

  expect(outcome).toEqual({ type: "superseded" });
  const row = await rowOf("emptying-2");
  // Still withdrawn by the mark, and still naming the object this attempt
  // did not delete, for the next attempt to delete.
  expect(row.textWithdrawnAt).not.toBeNull();
  expect(row.textS3Key).toBe(moved);
  expect(row.fulltext).toBe(FIRST_TEXT);
  expect(
    await withdrawWith(stored.id, async () => {
      expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
        (revision + 1n).toString(),
      );
    }),
  ).toEqual({ type: "withdrawn" });
  expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
    (revision + 1n).toString(),
  );
});

test("a withdrawal with nothing between its steps empties the row", async () => {
  const stored = await storedWithObject("emptying-3");

  const outcome = await withdrawWith(stored.id, async () => {
    await Promise.resolve();
  });

  expect(outcome).toEqual({ type: "withdrawn" });
  const row = await rowOf("emptying-3");
  expect(row.textWithdrawnAt).not.toBeNull();
  expect(row.textS3Key).toBeNull();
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
