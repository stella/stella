import { panic, Result } from "better-result";
import { expect, mock, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { processRecoveredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { createSafeId } from "@/api/lib/branded-types";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  reportMaintenance,
  summarizeMaintenance,
} from "@/api/scripts/eu-ecj-maintenance";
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

const readFixture = async (language: "en" | "fr" = "en") => {
  const filename =
    language === "en" ? "cellar-item.html.gz" : "cellar-item-fr.html.gz";
  const file = Bun.file(new URL(`__fixtures__/${filename}`, import.meta.url));
  const document = new TextDecoder().decode(Bun.gunzipSync(await file.bytes()));
  return encodeSourceRawEnvelope({
    listing: JSON.stringify(
      listing.results.bindings[language === "en" ? 0 : 1],
    ),
    document,
  });
};

const replayInDatabase: typeof processRecoveredDecision = async (
  { input, ...options },
  resolve,
) => {
  expect(input.sourceRawBytes?.byteLength).toBeGreaterThan(0);
  return await processRecoveredDecision(
    {
      ...options,
      input: { ...input, sourceRaw: undefined, sourceRawBytes: undefined },
      corpus,
    },
    resolve,
  );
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
          type: "quarantine-incomplete",
          processed: 0,
          planChanged: 1,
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
      type: "quarantine-candidate",
      identity,
      outcome: { type: "promoted" },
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

// timeout: Applies the case-law schema and exercises interrupted, resumed, and repeated applies.
test("refuses an over-cap decision and resumes an interrupted plan without repeating writes", async () => {
  const client = await createTestPglite();
  try {
    const db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
    const scopedDb: ScopedDb = async (work) =>
      await db.transaction(async (tx) => await work(asTestRaw(tx)));
    const sourceId = createSafeId<"caseLawSource">();
    const celex = "62021CJ0128";
    const caseNumber = `plaintext-quarantine:${"a".repeat(64)}`;
    const variants = await Promise.all(
      (["en", "fr"] as const).map(async (language) => ({
        id: createSafeId<"caseLawDecision">(),
        sourceId,
        sourceDocumentId: `${celex}:${language}`,
        language,
        caseNumber,
        court: "",
        country: "EU",
        decisionDate: "2024-01-18",
        metadata: { _stellaPartialObservation: { isListingOnly: true } },
        sourceRaw: await readFixture(language),
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      })),
    );
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      name: "Recorded EU source",
    });
    await db.insert(caseLawDecisions).values(variants);
    const records: unknown[] = [];
    const shared = {
      celex,
      sourceId,
      ingestionDb: scopedDb,
      maxVariants: 2,
      signal: new AbortController().signal,
      healthy: async () => true,
      journal: async (record: unknown) => {
        records.push(record);
      },
    };
    const readDecisions = async () =>
      await db
        .select({
          id: caseLawDecisions.id,
          caseNumber: caseLawDecisions.caseNumber,
          observationOrder: caseLawDecisions.sourceObservationOrder,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
        .orderBy(caseLawDecisions.sourceDocumentId);
    const readEdges = async () =>
      await db
        .select({
          id: caseLawCitations.id,
          citing: caseLawCitations.citingDecisionId,
        })
        .from(caseLawCitations)
        .where(
          inArray(
            caseLawCitations.citingDecisionId,
            variants.map(({ id }) => id),
          ),
        )
        .orderBy(caseLawCitations.id);

    const before = await readDecisions();
    const overCap = await runQuarantineReplay({
      ...shared,
      mode: "plan",
      maxVariants: 1,
    });
    expect(overCap).toEqual({
      type: "quarantine-plan-over-cap",
      count: 2,
      maxVariants: 1,
    });
    const report = { ...overCap, requests: 0 };
    expect(
      await reportMaintenance(
        report,
        Result.ok(overCap),
        shared.journal,
        false,
      ),
    ).toBe(1);
    expect(records).toEqual([report]);
    expect(await readDecisions()).toEqual(before);
    expect(await readEdges()).toEqual([]);

    const planned = await runQuarantineReplay({ ...shared, mode: "plan" });
    if (planned.type !== "quarantine-planned") {
      panic("Expected both retained versions in the reviewed plan");
    }
    expect(planned.plan.candidates).toHaveLength(2);
    expect(planned.failures).toEqual([]);
    const recover = mock(replayInDatabase);
    const apply = async (pauseAfterFirst: boolean) =>
      await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId },
        async (lease) =>
          await runQuarantineReplay({
            ...shared,
            mode: "apply",
            lease,
            plan: planned.plan,
            cleanupDb: scopedDb,
            onSettlementFailure: (error) => {
              throw error;
            },
            recoverDecision: recover,
            healthy: async () =>
              !pauseAfterFirst || recover.mock.calls.length === 0,
          }),
      );
    const paused = await apply(true);
    if (paused === undefined) {
      panic("Expected the replay to hold a source lease");
    }
    expect(
      summarizeMaintenance(Result.ok(paused), { type: "held", reason: "load" }),
    ).toMatchObject({
      type: "held",
      processed: 1,
      alreadyPromoted: 0,
      planChanged: 0,
    });
    const [first, pending] = await readDecisions();
    expect(first?.caseNumber).toBe("C-128/21");
    expect(pending?.caseNumber).toBe(caseNumber);
    const firstEdges = await readEdges();
    expect(firstEdges.length).toBeGreaterThan(0);

    expect(await apply(false)).toMatchObject({
      type: "quarantine-complete",
      processed: 1,
      alreadyPromoted: 1,
      planChanged: 0,
    });
    const promoted = await readDecisions();
    const edges = await readEdges();
    expect(promoted.map(({ id }) => id)).toEqual(variants.map(({ id }) => id));
    expect(promoted.map((row) => row.caseNumber)).toEqual([
      "C-128/21",
      "C-128/21",
    ]);
    expect(promoted[0]).toEqual(first);
    expect(edges.filter((edge) => edge.citing === first?.id)).toEqual(
      firstEdges,
    );
    expect(edges.length).toBeGreaterThan(firstEdges.length);
    expect(records).toContainEqual({
      type: "quarantine-candidate",
      identity: `${celex}:en`,
      outcome: { type: "already-promoted" },
    });

    expect(await apply(false)).toMatchObject({
      type: "quarantine-complete",
      processed: 0,
      alreadyPromoted: 2,
      planChanged: 0,
    });
    expect(recover).toHaveBeenCalledTimes(2);
    expect(await readDecisions()).toEqual(promoted);
    expect(await readEdges()).toEqual(edges);
  } finally {
    await client.close();
  }
}, 120_000);
