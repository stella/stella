import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  relations,
} from "@/api/db/schema";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import { TEST_PUBLISHER_READ } from "@/api/tests/helpers/publisher-read-evidence";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const sourceId = createSafeId<"caseLawSource">();

/** Every pack the batches of this test handed to the transfer. */
const transferred: EncodedPack[] = [];

const corpus = {
  mode: "canonical",
  transfer: {
    layout: "packs",
    putPacks: async ({ packs }) => {
      transferred.push(...packs);
      return await Promise.resolve(Result.ok(undefined));
    },
  },
} satisfies CaseLawCorpusDependencies;

const input = (court: string, rawHash: string): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: "4 As 3/2008",
    // The publisher's id keeps a refresh that restates the court on its
    // decision; a document-less identity would read it as a sibling.
    sourceDocumentId: "nss-4-as-3-2008",
    court,
    country: "CZE",
    language: "cs",
    decisionDate: "2008-12-18",
    decisionType: "rozsudek",
    fulltext: "Nejvyšší správní soud rozhodl v právní věci žalobkyně.",
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash,
    documentAst: {},
  });

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(asTestRaw(tx)));

  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "projection-ingestion-test",
    name: "Projection ingestion test",
  });
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: "case_law_v5",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
});

afterAll(async () => {
  await client.close();
});

test("a settled case-law write advances desired state and dedup replay repairs to a fixed point", async () => {
  (
    await processDecision({
      publisherRead: TEST_PUBLISHER_READ,
      input: input("Nejvyšší správní soud", "publisher-v1"),
      observationOrder: 1n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-08-31T12:00:00.000Z"),
      corpus,
    })
  ).unwrap();
  const decision = (
    await db
      .select({ id: caseLawDecisions.id, textKey: caseLawDecisions.textS3Key })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          eq(caseLawDecisions.caseNumber, "4 As 3/2008"),
        ),
      )
  ).at(0);
  if (decision === undefined) {
    throw new Error("expected stored case-law decision");
  }
  // What "settled" means under canonical storage: the row addresses a member
  // of the pack the batch transferred, not a key of its own.
  expect(transferred).toHaveLength(1);
  expect(parseCorpusLocation(decision.textKey ?? "")).toMatchObject({
    type: "packed",
    packKey: transferred.at(0)?.packKey,
  });
  const initialState = (
    await db
      .select({
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, decision.id))
  ).at(0);

  const refreshed = input("Ústavní soud", "publisher-v2");
  (
    await processDecision({
      publisherRead: TEST_PUBLISHER_READ,
      input: refreshed,
      observationOrder: 2n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-08-31T12:00:01.000Z"),
      corpus,
    })
  ).unwrap();
  const refreshedState = (
    await db
      .select({
        epoch: corpusIndexProjectionStates.desiredEpoch,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, decision.id))
  ).at(0);

  (
    await processDecision({
      publisherRead: TEST_PUBLISHER_READ,
      input: refreshed,
      observationOrder: 3n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-08-31T12:00:02.000Z"),
      corpus,
    })
  ).unwrap();
  const replay = (
    await db
      .select({
        court: caseLawDecisions.court,
        epoch: caseLawDecisions.projectionEpoch,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decision.id))
  ).at(0);

  expect(initialState?.epoch).toBe(1n);
  expect(initialState?.fingerprint).not.toBeNull();
  expect(refreshedState?.epoch).toBe(2n);
  expect(refreshedState?.fingerprint).not.toBe(initialState?.fingerprint);
  expect(replay).toEqual({ court: "Ústavní soud", epoch: 2n });
});
