import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import {
  CASE_LAW_REPLAY_SCOPE,
  selectReplayPage,
  selectScopeEnd,
} from "@/api/handlers/case-law/ingestion/replay";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { decisionTextShown } from "@/api/lib/case-law/decision-text-availability";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { processDecision, processStoredDecision } from "./decision";
import type { CaseLawCorpusDependencies } from "./dependencies";
import { PROCESS_DECISION_STATUS } from "./outcomes";
import { DECISION_REFRESH } from "./types";

/**
 * A withdrawal ends only through the end its own owner builds
 * (`OwnWithdrawalEnd`). A document from the publisher is stored on the
 * withdrawn row and not served; an observation without a document, and any
 * input rebuilt from bytes stored earlier, write no text.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
const sourceId = createSafeId<"caseLawSource">();
const WITHDRAWN_AT = new Date("2026-01-03T00:00:00Z");
const FIRST_TEXT = "První znění rozhodnutí.";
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
    caseNumber: `7 As ${documentId}/2026`,
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    fulltext,
    rawHash: fulltext || "empty",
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

const observedAtOf = (observationOrder: bigint) =>
  new Date(`2026-01-0${String(observationOrder)}T00:00:00Z`);

const observe = async (
  documentId: string,
  fulltext: string,
  observationOrder: bigint,
  refresh: (typeof DECISION_REFRESH)[keyof typeof DECISION_REFRESH] = DECISION_REFRESH.ALWAYS,
) => {
  const result = (
    await processDecision({
      input: input(documentId, fulltext),
      sourceId,
      scopedDb,
      observedAt: observedAtOf(observationOrder),
      observationOrder,
      refresh,
      corpus,
    })
  ).unwrap();
  expect(result.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
};

const rowOf = async (documentId: string) =>
  (
    await db
      .select({
        id: caseLawDecisions.id,
        fulltext: caseLawDecisions.fulltext,
        sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        redactedAt: caseLawDecisions.redactedAt,
        textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId))
  ).at(0) ?? panicMissing(documentId);

const panicMissing = (documentId: string): never => {
  throw new TypeError(`fixture row ${documentId} is missing`);
};

/** The row as a finished withdrawal leaves it: no text, its raw kept. */
const withdraw = async (documentId: string) => {
  await db
    .update(caseLawDecisions)
    .set({
      textWithdrawnAt: WITHDRAWN_AT,
      fulltext: "",
      sourceRawS3Key: `case-law/raw/${sourceId}/${documentId}`,
    })
    .where(eq(caseLawDecisions.sourceDocumentId, documentId));
};

const replayIds = async (): Promise<SafeId<"caseLawDecision">[]> => {
  const until = await selectScopeEnd({
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
  });
  if (until === null) {
    return [];
  }
  const page = await selectReplayPage({
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    after: null,
    until,
    limit: 50,
  });
  return page.map((row) => row.id);
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(asTestRaw(tx)));
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "document-withdrawal-end-test",
    name: "Document withdrawal end test",
  });
});

afterAll(async () => {
  await client.close();
});

test("a publisher document onto a withdrawn row is stored and keeps it withdrawn", async () => {
  await observe("withdrawal-end-1", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-1");

  await observe("withdrawal-end-1", "Nové znění rozhodnutí.", 2n);

  const row = await rowOf("withdrawal-end-1");
  expect(row.textWithdrawnAt).toEqual(WITHDRAWN_AT);
  expect(row.fulltext).toBe("Nové znění rozhodnutí.");
  expect(decisionTextShown(row)).toBe(false);
});

test("an unchanged publisher document keeps the withdrawal", async () => {
  await observe(
    "withdrawal-end-5",
    FIRST_TEXT,
    1n,
    DECISION_REFRESH.WHEN_SOURCE_CHANGED,
  );
  await withdraw("withdrawal-end-5");

  // The same document again: its publisher hash matches the stored one.
  await observe(
    "withdrawal-end-5",
    FIRST_TEXT,
    2n,
    DECISION_REFRESH.WHEN_SOURCE_CHANGED,
  );

  const row = await rowOf("withdrawal-end-5");
  expect(row.textWithdrawnAt).toEqual(WITHDRAWN_AT);
  expect(decisionTextShown(row)).toBe(false);
});

test("an observation without a document leaves the withdrawal in force", async () => {
  await observe("withdrawal-end-2", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-2");

  await observe("withdrawal-end-2", "", 2n);

  expect((await rowOf("withdrawal-end-2")).textWithdrawnAt).toEqual(
    WITHDRAWN_AT,
  );
});

test("replay of a withdrawn row keeps it withdrawn and writes no text", async () => {
  await observe("withdrawal-end-3", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-3");
  const withdrawn = await rowOf("withdrawal-end-3");

  const result = (
    await processStoredDecision({
      input: input("withdrawal-end-3", FIRST_TEXT),
      sourceId,
      scopedDb,
      decisionId: withdrawn.id,
      sourceRawS3Key: withdrawn.sourceRawS3Key ?? panicMissing("raw key"),
      observedAt: observedAtOf(2n),
      observationOrder: 2n,
      corpus,
    })
  ).unwrap();

  expect(result.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const after = await rowOf("withdrawal-end-3");
  expect(after.fulltext).toBe("");
  expect(after.textWithdrawnAt).toEqual(WITHDRAWN_AT);
});

test("replay does not visit a withdrawn row", async () => {
  await observe("withdrawal-end-4", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-4");
  await observe("withdrawal-end-6", FIRST_TEXT, 1n);
  await db
    .update(caseLawDecisions)
    .set({ sourceRawS3Key: `case-law/raw/${sourceId}/withdrawal-end-6` })
    .where(eq(caseLawDecisions.sourceDocumentId, "withdrawal-end-6"));

  const visited = await replayIds();

  expect(visited).toContain((await rowOf("withdrawal-end-6")).id);
  expect(visited).not.toContain((await rowOf("withdrawal-end-4")).id);
});
