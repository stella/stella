import { panic } from "better-result";
import { expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import { processRecoveredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { createSafeId } from "@/api/lib/branded-types";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { runQuarantineReplay } from "@/api/scripts/eu-ecj-maintenance/quarantine";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import listing from "./__fixtures__/cellar-listing.json";

const publisher = createTestFetch();
const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    putPacks: () => panic("The fixture must not transfer corpus packs"),
  },
} satisfies CaseLawCorpusDependencies;

const readFixture = async () => {
  const file = Bun.file(
    new URL("__fixtures__/cellar-item.html.gz", import.meta.url),
  );
  const document = new TextDecoder().decode(Bun.gunzipSync(await file.bytes()));
  return encodeSourceRawEnvelope({
    listing: JSON.stringify(listing.results.bindings[0]),
    document,
  });
};

// timeout: Applies the case-law schema and exercises both recovery branches in a local database.
test("stored replay promotes only the reviewed quarantine and refuses an observation changed before commit", async () => {
  const client = await createTestPglite();
  const fetch = mock(async () => {
    throw new Error("Stored replay must not contact the publisher");
  });
  publisher.set(asFetchMock(fetch));
  try {
    const db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
    const scopedDb: ScopedDb = async (work) =>
      await db.transaction(async (tx) => await work(asTestRaw(tx)));
    const sourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    const excludedId = createSafeId<"caseLawDecision">();
    const celex = "62021CJ0128";
    const identity = `${celex}:en`;
    const caseNumber = `plaintext-quarantine:${"a".repeat(64)}`;
    const marker = { _stellaPartialObservation: { isListingOnly: true } };
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      name: "Recorded EU source",
    });
    await db.insert(caseLawDecisions).values([
      {
        id: decisionId,
        sourceId,
        sourceDocumentId: identity,
        caseNumber,
        court: "",
        country: "EU",
        language: "en",
        decisionDate: "2024-01-18",
        metadata: marker,
        sourceRaw: await readFixture(),
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      },
      {
        id: excludedId,
        sourceId,
        sourceDocumentId: `${celex}:fr`,
        caseNumber: "C-128/21",
        court: "Court of Justice",
        country: "EU",
        language: "fr",
      },
    ]);

    const records: unknown[] = [];
    const shared = {
      celex,
      sourceId,
      ingestionDb: scopedDb,
      maxVariants: 1,
      signal: new AbortController().signal,
      healthy: async () => true,
      journal: async (record: unknown) => {
        records.push(record);
      },
    };
    const plan = async () => {
      const report = await runQuarantineReplay({ ...shared, mode: "plan" });
      if (report.type !== "quarantine-planned") {
        panic("Expected the retained fixture to produce a plan");
      }
      expect(report.failures).toEqual([]);
      expect(
        report.plan.candidates.map((candidate) => candidate.identity),
      ).toEqual([identity]);
      return report.plan;
    };
    const initial = await plan();
    expect(records).toEqual([]);
    const applied = await withCaseLawSourceIngestionLease(
      { scopedDb, sourceId },
      async (lease) => {
        const apply = {
          ...shared,
          mode: "apply" as const,
          lease,
          cleanupDb: scopedDb,
          onSettlementFailure: (error: unknown) => {
            throw error;
          },
        };
        const replayInDatabase: typeof processRecoveredDecision = async (
          { input, ...options },
          resolve,
        ) => {
          expect(input.sourceRawBytes?.byteLength).toBeGreaterThan(0);
          return await processRecoveredDecision(
            {
              ...options,
              input: {
                ...input,
                sourceRaw: undefined,
                sourceRawBytes: undefined,
              },
              corpus,
            },
            resolve,
          );
        };
        const refused = await runQuarantineReplay({
          ...apply,
          plan: initial,
          recoverDecision: async (options, resolve) => {
            await db
              .update(caseLawDecisions)
              .set({ metadata: { ...marker, concurrentObservation: true } })
              .where(eq(caseLawDecisions.id, decisionId));
            return await replayInDatabase(options, resolve);
          },
        });
        expect(refused).toMatchObject({
          type: "failed",
          step: "process-decision",
          processed: 0,
        });
        return await runQuarantineReplay({
          ...apply,
          plan: await plan(),
          recoverDecision: replayInDatabase,
        });
      },
    );
    expect(applied).toMatchObject({
      type: "quarantine-complete",
      attempted: 1,
      processed: 1,
    });
    expect(records.at(-1)).toMatchObject({
      type: "settled",
      variant: { celex, language: "EN" },
      outcome: { type: "written" },
    });
    const rows = await db
      .select({
        id: caseLawDecisions.id,
        caseNumber: caseLawDecisions.caseNumber,
        ecli: caseLawDecisions.ecli,
        court: caseLawDecisions.court,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    expect(rows).toContainEqual({
      id: decisionId,
      caseNumber: "C-128/21",
      ecli: "ECLI:EU:C:2024:49",
      court: "Court of Justice",
    });
    expect(rows).toContainEqual({
      id: excludedId,
      caseNumber: "C-128/21",
      ecli: null,
      court: "Court of Justice",
    });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    publisher.restore();
    await client.close();
  }
}, 120_000);
