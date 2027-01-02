import { panic, Result } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { resolveUsCourt } from "@stll/api-contract/us-courts";
import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE,
  caseLawCitations,
  caseLawDecisionIdentifierBackfills,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { drainCitationArrivals } from "@/api/handlers/case-law/citation-arrivals";
import { deriveDecisionReferences } from "@/api/handlers/case-law/citations/decision-references";
import {
  extractDecisionCitations,
  normalizeDecisionIdentifier,
  normalizeDecisionIdentifierIn,
  normalizeDecisionIdentifierValue,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  citationRowsSql,
  DECISION_IDENTIFIER_BACKFILL_VERSION,
  DECISION_IDENTIFIER_RECONCILIATION_COOLDOWN_MS,
  DECISION_IDENTIFIER_RECONCILIATION_VERSION,
  readDueDecisionIdentifierCheckpoint,
  reconcileDecisionIdentifiersStep,
  reconcileNextDecisionIdentifiersStep,
  runDecisionIdentifierBackfill,
  verifyDecisionIdentifierBackfill,
} from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import type { DecisionIdentifierBackfillProgress } from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import { CITATION_CONTEXT_HEAP_COST } from "@/api/handlers/case-law/ingestion/decision-identifier-citation-context";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { resolveCitationsForDecision } from "@/api/lib/case-law/citation-resolution";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { ensureCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { storeDecisionIdentifiersInMetadata } from "@/api/lib/legal-search/decision-identifier-metadata";
import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const supremeCourt = resolveUsCourt("scotus");
if (supremeCourt.type !== "accepted") {
  panic("Expected SCOTUS in the built-in US court directory");
}
const US_FIXTURE_COURT = {
  court: supremeCourt.court.canonicalName,
  courtId: supremeCourt.court.id,
};

const GENERATION = "case_law_v6";
const sourceId = createSafeId<"caseLawSource">();
const decisionId = createSafeId<"caseLawDecision">();
const caseNumberCitationId = createSafeId<"caseLawCitation">();
const ecliCitationId = createSafeId<"caseLawCitation">();

// PGlite and Bun SQL use different driver result wrappers, but expose the
// same transaction/execute surface consumed by the backfill.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- structural test adapter across Drizzle drivers
const rootDb = () => db as unknown as CaseLawRootHandle;

const checkpoint = async () =>
  (
    await db
      .select()
      .from(caseLawDecisionIdentifierBackfills)
      .where(
        eq(
          caseLawDecisionIdentifierBackfills.version,
          DECISION_IDENTIFIER_RECONCILIATION_VERSION,
        ),
      )
      .limit(1)
  ).at(0);

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `identifier-backfill-${Bun.randomUUIDv7().slice(0, 16)}`,
    name: "Decision identifier backfill test",
  });
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: "I ACa 1/24",
    ecli: "ECLI:PL:TEST:2026:1",
    court: "Test court",
    country: "POL",
    language: "pl",
    slug: "decision-identifier-backfill",
    languageGroupKey: "decision-identifier-backfill",
    sections: [
      {
        index: 0,
        type: "argumentation",
        title: null,
        text: "I ACz 2/24; ECLI:PL:TEST:2026:1",
      },
    ],
    metadata: {
      additionalCaseNumbers: ["I ACz 2/24"],
      citation: "12 Test Reporter 34",
    },
  });
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId,
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: "stale reporter",
    normalizedValue: "stale reporter",
  });
  await db.insert(caseLawCitations).values([
    {
      id: caseNumberCitationId,
      citingDecisionId: decisionId,
      citationText: "I ACz 2/24",
      citationKey: citationFixtureKeyOf("iacz 2/24"),
      resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
      resolutionAttemptedAt: new Date("2026-08-24T10:00:00.000Z"),
    },
    {
      id: ecliCitationId,
      citingDecisionId: decisionId,
      citationText: "ECLI:PL:TEST:2026:1",
      citationKey: citationFixtureKeyOf("ecli:pl:test:2026:1"),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedIdentifierValue: "wrong",
      resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
      resolutionAttemptedAt: new Date("2026-08-24T10:00:00.000Z"),
    },
  ]);
});

afterEach(async () => {
  await client.close();
});

/**
 * A decision as production holds it from before a rule change: data no
 * writer has touched since. Only the fixture bypasses the seeding guard.
 */
const standUpDecision = async (
  values: typeof caseLawDecisions.$inferInsert,
): Promise<void> => {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    await tx.insert(caseLawDecisions).values(values);
  });
};

test("resumes committed pages and converges to an exact replay-safe projection", async () => {
  let interrupted = false;
  const interruptedRun = runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 1,
    onProgress: (progress) => {
      if (
        !interrupted &&
        progress.type === "page" &&
        progress.progress.phase ===
          CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS
      ) {
        interrupted = true;
        throw new Error("simulated operator interruption");
      }
    },
  });
  // bun-types declares `.rejects.toThrow` as void; capture the rejection so
  // type-aware lint and the runtime observe the same promise.
  const interruption: unknown = await Promise.allSettled([interruptedRun]).then(
    ([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
  );
  expect(interruption).toMatchObject({
    message: "simulated operator interruption",
  });

  const interruptedCheckpoint = await checkpoint();
  expect(interruptedCheckpoint).toMatchObject({
    phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
    cursorId: decisionId,
    decisionsScanned: 1,
  });

  const result = await runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 1,
  });
  expect(result.verification.status).toBe("awaiting-resolution-drain");
  // The docket the pass added waits in the arrivals queue; the verdict holds
  // the cutover until the drain has answered its citations again.
  expect(result.verification.gaps.queuedCitationArrivals).toBeGreaterThan(0);
  expect(result.verification.checkpoint.repairedCount).toBe(1);
  expect(result.verification.checkpoint.firstTypedCitationCount).toBe(1);
  expect(
    result.verification.checkpoint.lastCompletedFirstTypedCitationCount,
  ).toBe(1);

  const identifiers = await db
    .select({
      type: caseLawDecisionIdentifiers.type,
      value: caseLawDecisionIdentifiers.value,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, decisionId))
    .orderBy(
      asc(caseLawDecisionIdentifiers.type),
      asc(caseLawDecisionIdentifiers.value),
    );
  expect(identifiers).toEqual([
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "I ACa 1/24" },
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "I ACz 2/24" },
    { type: DECISION_IDENTIFIER_TYPES.ECLI, value: "ECLI:PL:TEST:2026:1" },
    {
      type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      value: "12 Test Reporter 34",
    },
  ]);

  const citations = await db
    .select({
      id: caseLawCitations.id,
      identifierType: caseLawCitations.identifierType,
      normalizedIdentifierValue: caseLawCitations.normalizedIdentifierValue,
      resolutionStatus: caseLawCitations.resolutionStatus,
      resolutionAttemptedAt: caseLawCitations.resolutionAttemptedAt,
    })
    .from(caseLawCitations)
    .orderBy(asc(caseLawCitations.id));
  expect(citations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: caseNumberCitationId,
        identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        normalizedIdentifierValue: normalizeDecisionIdentifierValue(
          DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          "I ACz 2/24",
        ),
      }),
      {
        id: ecliCitationId,
        identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
        normalizedIdentifierValue: normalizeDecisionIdentifierValue(
          DECISION_IDENTIFIER_TYPES.ECLI,
          "ECLI:PL:TEST:2026:1",
        ),
        resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
        resolutionAttemptedAt: null,
      },
    ]),
  );

  // The drain answers the added docket's citation again and empties the queue.
  await drainCitationArrivals(db.transaction.bind(db));
  const answered = (
    await db
      .select({ attemptedAt: caseLawCitations.resolutionAttemptedAt })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, caseNumberCitationId))
  ).at(0);
  expect(answered?.attemptedAt).not.toEqual(
    new Date("2026-08-24T10:00:00.000Z"),
  );
  expect(
    (await verifyDecisionIdentifierBackfill(rootDb(), 1)).gaps
      .queuedCitationArrivals,
  ).toBe(0);

  await db
    .update(caseLawCitations)
    .set({ resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED })
    .where(
      inArray(caseLawCitations.id, [caseNumberCitationId, ecliCitationId]),
    );
  const ready = await verifyDecisionIdentifierBackfill(rootDb(), 1);
  expect(ready.status).toBe("ready-for-cutover");

  const checkpointBeforeReplay = await checkpoint();
  const replay = await runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 1,
  });
  const checkpointAfterReplay = await checkpoint();
  expect(replay.verification.status).toBe("ready-for-cutover");
  expect(checkpointAfterReplay).toEqual(checkpointBeforeReplay);
});

const completeBackfill = async () => {
  await runDecisionIdentifierBackfill(rootDb(), { batchSize: 1 });
  expect((await checkpoint())?.completedAt).toBeInstanceOf(Date);
};

test("a completion receipt does not hide later projection drift", async () => {
  await completeBackfill();
  await db
    .update(caseLawCitations)
    .set({
      citationKey: citationFixtureKeyOf("drifted"),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedIdentifierValue: "drifted",
      citedDecisionId: decisionId,
      resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
      resolutionRuleId: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
    })
    .where(eq(caseLawCitations.id, caseNumberCitationId));

  const verification = await verifyDecisionIdentifierBackfill(rootDb(), 1);
  expect(verification).toMatchObject({
    status: "backfill-required",
    gaps: { citationIdentifierMismatches: 1 },
  });

  const repaired = await runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 1,
  });
  expect(repaired.verification.status).toBe("awaiting-resolution-drain");
  expect(repaired.verification.checkpoint.repairedCount).toBe(1);
  expect(repaired.verification.checkpoint.firstTypedCitationCount).toBe(0);
  expect(
    repaired.verification.checkpoint.lastCompletedFirstTypedCitationCount,
  ).toBe(0);
  expect(await checkpoint()).toMatchObject({
    phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE,
    cursorId: null,
  });

  // Queued for another answer and still linked: a pass reaching many citations
  // at once must not empty the decisions they point at until the walk returns.
  // The rule goes with the answer: a pending row names none.
  const [reopened] = await db
    .select({
      citedDecisionId: caseLawCitations.citedDecisionId,
      resolutionStatus: caseLawCitations.resolutionStatus,
      resolutionRuleId: caseLawCitations.resolutionRuleId,
    })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.id, caseNumberCitationId));
  expect(reopened).toEqual({
    citedDecisionId: decisionId,
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
    resolutionRuleId: null,
  });
});

test("an identifier rewrite reconciles the decision's projection", async () => {
  // Content the generation can hold, from a source that allows it: an
  // erasable decision carries no fingerprint for an identifier to move.
  await db
    .update(caseLawSources)
    .set({
      descriptor: {
        license: "public-domain",
        attribution: null,
        allowsRedistribution: true,
        allowsDerivedAi: true,
      },
    })
    .where(eq(caseLawSources.id, sourceId));
  await db
    .update(caseLawDecisions)
    .set({ contentHash: "d".repeat(64) })
    .where(eq(caseLawDecisions.id, decisionId));
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[GENERATION],
    ),
    status: "serving",
  });
  await db.transaction(async (tx) => {
    await ensureCorpusProjectionDesiredStateTx(
      testTransaction(tx),
      { family: "case_law", entityId: decisionId },
      GENERATION,
    );
  });
  const seededEpoch = (
    await db
      .select({ epoch: corpusIndexProjectionStates.desiredEpoch })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, decisionId))
  ).at(0)?.epoch;
  expect(seededEpoch).toBeDefined();

  // Give the decision an identifier it did not have, so the next pass has a
  // rewrite to make; a pass that writes nothing would reconcile nothing either.
  await db
    .update(caseLawDecisions)
    .set({
      metadata: {
        additionalCaseNumbers: ["I ACz 2/24", "I ACz 3/24"],
        citation: "12 Test Reporter 34",
      },
    })
    .where(eq(caseLawDecisions.id, decisionId));
  await runDecisionIdentifierBackfill(rootDb(), { batchSize: 10 });

  const reconciledEpoch = (
    await db
      .select({ epoch: corpusIndexProjectionStates.desiredEpoch })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, decisionId))
  ).at(0)?.epoch;
  expect(reconciledEpoch).toBeGreaterThan(seededEpoch ?? 0n);
});

test("a completed backfill re-derives identifiers a key rule change moved", async () => {
  await completeBackfill();
  // Production state before the Hungarian reporter key: the listed case
  // number keyed verbatim, closing dot included. The current rule keys it
  // without, so a completed receipt must not stand over the stale row.
  const reporterDecisionId = createSafeId<"caseLawDecision">();
  await standUpDecision({
    id: reporterDecisionId,
    sourceId,
    caseNumber: "EBH.2015.K.38.",
    court: "Kúria",
    country: "HUN",
    language: "hu",
    slug: `reporter-${reporterDecisionId}`,
    languageGroupKey: `reporter-${reporterDecisionId}`,
    metadata: {},
  });
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: reporterDecisionId,
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: "EBH.2015.K.38.",
    normalizedValue: "ebh.2015.k.38.",
  });

  const repaired = await runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 10,
  });

  expect(repaired.verification.gaps.decisionIdentifierMismatches).toBe(0);
  expect(
    await db
      .select({
        type: caseLawDecisionIdentifiers.type,
        normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      })
      .from(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, reporterDecisionId)),
  ).toEqual([
    {
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedValue: "ebh.2015.k.38",
    },
  ]);
});

test("a declared alias is neither removed nor counted as drift", async () => {
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId,
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value: "ECLI:CZ:US:2020:DECLARED.ALIAS",
    normalizedValue: "czus2020declaredalias",
    declaredAt: new Date(),
  });

  const repaired = await runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 10,
  });

  expect(repaired.verification.gaps.decisionIdentifierMismatches).toBe(0);
  expect(
    await db
      .select({ value: caseLawDecisionIdentifiers.value })
      .from(caseLawDecisionIdentifiers)
      .where(
        eq(caseLawDecisionIdentifiers.normalizedValue, "czus2020declaredalias"),
      ),
  ).toEqual([{ value: "ECLI:CZ:US:2020:DECLARED.ALIAS" }]);
});

test("a declared alias keyed by its jurisdiction's rule is not counted as drift", async () => {
  const usaDecisionId = createSafeId<"caseLawDecision">();
  const alias = {
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: "347 U.S. Rep. 483",
  } as const;
  await standUpDecision({
    id: usaDecisionId,
    sourceId,
    caseNumber: "No. 1",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: "USA",
    language: "en",
    slug: "decision-identifier-backfill-usa",
    languageGroupKey: "decision-identifier-backfill-usa",
    metadata: storeDecisionIdentifiersInMetadata({}, [alias]),
  });
  // The jurisdiction's rule keys this spelling as its canonical edition, not
  // as the spelling itself.
  const normalizedValue = normalizeDecisionIdentifierIn("USA", alias);
  expect(normalizedValue).not.toBe(normalizeDecisionIdentifier(alias));
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: usaDecisionId,
    ...alias,
    normalizedValue,
    declaredAt: new Date(),
  });

  const repaired = await runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 10,
  });

  expect(repaired.verification.gaps.decisionIdentifierMismatches).toBe(0);
});

test("projects all 512 typed identifiers with a full backfill page allowance", async () => {
  const fullDecisionId = createSafeId<"caseLawDecision">();
  const docket = (index: number) => ({
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: `91-${String(1000 + index)}`,
  });
  const primary = docket(0);
  const aliases = Array.from(
    { length: DECISION_IDENTIFIER_STORED_MAX_COUNT - 1 },
    (_, index) => docket(index + 1),
  );
  await standUpDecision({
    id: fullDecisionId,
    sourceId,
    caseNumber: primary.value,
    court: "Synthetic appellate court",
    courtId: "scotus",
    country: "USA",
    language: "en",
    slug: "identifier-backfill-storage-cap",
    languageGroupKey: "identifier-backfill-storage-cap",
    metadata: storeDecisionIdentifiersInMetadata({}, [primary, ...aliases]),
  });

  await runDecisionIdentifierBackfill(rootDb(), { batchSize: 500 });

  const stored = await db
    .select({ value: caseLawDecisionIdentifiers.value })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, fullDecisionId));
  expect(stored.map(({ value }) => value).toSorted()).toEqual(
    [primary, ...aliases].map(({ value }) => value).toSorted(),
  );
});

test("rejects a batch larger than the bounded backfill page", async () => {
  const outcome: unknown = await Promise.allSettled([
    runDecisionIdentifierBackfill(rootDb(), {
      batchSize: 501,
    }),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );
  expect(outcome).toMatchObject({
    message:
      "Decision identifier backfill batch size must be an integer from 1 to 500",
  });
});

test("a completed pass waits for its cooldown and then restarts", async () => {
  await runDecisionIdentifierBackfill(rootDb(), { batchSize: 10 });
  const completed = await checkpoint();
  expect(completed?.completedAt).toBeInstanceOf(Date);
  const completedAt = completed?.completedAt ?? new Date(0);

  expect(
    await reconcileDecisionIdentifiersStep(rootDb(), {
      now: completedAt,
      batchSize: 1,
    }),
  ).toMatchObject({ status: "cooldown" });

  const afterCooldown = new Date(
    completedAt.getTime() + DECISION_IDENTIFIER_RECONCILIATION_COOLDOWN_MS,
  );
  expect(
    await reconcileDecisionIdentifiersStep(rootDb(), {
      now: afterCooldown,
      batchSize: 1,
    }),
  ).toEqual({ status: "advanced" });
  expect(await checkpoint()).toMatchObject({
    phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
    completedAt: null,
  });
});

test("the heartbeat reads the counters of the pass the next step advances", async () => {
  await withOwnDatabase(async () => {
    await standUpUsDecisions(3);
    const now = new Date("2026-12-08T12:00:00.000Z");
    const step = async () =>
      await reconcileNextDecisionIdentifiersStep(rootDb(), {
        now,
        batchSize: 1,
      });
    const due = async () =>
      await readDueDecisionIdentifierCheckpoint(rootDb(), now);

    expect(await due()).toBeNull();

    await step();
    expect(await due()).toMatchObject({
      version: DECISION_IDENTIFIER_BACKFILL_VERSION,
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
      decisionsScanned: 1,
    });
    await step();
    expect(await due()).toMatchObject({
      version: DECISION_IDENTIFIER_BACKFILL_VERSION,
      decisionsScanned: 2,
    });

    // The completed rekey stands in until the perpetual pass writes a page.
    expect(
      await runDecisionIdentifierBackfill(rootDb(), {
        version: DECISION_IDENTIFIER_BACKFILL_VERSION,
        batchSize: 10,
      }),
    ).toMatchObject({ status: "complete" });
    expect(await due()).toMatchObject({
      version: DECISION_IDENTIFIER_BACKFILL_VERSION,
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE,
      decisionsScanned: 3,
    });

    await step();
    expect(await due()).toMatchObject({
      version: DECISION_IDENTIFIER_RECONCILIATION_VERSION,
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
      decisionsScanned: 1,
    });
  });
});

test.each(["USA", "CZE"] as const)(
  "%s keeps pinned EU, Commission, and authority identities through the perpetual pass",
  async (country) => {
    const citingDecisionId = createSafeId<"caseLawDecision">();
    const lead = country === "CZE" ? "unlinked narrative. ".repeat(2200) : "";
    const paragraph = `${lead}Cases C-411/10 and C‑493/10, EU:C:2011:865. Case AT.99991. ÚOHS ÚOHS-R0901/2026/VZ.`;
    if (country === "CZE") {
      expect(Buffer.byteLength(paragraph, "utf-8")).toBeGreaterThan(40_000);
    }
    const sections = [
      { index: 0, type: "argumentation", title: null, text: paragraph },
    ] as const;
    const ast = {
      version: 1,
      source: {
        system: "test",
        documentId: "fixture",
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
          plainText: paragraph,
          inlines: [{ type: "text", text: paragraph }],
        },
      ],
    } satisfies DocumentAst;
    await standUpDecision({
      id: citingDecisionId,
      sourceId,
      caseNumber: country === "USA" ? "21-3456" : "21 Cdo 6123/2024",
      ...(country === "USA" ? US_FIXTURE_COURT : { court: "Fixture court" }),
      country,
      language: "en",
      slug: `citation-parity-${country.toLowerCase()}`,
      languageGroupKey: `citation-parity-${country.toLowerCase()}`,
      sections: [...sections],
    });
    const extracted = extractDecisionCitations({
      country,
      language: "en",
      sourceKey: country === "USA" ? "us-courtlistener" : "none",
      sections,
      documentAst: ast,
    });
    if (Result.isError(extracted)) {
      throw extracted.error;
    }
    const actual = extracted.value.citations.filter(
      ({ citationText }) =>
        citationText === "C-411/10" ||
        citationText === "C‑493/10" ||
        citationText === "AT.99991" ||
        citationText === "ÚOHS-R0901/2026/VZ",
    );
    expect(
      actual.map(({ identifierType }) => identifierType).toSorted(),
    ).toEqual([
      DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
      DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER,
      DECISION_IDENTIFIER_TYPES.ECLI,
      DECISION_IDENTIFIER_TYPES.ECLI,
    ]);
    const { references } = deriveDecisionReferences({
      citingDecisionId,
      citingJurisdiction: country,
      citations: actual,
      proceduralKeys: new Set(),
      sections: [...sections],
    });
    const expected = references.map(({ printed, citationKey, identifiers }) => {
      const identifier =
        identifiers.at(0) ?? panic("Fixture reference has no identifier");
      return {
        citationText: printed,
        citationKey,
        identifierType: identifier.type,
        normalizedValue: identifier.normalizedValue,
      };
    });
    await db.insert(caseLawCitations).values(
      expected.map(
        ({ citationText, citationKey, identifierType, normalizedValue }) => {
          // Model a correct typed pin, an untyped authority row, and rows
          // an earlier pass flattened to case numbers despite their cues.
          let storedType: typeof caseLawCitations.$inferInsert.identifierType =
            DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
          let storedValue: string | null = "previous-case-number";
          if (citationText === "C‑493/10") {
            storedType = identifierType;
            storedValue = normalizedValue;
          } else if (citationText === "ÚOHS-R0901/2026/VZ") {
            storedType = null;
            storedValue = null;
          }
          return {
            id: createSafeId<"caseLawCitation">(),
            citingDecisionId,
            citationText,
            citationKey,
            sectionIndex: 0,
            identifierType: storedType,
            normalizedIdentifierValue: storedValue,
          };
        },
      ),
    );
    const legacyAnchor = "C‑883/99";
    const legacyCase = {
      citationText: legacyAnchor,
      citationKey: citationFixtureKeyOf(legacyAnchor, country),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedValue: normalizeDecisionIdentifierIn(country, {
        type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        value: legacyAnchor,
      }),
    };
    await db.insert(caseLawCitations).values({
      id: createSafeId<"caseLawCitation">(),
      citingDecisionId,
      citationText: legacyCase.citationText,
      citationKey: legacyCase.citationKey,
      identifierType: legacyCase.identifierType,
      normalizedIdentifierValue: "existing-contextual-identity",
    });
    await runDecisionIdentifierBackfill(rootDb(), {
      batchSize: 1,
      version: DECISION_IDENTIFIER_RECONCILIATION_VERSION,
    });
    const rows = await db
      .select({
        citationText: caseLawCitations.citationText,
        citationKey: caseLawCitations.citationKey,
        identifierType: caseLawCitations.identifierType,
        normalizedValue: caseLawCitations.normalizedIdentifierValue,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, citingDecisionId));
    expect(rows).toEqual(expect.arrayContaining([...expected, legacyCase]));
    expect(rows).toHaveLength(expected.length + 1);
  },
);

test("advances past malformed decisions but bounds non-converging retries", async () => {
  const malformedDecisionId = createSafeId<"caseLawDecision">();
  await standUpDecision({
    id: malformedDecisionId,
    sourceId,
    caseNumber: "   ",
    court: "Test court",
    country: "POL",
    language: "pl",
    slug: `malformed-${malformedDecisionId}`,
    languageGroupKey: `malformed-${malformedDecisionId}`,
    metadata: {},
  });

  const progress: DecisionIdentifierBackfillProgress[] = [];
  const outcome: unknown = await rejectionOf(
    runDecisionIdentifierBackfill(rootDb(), {
      batchSize: 1,
      onProgress: (event) => {
        progress.push(event);
      },
    }),
  );

  expect(outcome).toMatchObject({
    message: expect.stringContaining(
      "Decision identifier backfill did not converge after 3 retries",
    ),
  });
  expect(
    progress.some(
      (event) => event.type === "page" && event.progress.decisionsScanned >= 2,
    ),
  ).toBe(true);
  expect(
    progress
      .filter((event) => event.type === "retry")
      .map((event) => event.attempt),
  ).toEqual([1, 2, 3]);
});

/** Steps the perpetual pass until its citation walk has finished. */
const perpetualPassThroughCitations = async () => {
  const phaseOf = async () =>
    (
      await db
        .select({ phase: caseLawDecisionIdentifierBackfills.phase })
        .from(caseLawDecisionIdentifierBackfills)
        .where(
          eq(
            caseLawDecisionIdentifierBackfills.version,
            DECISION_IDENTIFIER_RECONCILIATION_VERSION,
          ),
        )
        .limit(1)
    ).at(0)?.phase;
  let walked = false;
  for (let page = 0; page < 40 && !walked; page++) {
    await reconcileDecisionIdentifiersStep(rootDb(), {
      batchSize: 1,
      now: new Date("2026-12-08T12:00:00.000Z"),
    });
    walked =
      (await phaseOf()) ===
      CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS;
  }
  expect(walked).toBe(true);
};

test("the US pass keeps ingestion citation keys and the perpetual pass releases the US reference to the resolver", async () => {
  await withOwnDatabase(usReferenceReleasedByPerpetualPass);
});

async function usReferenceReleasedByPerpetualPass() {
  const usSourceId = createSafeId<"caseLawSource">();
  const citingDecisionId = createSafeId<"caseLawDecision">();
  const targetId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawSources).values({
    id: usSourceId,
    adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
    name: "US citation backfill fixture",
  });
  const heldDecision = {
    sourceId: usSourceId,
    ...US_FIXTURE_COURT,
    country: "USA",
    language: "en",
  };
  await standUpDecision({
    ...heldDecision,
    id: citingDecisionId,
    caseNumber: "16-41529",
    decisionDate: "2020-06-08",
    slug: "citing-us-backfill-fixture",
    languageGroupKey: "citing-us-backfill-fixture",
  });
  await standUpDecision({
    ...heldDecision,
    id: targetId,
    caseNumber: "C05-8426",
    decisionDate: "2008-05-01",
    citationKey: "c05-8426",
    slug: "cited-us-backfill-fixture",
    languageGroupKey: "cited-us-backfill-fixture",
  });

  const usCitationId = createSafeId<"caseLawCitation">();
  const fixtures = [
    {
      id: usCitationId,
      text: "No. C05-8426 (CON)",
      citedCourtCountry: null,
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      identifierValue: "No. C05-8426 (CON)",
    },
    {
      id: createSafeId<"caseLawCitation">(),
      text: "21 Cdo 6123/2024",
      citedCourtCountry: "CZE",
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      identifierValue: "21 Cdo 6123/2024",
    },
    {
      id: createSafeId<"caseLawCitation">(),
      text: "C-929/24",
      citedCourtCountry: null,
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      identifierValue: "C-929/24",
    },
    {
      id: createSafeId<"caseLawCitation">(),
      text: "347 U. S. 483, 495",
      citedCourtCountry: null,
      identifierType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      identifierValue: "347 U.S. 483",
    },
    {
      id: createSafeId<"caseLawCitation">(),
      text: "C-883/99",
      citedCourtCountry: null,
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      identifierValue: "C-883/99",
    },
  ] as const;
  const { references } = deriveDecisionReferences({
    citingDecisionId,
    citingJurisdiction: "USA",
    citations: fixtures.map(
      ({ text, citedCourtCountry, identifierType, identifierValue }) => ({
        citationText: text,
        citedCourtCountry,
        identifierType,
        identifierValue,
        sectionIndex: null,
        citedDecisionTypeHint: null,
        citedCourtHint: null,
        citedSheetNumber: null,
        citedDecisionDate: null,
      }),
    ),
    proceduralKeys: new Set(),
    sections: [],
  });
  await db.insert(caseLawCitations).values(
    fixtures.map(
      ({ id, text, citedCourtCountry, identifierType, identifierValue }) => {
        const wasUntyped =
          id === usCitationId ||
          text === "C-883/99" ||
          identifierType === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION;
        return {
          id,
          citingDecisionId,
          citedCourtCountry,
          citationText: text,
          citationKey: citationFixtureKeyOf(text),
          identifierType: wasUntyped ? null : identifierType,
          normalizedIdentifierValue: wasUntyped
            ? null
            : normalizeDecisionIdentifierValue(identifierType, identifierValue),
          resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
          resolutionAttemptedAt: new Date("2020-06-09"),
        };
      },
    ),
  );
  const pending = await verifyDecisionIdentifierBackfill(
    rootDb(),
    1,
    DECISION_IDENTIFIER_BACKFILL_VERSION,
  );
  expect(pending.usSourceCompletion?.status).toBe("pending");

  const result = await runDecisionIdentifierBackfill(rootDb(), {
    batchSize: 1,
    version: DECISION_IDENTIFIER_BACKFILL_VERSION,
  });
  // US decisions keep their citations in annotations, so the US pass reads
  // none; the rows an older writer stored are the perpetual pass's to type.
  expect(result.verification.usSourceCompletion).toEqual({
    source: IMPORT_SOURCE_KEYS.COURTLISTENER,
    status: "done",
    decisionsScanned: 2,
    citationsScanned: 0,
  });
  await perpetualPassThroughCitations();
  const stored = await db
    .select({
      citationKey: caseLawCitations.citationKey,
      identifierType: caseLawCitations.identifierType,
      normalizedValue: caseLawCitations.normalizedIdentifierValue,
    })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.citingDecisionId, citingDecisionId))
    .orderBy(asc(caseLawCitations.id));
  expect(stored).toEqual(
    references.map(({ citationKey, identifiers }) => {
      const identifier =
        identifiers.at(0) ?? panic("Fixture reference has no identifier");
      return {
        citationKey,
        identifierType: identifier.type,
        normalizedValue: identifier.normalizedValue,
      };
    }),
  );

  await runCitationGraphTransaction(
    rootDb().transaction.bind(rootDb()),
    async (tx) => await resolveCitationsForDecision(tx, citingDecisionId),
  );
  const linked = await db
    .select({
      target: caseLawCitations.citedDecisionId,
      status: caseLawCitations.resolutionStatus,
    })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.id, usCitationId));
  expect(linked).toEqual([
    { target: targetId, status: CITATION_RESOLUTION_STATUS.RESOLVED },
  ]);
}

test("citation context pages pack unique bodies and admit an oversized row alone", async () => {
  const capacity = LIMITS.caseLawDecisionSectionCacheMaxHeapBytes;
  const sectionBytes = capacity / CITATION_CONTEXT_HEAP_COST.sectionWireByte;
  const sample = [
    { bytes: sectionBytes / 2 + 1024, count: 2 },
    { bytes: 1024, count: 1, useFulltext: true },
    { bytes: sectionBytes / 2 + 1024, count: 1 },
    { bytes: sectionBytes + 1024, count: 1 },
    { bytes: 1024, count: 1, useFulltext: true },
  ];
  const fixtureId = (index: number) =>
    toSafeId<"caseLawCitation">(`eeeeeeee-eeee-4eee-8eee-eeeeeeeeee0${index}`);
  let sequence = 0;
  for (const { bytes, count, useFulltext } of sample) {
    const citingDecisionId = createSafeId<"caseLawDecision">();
    const label = `packing-${citingDecisionId}`;
    // A long section title exercises wire bytes without turning this into
    // a regex stress test. The annotation remains a tiny paragraph.
    await standUpDecision({
      id: citingDecisionId,
      sourceId,
      caseNumber: "21 Cdo 6123/2024",
      language: "cs",
      country: "CZE",
      court: "Fixture court",
      slug: label,
      languageGroupKey: label,
      ...(useFulltext
        ? { fulltext: "Výrok:\nCase AT.99991\n".repeat(bytes) }
        : {
            sections: [
              {
                index: 0,
                type: "argumentation",
                title: "x".repeat(bytes),
                text: "Case AT.99991",
              },
            ],
          }),
    });
    const first = sequence + 1;
    sequence += count;
    const citations = Array.from({ length: count }, (_, index) => ({
      id: fixtureId(first + index),
      citingDecisionId,
      citationText: "AT.99991",
    }));
    await db.insert(caseLawCitations).values(citations);
  }
  const pageAfter = async (after: number) =>
    executedRows(
      await db.execute(
        citationRowsSql({
          cursorId: fixtureId(after),
          citationCursorDecisionId: null,
          batchSize: 10,
          version: DECISION_IDENTIFIER_RECONCILIATION_VERSION,
          lock: false,
        }),
      ),
    ).map((row) => {
      if (!isRecord(row)) {
        return panic("Missing packed citation row");
      }
      const id = row["id"];
      if (row["sections"] !== null) {
        return { id, context: "sections" };
      }
      return {
        id,
        context: row["fulltext"] === null ? "none" : "fulltext",
      };
    });
  expect(await pageAfter(0)).toEqual([
    { id: fixtureId(1), context: "sections" },
    { id: fixtureId(2), context: "none" },
    { id: fixtureId(3), context: "fulltext" },
  ]);
  expect(await pageAfter(3)).toEqual([
    { id: fixtureId(4), context: "sections" },
  ]);
  expect(await pageAfter(4)).toEqual([
    { id: fixtureId(5), context: "sections" },
  ]);
  expect(await pageAfter(5)).toEqual([
    { id: fixtureId(6), context: "fulltext" },
  ]);
});

/** Runs `body` on a database of its own: a US walk's cursor spans every US decision. */
const withOwnDatabase = async (body: () => Promise<void>) => {
  const shared = db;
  const fresh = await createTestPglite();
  db = drizzle({ client: fresh });
  try {
    await body();
  } finally {
    db = shared;
    await fresh.close();
  }
};

/** `count` US decisions in id order, with `sections` where given. */
const standUpUsDecisions = async (
  count: number,
  sections?: (
    index: number,
  ) => (typeof caseLawDecisions.$inferInsert)["sections"],
) => {
  const usSourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: usSourceId,
    adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
    name: "US citation window fixture",
  });
  const decisions = Array.from({ length: count }, () =>
    createSafeId<"caseLawDecision">(),
  ).toSorted();
  for (const [index, id] of decisions.entries()) {
    await standUpDecision({
      id,
      sourceId: usSourceId,
      ...US_FIXTURE_COURT,
      country: "USA",
      language: "en",
      caseNumber: `16-4152${index}`,
      decisionDate: "2020-06-08",
      slug: `us-citation-window-${index}`,
      languageGroupKey: `us-citation-window-${index}`,
      ...(sections ? { sections: sections(index) } : {}),
    });
  }
  return decisions;
};

type UsStepOptions = NonNullable<
  Parameters<typeof reconcileDecisionIdentifiersStep>[1]
>;

const usIdentifierCheckpoint = async () =>
  (
    await db
      .select({
        phase: caseLawDecisionIdentifierBackfills.phase,
        cursorId: caseLawDecisionIdentifierBackfills.cursorId,
        decisionId: caseLawDecisionIdentifierBackfills.citationCursorDecisionId,
      })
      .from(caseLawDecisionIdentifierBackfills)
      .where(
        eq(
          caseLawDecisionIdentifierBackfills.version,
          DECISION_IDENTIFIER_BACKFILL_VERSION,
        ),
      )
      .limit(1)
  ).at(0);

/** The US pass's phases, step by step, until it completes. */
const usPassPhases = async (options: UsStepOptions) => {
  const phases: (string | undefined)[] = [];
  let status = "";
  for (let page = 0; page < 20 && status !== "completed"; page++) {
    ({ status } = await reconcileDecisionIdentifiersStep(rootDb(), options));
    phases.push((await usIdentifierCheckpoint())?.phase);
  }
  expect(status).toBe("completed");
  return phases;
};

const usCitationFixture = async (
  citing: (typeof caseLawCitations.$inferInsert)["citingDecisionId"],
) => {
  const citations = Array.from({ length: 2 }, () =>
    createSafeId<"caseLawCitation">(),
  ).toSorted();
  const texts = ["347 U. S. 483", "No. C05-8426 (CON)"];
  await db.insert(caseLawCitations).values(
    citations.map((id, index) => {
      const text = texts[index] ?? panic("Missing citation text");
      return {
        id,
        citingDecisionId: citing,
        citationText: text,
        citationKey: citationFixtureKeyOf(text),
        resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
        resolutionAttemptedAt: new Date("2020-06-09"),
      };
    }),
  );
  return citations;
};

const citationTypes = async (
  citations: readonly (typeof caseLawCitations.$inferSelect)["id"][],
) =>
  (
    await db
      .select({ type: caseLawCitations.identifierType })
      .from(caseLawCitations)
      .where(inArray(caseLawCitations.id, citations))
  ).map(({ type }) => type);

test("the US pass skips both citation phases: its decisions keep their citations in annotations", async () => {
  await withOwnDatabase(async () => {
    // A citation row under a US decision, as an older writer stored them.
    const decisions = await standUpUsDecisions(5);
    const citations = await usCitationFixture(
      decisions[3] ?? panic("Missing citing fixture"),
    );

    const phases = await usPassPhases({
      version: DECISION_IDENTIFIER_BACKFILL_VERSION,
      batchSize: 2,
      now: new Date("2026-12-08T12:00:00.000Z"),
    });
    expect(phases).not.toContain(
      CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS,
    );
    expect(phases).not.toContain(
      CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS,
    );
    expect(phases).toContain(
      CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS,
    );
    // The US pass read no citation ...
    expect(await citationTypes(citations)).toEqual([null, null]);

    // ... and the perpetual pass, which walks the whole graph, types them.
    await perpetualPassThroughCitations();
    expect(
      (await citationTypes(citations)).every((type) => type !== null),
    ).toBe(true);
  });
});

test("a completed US pass awaits the resolver while a typed US citation is pending", async () => {
  await withOwnDatabase(async () => {
    const decisions = await standUpUsDecisions(2);
    const pending = createSafeId<"caseLawCitation">();
    await db.insert(caseLawCitations).values({
      id: pending,
      citingDecisionId: decisions[0] ?? panic("Missing citing fixture"),
      citationText: "No. C05-8426 (CON)",
      citationKey: citationFixtureKeyOf("No. C05-8426 (CON)"),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedIdentifierValue: normalizeDecisionIdentifierValue(
        DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        "No. C05-8426 (CON)",
      ),
      resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
    });

    await usPassPhases({
      version: DECISION_IDENTIFIER_BACKFILL_VERSION,
      batchSize: 2,
      now: new Date("2026-12-08T12:00:00.000Z"),
    });
    const verification = await verifyDecisionIdentifierBackfill(
      rootDb(),
      2,
      DECISION_IDENTIFIER_BACKFILL_VERSION,
    );
    expect(verification.gaps.pendingTypedCitations).toBe(1);
    expect(verification.status).toBe("awaiting-resolution-drain");
  });
});

test("a US pass already in a citation phase moves on without reading a citation", async () => {
  await withOwnDatabase(async () => {
    const decisions = await standUpUsDecisions(3);
    const citations = await usCitationFixture(
      decisions[1] ?? panic("Missing citing fixture"),
    );
    const options: UsStepOptions = {
      version: DECISION_IDENTIFIER_BACKFILL_VERSION,
      batchSize: 2,
      now: new Date("2026-12-08T12:00:00.000Z"),
    };
    await reconcileDecisionIdentifiersStep(rootDb(), options);
    // The checkpoint as an earlier pass left it, part-way through its walk.
    await db
      .update(caseLawDecisionIdentifierBackfills)
      .set({
        phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS,
        cursorId: null,
        citationCursorDecisionId: decisions[0] ?? panic("Missing fixture"),
      })
      .where(
        eq(
          caseLawDecisionIdentifierBackfills.version,
          DECISION_IDENTIFIER_BACKFILL_VERSION,
        ),
      );

    await reconcileDecisionIdentifiersStep(rootDb(), options);
    expect(await usIdentifierCheckpoint()).toEqual({
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS,
      cursorId: null,
      decisionId: null,
    });
    expect(await citationTypes(citations)).toEqual([null, null]);

    const phases = await usPassPhases(options);
    expect(phases).not.toContain(
      CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS,
    );
  });
});

test("the perpetual backfill types an Italian Constitutional Court citation to its ECLI using the joined source key", async () => {
  await withOwnDatabase(async () => {
    const italianSourceId = createSafeId<"caseLawSource">();
    const italianDecisionId = createSafeId<"caseLawDecision">();
    const citationId = createSafeId<"caseLawCitation">();
    const text =
      "Come affermato da questa Corte nella sentenza n. 10 del 2020.";

    await db.insert(caseLawSources).values({
      id: italianSourceId,
      adapterKey: ADAPTER_KEYS.IT_CONSTITUTIONAL,
      name: "Corte costituzionale",
    });
    await db.insert(caseLawDecisions).values({
      id: italianDecisionId,
      sourceId: italianSourceId,
      caseNumber: "S 5/2021",
      sourceDocumentId: "2021:5:S",
      court: "Corte costituzionale",
      country: "ITA",
      language: "it",
      fulltext: text,
      sourceUrl: "https://www.cortecostituzionale.it/",
    });
    await db.insert(caseLawCitations).values({
      id: citationId,
      citingDecisionId: italianDecisionId,
      citationText: "n. 10 del 2020",
      citationKey: citationFixtureKeyOf("n. 10 del 2020"),
      sectionIndex: 0,
      resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
      resolutionAttemptedAt: new Date("2026-12-01"),
    });

    await perpetualPassThroughCitations();

    const [updated] = await db
      .select({
        identifierType: caseLawCitations.identifierType,
        normalizedIdentifierValue: caseLawCitations.normalizedIdentifierValue,
        citationKey: caseLawCitations.citationKey,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, citationId));

    expect(updated).toEqual({
      identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
      normalizedIdentifierValue: "itcost202010",
      citationKey: citationFixtureKeyOf("n. 10 del 2020", "ITA"),
    });
  });
});
