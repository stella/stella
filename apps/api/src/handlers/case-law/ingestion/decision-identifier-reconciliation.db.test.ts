import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";

import type { Transaction } from "@/api/db/root";
import {
  caseLawCitations,
  caseLawDecisionIdentifierBackfills,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "@/api/db/schema";
import { drainCitationArrivals } from "@/api/handlers/case-law/citation-arrivals";
import { normalizeDecisionIdentifierValue } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  DECISION_IDENTIFIER_RECONCILIATION_COOLDOWN_MS,
  DECISION_IDENTIFIER_RECONCILIATION_GRACE_MS,
  DECISION_IDENTIFIER_RECONCILIATION_VERSION,
  reconcileDecisionIdentifiersStep,
} from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import { createSafeId } from "@/api/lib/branded-types";
import { resolveCitationBatch } from "@/api/lib/case-law/citation-resolution";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { DECISION_IDENTIFIER_CLAIM } from "@/api/lib/case-law/decision-identifier-claims";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import { HELD_DECISION_MATCH_BASIS } from "@/api/lib/legal-search/held-decision-attachment-values";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let db: ReturnType<typeof drizzle>;

const rootDb = () => asTestRaw<CaseLawRootHandle>(db);
const scopedDb = async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> =>
  await transactionScopedDb(db)(fn);

const COURT = "Ústavní soud";
const CITED_ECLI = "ECLI:CZ:US:2025:Pl.US.32.25.1";
const PASS_STEP_LIMIT = 50;
const sourceId = createSafeId<"caseLawSource">();
const citingId = createSafeId<"caseLawDecision">();
const citedId = createSafeId<"caseLawDecision">();
const citationId = createSafeId<"caseLawCitation">();
const startedAt = new Date("2026-10-22T12:00:00.000Z");

const base = {
  sourceId,
  court: COURT,
  country: "CZE",
  language: "cs",
  fulltext: "text",
  decisionDate: "2025-06-01",
};

/** Steps until the pass completes; each later pass starts after the cooldown. */
const completePass = async (now: Date) => {
  const diagnosticCourts: string[] = [];
  for (let step = 0; step < PASS_STEP_LIMIT; step += 1) {
    // db-await-in-loop: one checkpoint page per step, bounded by PASS_STEP_LIMIT
    const result = await reconcileDecisionIdentifiersStep(rootDb(), {
      now,
      batchSize: 10,
    });
    if (result.status === "advanced" && result.repairs !== undefined) {
      diagnosticCourts.push(...result.repairs.courts.map(({ court }) => court));
      expect(result.repairs.courts.length).toBeLessThanOrEqual(8);
    }
    if (result.status === "completed") {
      return diagnosticCourts;
    }
  }
  throw new Error("The reconciliation pass did not complete");
};

type RetryResult = Extract<
  Awaited<ReturnType<typeof reconcileDecisionIdentifiersStep>>,
  { status: "retry" | "retry-paused" }
>;

const advanceUntilRetry = async (now: Date, page = 0): Promise<RetryResult> => {
  if (page >= PASS_STEP_LIMIT) {
    throw new Error("The reconciliation pass did not reach verification retry");
  }
  const result = await reconcileDecisionIdentifiersStep(rootDb(), {
    now,
    batchSize: 10,
  });
  if (result.status === "retry" || result.status === "retry-paused") {
    return result;
  }
  expect(result.status).toBe("advanced");
  return await advanceUntilRetry(now, page + 1);
};

/** The next pass may start once the cooldown after the stored completion ends. */
const afterCooldown = async () => {
  const completedAt = (
    await db
      .select({ completedAt: caseLawDecisionIdentifierBackfills.completedAt })
      .from(caseLawDecisionIdentifierBackfills)
      .where(
        eq(
          caseLawDecisionIdentifierBackfills.version,
          DECISION_IDENTIFIER_RECONCILIATION_VERSION,
        ),
      )
  ).at(0)?.completedAt;
  if (!(completedAt instanceof Date)) {
    throw new TypeError("Expected a completed reconciliation pass");
  }
  return new Date(
    completedAt.getTime() + DECISION_IDENTIFIER_RECONCILIATION_COOLDOWN_MS,
  );
};

const lastCompletedCounts = async () =>
  (
    await db
      .select({
        repairs: caseLawDecisionIdentifierBackfills.lastCompletedRepairedCount,
        firstTyped:
          caseLawDecisionIdentifierBackfills.lastCompletedFirstTypedCitationCount,
      })
      .from(caseLawDecisionIdentifierBackfills)
      .where(
        eq(
          caseLawDecisionIdentifierBackfills.version,
          DECISION_IDENTIFIER_RECONCILIATION_VERSION,
        ),
      )
  ).at(0);

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `identifier-reconciliation-${Bun.randomUUIDv7().slice(0, 16)}`,
    name: "Decision identifier reconciliation test",
  });
  // Rows written two days before the pass: past the grace window, so the
  // missing identifiers count as an invariant break, not ingestion in flight.
  const createdAt = new Date(startedAt.getTime() - 2 * 24 * 60 * 60 * 1000);
  await db.insert(caseLawDecisions).values([
    {
      ...base,
      id: citingId,
      caseNumber: "III. ÚS 1/26",
      slug: "citing",
      languageGroupKey: "citing",
      createdAt,
    },
    {
      ...base,
      id: citedId,
      caseNumber: "Pl. ÚS 32/25",
      ecli: CITED_ECLI,
      slug: "cited",
      languageGroupKey: "cited",
      createdAt,
    },
  ]);
  await db.insert(caseLawCitations).values({
    id: citationId,
    citingDecisionId: citingId,
    citationText: CITED_ECLI,
    citationKey: citationFixtureKeyOf(CITED_ECLI),
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
    resolutionAttemptedAt: new Date("2026-08-24T10:00:00.000Z"),
  });
});

afterEach(async () => {
  await client?.close();
  client = undefined;
});

test("a decision without identifier rows gets them on the next pass, and its ECLI citation then resolves", async () => {
  expect(
    await db
      .select()
      .from(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, citedId)),
  ).toEqual([]);

  await completePass(startedAt);

  expect(
    await db
      .select({ value: caseLawDecisionIdentifiers.value })
      .from(caseLawDecisionIdentifiers)
      .where(
        and(
          eq(caseLawDecisionIdentifiers.decisionId, citedId),
          eq(caseLawDecisionIdentifiers.type, DECISION_IDENTIFIER_TYPES.ECLI),
        ),
      ),
  ).toEqual([{ value: CITED_ECLI }]);
  expect(
    await db
      .select({
        type: caseLawCitations.identifierType,
        normalizedValue: caseLawCitations.normalizedIdentifierValue,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, citationId)),
  ).toEqual([
    {
      type: DECISION_IDENTIFIER_TYPES.ECLI,
      normalizedValue: normalizeDecisionIdentifierValue(
        DECISION_IDENTIFIER_TYPES.ECLI,
        CITED_ECLI,
      ),
    },
  ]);
  // The pass repaired two aged decisions and the untyped ECLI citation.
  expect(await lastCompletedCounts()).toEqual({ repairs: 2, firstTyped: 1 });

  await resolveCitationBatch(scopedDb, { limit: 100, after: null });
  expect(
    await db
      .select({
        status: caseLawCitations.resolutionStatus,
        cited: caseLawCitations.citedDecisionId,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, citationId)),
  ).toEqual([{ status: CITATION_RESOLUTION_STATUS.RESOLVED, cited: citedId }]);
});

test("a pass over complete rows reports zero repairs", async () => {
  await completePass(startedAt);
  expect(await lastCompletedCounts()).toEqual({ repairs: 2, firstTyped: 1 });
  await completePass(await afterCooldown());
  expect(await lastCompletedCounts()).toEqual({ repairs: 0, firstTyped: 0 });
});

test("decisions inside the grace window are repaired but not reported", async () => {
  const recentId = createSafeId<"caseLawDecision">();
  const agedId = createSafeId<"caseLawDecision">();
  await completePass(startedAt);
  expect(await lastCompletedCounts()).toEqual({ repairs: 2, firstTyped: 1 });
  const thirdPass = await afterCooldown();
  await db.insert(caseLawDecisions).values([
    {
      ...base,
      id: recentId,
      caseNumber: "IV. ÚS 2/26",
      ecli: "ECLI:CZ:US:2026:4.US.2.26.1",
      slug: "recent",
      languageGroupKey: "recent",
      createdAt: new Date(
        thirdPass.getTime() - DECISION_IDENTIFIER_RECONCILIATION_GRACE_MS / 2,
      ),
    },
    {
      ...base,
      id: agedId,
      court: "Ú".repeat(200),
      caseNumber: "V. ÚS 3/26",
      slug: "aged",
      languageGroupKey: "aged",
      createdAt: new Date(
        thirdPass.getTime() - 2 * DECISION_IDENTIFIER_RECONCILIATION_GRACE_MS,
      ),
    },
  ]);

  const diagnosticCourts = await completePass(thirdPass);

  expect(
    await db
      .select({ type: caseLawDecisionIdentifiers.type })
      .from(caseLawDecisionIdentifiers)
      .where(
        and(
          eq(caseLawDecisionIdentifiers.decisionId, recentId),
          eq(caseLawDecisionIdentifiers.type, DECISION_IDENTIFIER_TYPES.ECLI),
        ),
      ),
  ).toEqual([{ type: DECISION_IDENTIFIER_TYPES.ECLI }]);
  expect(await lastCompletedCounts()).toEqual({ repairs: 1, firstTyped: 0 });
  expect(diagnosticCourts).toEqual(["Ú".repeat(48)]);
  expect(
    Buffer.byteLength(diagnosticCourts[0] ?? "", "utf-8"),
  ).toBeLessThanOrEqual(96);
});

test("verification retries preserve repairs and pause a poison row until bounded recovery", async () => {
  const poisonId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    ...base,
    id: poisonId,
    caseNumber: "   ",
    slug: "poisoned-reference",
    languageGroupKey: "poisoned-reference",
    createdAt: new Date(startedAt.getTime() - 2 * 24 * 60 * 60_000),
  });

  const first = await advanceUntilRetry(startedAt);
  expect(first).toMatchObject({ status: "retry", attempt: 1 });
  const second = await advanceUntilRetry(startedAt);
  expect(second).toMatchObject({ status: "retry", attempt: 2 });
  const third = await advanceUntilRetry(startedAt);
  expect(third).toMatchObject({ status: "retry-paused", attempt: 3 });
  const paused = await reconcileDecisionIdentifiersStep(rootDb(), {
    now: startedAt,
    batchSize: 10,
  });
  expect(paused.status).toBe("paused");
  if (paused.status !== "paused") {
    throw new TypeError("Expected a paused verification checkpoint");
  }
  const checkpoint = (
    await db
      .select({
        repairedCount: caseLawDecisionIdentifierBackfills.repairedCount,
        firstTyped: caseLawDecisionIdentifierBackfills.firstTypedCitationCount,
      })
      .from(caseLawDecisionIdentifierBackfills)
      .where(
        eq(
          caseLawDecisionIdentifierBackfills.version,
          DECISION_IDENTIFIER_RECONCILIATION_VERSION,
        ),
      )
  ).at(0);
  expect(checkpoint).toEqual({ repairedCount: 2, firstTyped: 1 });

  await db
    .update(caseLawDecisions)
    .set({ caseNumber: "IV. ÚS 2/26" })
    .where(eq(caseLawDecisions.id, poisonId));
  await completePass(new Date(new Date(paused.retryAfter).getTime() + 1));
  expect(await lastCompletedCounts()).toEqual({ repairs: 3, firstTyped: 1 });
});

test("a pass restores the identifiers an active attachment declares, and their citations resolve again", async () => {
  const declaredEcli = "ECLI:CZ:US:2025:Pl.US.40.25.1";
  const withdrawnEcli = "ECLI:CZ:US:2025:Pl.US.41.25.1";
  const declared = (value: string) => ({
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value,
    normalizedValue: normalizeDecisionIdentifierValue(
      DECISION_IDENTIFIER_TYPES.ECLI,
      value,
    ),
  });
  const attachment = {
    sourceId,
    hostDecisionId: citedId,
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    sourceHash: "0".repeat(64),
    observedAt: new Date("2026-10-01T00:00:00.000Z"),
    observationOrder: 1n,
  };
  await completePass(startedAt);
  // Declared by attachments and absent from the host; only the active
  // attachment's claim holds.
  await db.insert(caseLawHeldDecisionAttachments).values([
    {
      ...attachment,
      sourceDocumentId: "declaring",
      declaredIdentifiers: [declared(declaredEcli)],
    },
    {
      ...attachment,
      sourceDocumentId: "withdrawn",
      hostWithdrawnAt: new Date("2026-10-02T00:00:00.000Z"),
      declaredIdentifiers: [declared(withdrawnEcli)],
    },
  ]);
  const declaredCitationId = createSafeId<"caseLawCitation">();
  await db.insert(caseLawCitations).values({
    id: declaredCitationId,
    citingDecisionId: citingId,
    citationText: declaredEcli,
    citationKey: citationFixtureKeyOf(declaredEcli),
    identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
    normalizedIdentifierValue: declared(declaredEcli).normalizedValue,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
    resolutionAttemptedAt: new Date("2026-10-03T00:00:00.000Z"),
  });

  await completePass(await afterCooldown());

  expect(
    await db
      .select({
        value: caseLawDecisionIdentifiers.value,
        claims: caseLawDecisionIdentifiers.independentClaims,
        declaredAt: caseLawDecisionIdentifiers.declaredAt,
      })
      .from(caseLawDecisionIdentifiers)
      .where(
        and(
          eq(caseLawDecisionIdentifiers.decisionId, citedId),
          inArray(caseLawDecisionIdentifiers.value, [
            declaredEcli,
            withdrawnEcli,
          ]),
        ),
      ),
  ).toEqual([
    { value: declaredEcli, claims: [], declaredAt: attachment.observedAt },
  ]);
  // The restored identity is queued as an arrival; the drain answers the
  // citation that names it again.
  await drainCitationArrivals(db.transaction.bind(db));
  await resolveCitationBatch(scopedDb, { limit: 100, after: null });
  expect(
    await db
      .select({
        status: caseLawCitations.resolutionStatus,
        cited: caseLawCitations.citedDecisionId,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, declaredCitationId)),
  ).toEqual([{ status: CITATION_RESOLUTION_STATUS.RESOLVED, cited: citedId }]);

  // The claim keeps it: the next pass neither deletes nor duplicates it.
  await completePass(await afterCooldown());
  expect(
    await db
      .select({ claims: caseLawDecisionIdentifiers.independentClaims })
      .from(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.value, declaredEcli)),
  ).toEqual([{ claims: [] }]);
});

test.each([
  { room: 1, restored: true },
  { room: 0, restored: false },
])(
  "a host with room for $room more identifiers: restored $restored, and the pass completes",
  async ({ room, restored }) => {
    const declaredEcli = "ECLI:CZ:US:2025:Pl.US.42.25.1";
    await completePass(startedAt);
    const own = await db
      .select({ type: caseLawDecisionIdentifiers.type })
      .from(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, citedId));
    // Aliases fill the host beside its own identifiers, leaving `room`.
    await db.insert(caseLawDecisionIdentifiers).values(
      Array.from(
        { length: DECISION_IDENTIFIER_STORED_MAX_COUNT - own.length - room },
        (_, i) => ({
          decisionId: citedId,
          type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          value: `Sb. ${i + 1}/2025`,
          normalizedValue: `sb-${i + 1}-2025`,
          independentClaims: [DECISION_IDENTIFIER_CLAIM.RETIRED_ALIAS],
        }),
      ),
    );
    await db.insert(caseLawHeldDecisionAttachments).values({
      sourceId,
      sourceDocumentId: "declaring-past-limit",
      hostDecisionId: citedId,
      matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
      sourceHash: "0".repeat(64),
      observedAt: new Date("2026-10-01T00:00:00.000Z"),
      observationOrder: 1n,
      declaredIdentifiers: [
        {
          type: DECISION_IDENTIFIER_TYPES.ECLI,
          value: declaredEcli,
          normalizedValue: normalizeDecisionIdentifierValue(
            DECISION_IDENTIFIER_TYPES.ECLI,
            declaredEcli,
          ),
        },
      ],
    });

    await completePass(await afterCooldown());

    expect(
      await db
        .select({ value: caseLawDecisionIdentifiers.value })
        .from(caseLawDecisionIdentifiers)
        .where(eq(caseLawDecisionIdentifiers.value, declaredEcli)),
    ).toEqual(restored ? [{ value: declaredEcli }] : []);
  },
);
