import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { createCaseLawDecisionSlug } from "@stll/api-contract/case-law-decision-route";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisionRetiredSlugs,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { CITATION_ARRIVAL_DRAIN_OWNER } from "@/api/handlers/case-law/citation-arrivals";
import type { CitationArrivalDrainOwner } from "@/api/handlers/case-law/citation-arrivals";
import { CaseLawSlugsExhaustedError } from "@/api/handlers/case-law/decisions/retired-slugs";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  type CaseLawDecisionSlugAllocationAttempt,
  createCaseLawDecisionSlugCandidate,
} from "@/api/handlers/case-law/decisions/slug";
import { backfillCaseLawSlugs } from "@/api/handlers/case-law/decisions/slug-backfill";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { toSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { logger } from "@/api/lib/observability/logger";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

// Fixed, because a collision candidate is derived from the source identity:
// the golden slugs below hold only for this source id.
const sourceId = toSafeId<"caseLawSource">(
  "01920000-0000-7000-8000-00000000510a",
);

const decisionAt = (
  caseNumber: string,
  sourceDocumentId: string | undefined,
  language = "sk",
): IngestionResult =>
  plainTextIngestionResult({
    caseNumber,
    sourceDocumentId,
    court: "Okresný súd Prievidza",
    country: "SVK",
    language,
    decisionDate: "2019-05-14",
    decisionType: "rozsudok",
    fulltext: `Rozsudok ${caseNumber} ${sourceDocumentId ?? language}`,
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: `hash-${caseNumber}-${sourceDocumentId ?? language}`,
    documentAst: EMPTY_AST,
  });

type TransactionLog = { started: number; failures: unknown[] };

/** A scoped db that counts its transactions and keeps every one that failed. */
const recordingDb = (
  log: TransactionLog,
  beforeTransaction?: (started: number) => Promise<void>,
): ScopedDb => {
  const recording: ScopedDb = async (work) => {
    log.started += 1;
    await beforeTransaction?.(log.started);
    try {
      return await scopedDb(work);
    } catch (error) {
      log.failures.push(error);
      throw error;
    }
  };
  return recording;
};

const newLog = (): TransactionLog => ({ started: 0, failures: [] });

const ingest = async (
  input: IngestionResult,
  scoped: ScopedDb = scopedDb,
  citationArrivals?: CitationArrivalDrainOwner,
) =>
  (
    await processDecision({
      input,
      observationOrder: 1n,
      sourceId,
      scopedDb: scoped,
      observedAt: new Date("2026-07-31T12:00:00.000Z"),
      citationArrivals,
    })
  ).unwrap();

const storedSlug = async (
  where: SQL | undefined,
): Promise<string | null | undefined> =>
  (
    await db
      .select({ slug: caseLawDecisions.slug })
      .from(caseLawDecisions)
      .where(and(eq(caseLawDecisions.sourceId, sourceId), where))
  ).at(0)?.slug;

const slugOfDocument = async (sourceDocumentId: string) =>
  await storedSlug(eq(caseLawDecisions.sourceDocumentId, sourceDocumentId));

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));

  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "slug-allocation-test",
    name: "Slug allocation test",
    enabled: false,
  });
});

afterAll(async () => {
  await client.close();
});

describe("case-law decision slug allocation", () => {
  test("a corrected docket follows the same decision into its new slug ladder", async () => {
    const old = decisionAt("4C/17/2020", "corrected-docket");
    const corrected = decisionAt("4C/71/2020", "corrected-docket");
    await ingest(old);
    await ingest(decisionAt(corrected.caseNumber, "same-docket"));
    expect(await slugOfDocument("corrected-docket")).toBe("4c-17-2020");
    const readDecision = async () =>
      (
        await db
          .select({
            id: caseLawDecisions.id,
            caseNumber: caseLawDecisions.caseNumber,
            slug: caseLawDecisions.slug,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceDocumentId, "corrected-docket"))
      ).at(0);
    const before = (await readDecision()) ?? panic("Missing original docket");
    const refresh = async (input: IngestionResult, observationOrder: bigint) =>
      (
        await processDecision({
          input,
          observationOrder,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-07-31T12:01:00.000Z"),
        })
      ).unwrap();
    await refresh(corrected, 2n);
    const after = (await readDecision()) ?? panic("Missing corrected docket");
    expect(after.id).toBe(before.id);
    expect(after.caseNumber).toBe(corrected.caseNumber);
    expect(after.slug).toMatch(/^4c-71-2020-[a-f0-9]{16}$/u);
    expect(await slugOfDocument("same-docket")).toBe("4c-71-2020");
    await refresh(old, 1n);
    await refresh(corrected, 3n);
    expect(await readDecision()).toEqual(after);

    await db
      .update(caseLawDecisions)
      .set({ slug: "4c-17-2020" })
      .where(eq(caseLawDecisions.sourceDocumentId, "corrected-docket"));
    const { fulltext: _fulltext, ...listing } = old;
    await refresh({ ...listing, isListingOnly: true }, 4n);
    expect(await readDecision()).toEqual({ ...after, slug: "4c-17-2020" });
  });

  test("a newer observation returning to its snapshot docket moves the intervening slug", async () => {
    const documentId = "interleaved-docket";
    const original = decisionAt("6C/12/2021", documentId);
    await ingest(original);
    const context = {
      sourceId,
      scopedDb,
      observedAt: new Date("2026-07-31T12:01:00.000Z"),
    };
    const outcome = await processDecision({
      ...context,
      input: {
        ...original,
        fulltext: "Nové znenie rozsudku",
        rawHash: "revised",
      },
      observationOrder: 3n,
      graphTurn: async (write) => {
        // Identity resolution has read the original docket, but the row is still unlocked.
        (
          await processDecision({
            ...context,
            input: decisionAt("6C/21/2021", documentId),
            observationOrder: 2n,
          })
        ).unwrap();
        expect(await slugOfDocument(documentId)).toBe("6c-21-2021");
        return await write();
      },
    });
    outcome.unwrap();
    expect(
      await db
        .select({
          caseNumber: caseLawDecisions.caseNumber,
          slug: caseLawDecisions.slug,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId)),
    ).toEqual([{ caseNumber: original.caseNumber, slug: "6c-12-2021" }]);
  });

  test("a new decision skips a slug another decision gave up, in the same row write", async () => {
    await ingest(decisionAt("5C/3/2021", "giving-up"));
    (
      await processDecision({
        input: decisionAt("5C/33/2021", "giving-up"),
        observationOrder: 2n,
        sourceId,
        scopedDb,
        observedAt: new Date("2026-07-31T12:01:00.000Z"),
      })
    ).unwrap();
    expect(await slugOfDocument("giving-up")).toBe("5c-33-2021");

    const asking = newLog();
    await ingest(decisionAt("5C/3/2021", "asking"), recordingDb(asking));

    expect(await slugOfDocument("asking")).toBe(
      createCaseLawDecisionSlugCandidate({
        baseSlug: "5c-3-2021",
        identity: `${sourceId}\u0000document\u0000asking`,
        attempt: 1,
      }),
    );
    // Read as retired inside the write, not refused by the trigger.
    expect(asking.failures).toEqual([]);
    const giver =
      (
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceDocumentId, "giving-up"))
      ).at(0) ?? panic("Missing the decision that gave its slug up");
    expect(
      await db
        .select({
          slug: caseLawDecisionRetiredSlugs.slug,
          decisionId: caseLawDecisionRetiredSlugs.decisionId,
        })
        .from(caseLawDecisionRetiredSlugs)
        .where(eq(caseLawDecisionRetiredSlugs.slug, "5c-3-2021")),
    ).toEqual([{ slug: "5c-3-2021", decisionId: giver.id }]);
  });

  test("only the refresh run moves a slug its stored docket no longer matches, keeping the old one", async () => {
    await ingest(decisionAt("6C/9/2022", "stale-docket"));
    await ingest(decisionAt("6C/10/2022", "current-docket"));
    // Simulate a docket stored before writers refreshed the slug.
    await db
      .update(caseLawDecisions)
      .set({ caseNumber: "6C/99/2022" })
      .where(eq(caseLawDecisions.sourceDocumentId, "stale-docket"));
    await backfillCaseLawSlugs(scopedDb);
    expect(await slugOfDocument("stale-docket")).toBe("6c-9-2022");

    const refreshed = await backfillCaseLawSlugs(scopedDb, "refresh-stale");
    expect(refreshed.failed).toBe(0);
    expect(await slugOfDocument("stale-docket")).toBe("6c-99-2022");
    expect(await slugOfDocument("current-docket")).toBe("6c-10-2022");
    const moved =
      (
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceDocumentId, "stale-docket"))
      ).at(0) ?? panic("Missing the refreshed decision");
    expect(
      await db
        .select({ decisionId: caseLawDecisionRetiredSlugs.decisionId })
        .from(caseLawDecisionRetiredSlugs)
        .where(eq(caseLawDecisionRetiredSlugs.slug, "6c-9-2022")),
    ).toEqual([{ decisionId: moved.id }]);
    expect(await backfillCaseLawSlugs(scopedDb, "refresh-stale")).toEqual({
      written: 0,
      failed: 0,
    });
  });

  test("a colliding base slug takes the same candidate in the one row write", async () => {
    const free = newLog();
    await ingest(decisionAt("1C/7/2020", "free-a"), recordingDb(free));
    expect(await slugOfDocument("free-a")).toBe("1c-7-2020");

    const colliding = newLog();
    await ingest(decisionAt("1C/7/2020", "free-b"), recordingDb(colliding));

    expect(await slugOfDocument("free-b")).toBe(
      createCaseLawDecisionSlugCandidate({
        baseSlug: "1c-7-2020",
        identity: `${sourceId}\u0000document\u0000free-b`,
        attempt: 1,
      }),
    );
    // No write was abandoned for a taken slug: the collision costs no more
    // transactions than an insert that met none.
    expect(colliding.failures).toEqual([]);
    expect(colliding.started).toBe(free.started);
  });

  test("keeps the slugs the retrying allocation stored", async () => {
    // Computed with the allocation that retried the whole row write per
    // candidate; the ladder and its inputs are unchanged.
    await ingest(decisionAt("0T/42/2019", "golden-1"));
    await ingest(decisionAt("0T/42/2019", "golden-2"));
    await ingest(decisionAt("0T/42/2019", "golden-3"));
    // No publisher id: the identity is the decision's fallback state, so
    // decisions sharing a docket draw different candidate ladders.
    await ingest(decisionAt("0T/42/2019", undefined, "cs"));
    await ingest(decisionAt("Nds 12/2021 – č. 4", "golden-4"));
    await ingest(decisionAt("NDS-12-2021-C-4", "golden-5"));

    expect({
      "golden-1": await slugOfDocument("golden-1"),
      "golden-2": await slugOfDocument("golden-2"),
      "golden-3": await slugOfDocument("golden-3"),
      "cs-docket": await storedSlug(
        and(
          eq(caseLawDecisions.caseNumber, "0T/42/2019"),
          eq(caseLawDecisions.language, "cs"),
        ),
      ),
      "golden-4": await slugOfDocument("golden-4"),
      "golden-5": await slugOfDocument("golden-5"),
    }).toEqual({
      "golden-1": "0t-42-2019",
      "golden-2": "0t-42-2019-482dd3cda1eb1de8",
      "golden-3": "0t-42-2019-31499a06d7f572d0",
      "cs-docket": "0t-42-2019-f8ac15e663613342",
      "golden-4": "nds-12-2021-c-4",
      "golden-5": "nds-12-2021-c-4-311d08e9361bdc6e",
    });
  });

  // PGlite serializes the two transactions; the Postgres-gated identity suite
  // runs the same race on concurrent connections.
  test("decisions racing for one base slug both land on distinct deterministic slugs", async () => {
    const log = newLog();
    const racing = recordingDb(log);
    await Promise.all([
      ingest(decisionAt("2Co/9/2022", "race-a"), racing),
      ingest(decisionAt("2Co/9/2022", "race-b"), racing),
    ]);

    const candidate = (publisherId: string) =>
      createCaseLawDecisionSlugCandidate({
        baseSlug: "2co-9-2022",
        identity: `${sourceId}\u0000document\u0000${publisherId}`,
        attempt: 1,
      });
    const slugA = await slugOfDocument("race-a");
    const slugB = await slugOfDocument("race-b");
    expect([slugA, slugB]).toEqual(
      slugA === "2co-9-2022"
        ? ["2co-9-2022", candidate("race-b")]
        : [candidate("race-a"), "2co-9-2022"],
    );
    expect(log.failures).toEqual([]);
  });

  test("a publisher identity taken by a concurrent insert still fails the row write", async () => {
    const publisherId = "identity-race";
    const probe = newLog();
    // The arrivals are left to a page's drain, so the attempt's own
    // transactions are the whole log.
    await ingest(
      decisionAt("3T/5/2023", "identity-probe"),
      recordingDb(probe),
      CITATION_ARRIVAL_DRAIN_OWNER.PAGE,
    );
    // The row write is the last transaction of an insert that met nothing.
    const rowWriteTransaction = probe.started;

    const log = newLog();
    const racing = recordingDb(log, async (started) => {
      if (started !== rowWriteTransaction) {
        return;
      }
      // The same publisher id, stored by another worker between this
      // attempt's read and its row write, under a slug of its own.
      await db
        .update(caseLawDecisions)
        .set({ sourceDocumentId: publisherId, slug: "identity-race-winner" })
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.sourceDocumentId, "identity-probe"),
          ),
        );
    });

    const outcome = await ingest(
      decisionAt("3T/5/2023", publisherId),
      racing,
      CITATION_ARRIVAL_DRAIN_OWNER.PAGE,
    );

    expect(log.failures).toHaveLength(1);
    expect(
      isPgConstraintError(
        log.failures.at(0),
        PG_ERROR.UNIQUE_VIOLATION,
        "case_law_decisions_source_document_idx",
      ),
    ).toBe(true);
    // Reconciled as contention: the second attempt finds and refreshes the
    // stored row rather than inserting a second one.
    expect(outcome).toEqual({
      status: "complete",
      inserted: false,
      kept: "nothing",
      searchVectorFailed: false,
    });
    const rows = await db
      .select({ slug: caseLawDecisions.slug })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          eq(caseLawDecisions.sourceDocumentId, publisherId),
        ),
      );
    expect(rows).toEqual([{ slug: "identity-race-winner" }]);
  });

  test("a docket whose every candidate is taken logs once and halts as before", async () => {
    const caseNumber = "4Cdo/1/2024";
    const baseSlug = createCaseLawDecisionSlug(caseNumber);
    const identity = `${sourceId}\u0000document\u0000exhausted`;
    const taken = CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS;
    // Every candidate the ladder would try, held by another decision.
    await Promise.all(
      taken.map(async (attempt) => {
        const occupant = `occupant-${String(attempt)}`;
        await ingest(decisionAt(`occupant/${occupant}`, occupant));
        await db
          .update(caseLawDecisions)
          .set({
            slug: createCaseLawDecisionSlugCandidate({
              baseSlug,
              identity,
              attempt,
            }),
          })
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              eq(caseLawDecisions.sourceDocumentId, occupant),
            ),
          );
      }),
    );

    const warn = spyOn(logger, "warn");
    try {
      const log = newLog();
      const outcome = await ingest(
        decisionAt(caseNumber, "exhausted"),
        recordingDb(log),
      )
        .then((value) => ({ settled: "resolved" as const, value }))
        .catch((error: unknown) => ({ settled: "rejected" as const, error }));

      expect(outcome.settled).toBe("rejected");
      expect(
        outcome.settled === "rejected" &&
          isPgConstraintError(
            outcome.error,
            PG_ERROR.UNIQUE_VIOLATION,
            "case_law_decisions_slug_uidx",
          ),
      ).toBe(true);
      expect(
        outcome.settled === "rejected" &&
          outcome.error instanceof Error &&
          CaseLawSlugsExhaustedError.is(outcome.error.cause),
      ).toBe(true);
      expect(log.failures).toHaveLength(1);
      expect(await slugOfDocument("exhausted")).toBeUndefined();

      const exhausted = warn.mock.calls.filter(
        ([event]) => event === "case_law.ingestion.slug_candidates_exhausted",
      );
      expect(exhausted).toEqual([
        [
          "case_law.ingestion.slug_candidates_exhausted",
          { sourceId, baseSlug, attempts: taken.length },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  /**
   * Hold a ladder: each candidate but the last as another decision's current
   * slug, the last as a slug another decision gave up.
   */
  const holdLadder = async (
    label: string,
    candidate: (attempt: CaseLawDecisionSlugAllocationAttempt) => string,
  ) => {
    const last =
      CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.at(-1) ??
      panic("A slug ladder has candidates");
    const occupant = (attempt: CaseLawDecisionSlugAllocationAttempt) =>
      `${label}-occupant-${String(attempt)}`;
    const setSlug = async (
      attempt: CaseLawDecisionSlugAllocationAttempt,
      slug: string,
    ) =>
      await db
        .update(caseLawDecisions)
        .set({ slug })
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.sourceDocumentId, occupant(attempt)),
          ),
        );
    await Promise.all(
      CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map(async (attempt) => {
        await ingest(
          decisionAt(`occupant/${occupant(attempt)}`, occupant(attempt)),
        );
        await setSlug(attempt, candidate(attempt));
      }),
    );
    // The last occupant moves on; the trigger keeps its slug as retired.
    await setSlug(last, `${label}-moved-on`);
    expect(
      await db
        .select({ slug: caseLawDecisionRetiredSlugs.slug })
        .from(caseLawDecisionRetiredSlugs)
        .where(eq(caseLawDecisionRetiredSlugs.slug, candidate(last))),
    ).toEqual([{ slug: candidate(last) }]);
  };

  const exhaustedOnce = (
    outcome: Awaited<ReturnType<typeof processDecision>>,
    log: TransactionLog,
  ) => {
    expect(
      outcome.isErr() && CaseLawSlugsExhaustedError.is(outcome.error),
    ).toBe(true);
    // Terminal on the first attempt: contention would retry the write.
    expect(log.failures).toHaveLength(1);
    expect(CaseLawSlugsExhaustedError.is(log.failures.at(0))).toBe(true);
  };

  test("a new decision whose candidates are held, the last one retired, ends as exhaustion", async () => {
    const caseNumber = "7Cdo/1/2024";
    const baseSlug = createCaseLawDecisionSlug(caseNumber);
    await holdLadder("fresh", (attempt) =>
      createCaseLawDecisionSlugCandidate({
        baseSlug,
        identity: `${sourceId}\u0000document\u0000fresh-held`,
        attempt,
      }),
    );

    const log = newLog();
    const outcome = await processDecision({
      input: decisionAt(caseNumber, "fresh-held"),
      observationOrder: 1n,
      sourceId,
      scopedDb: recordingDb(log),
      observedAt: new Date("2026-07-31T12:00:00.000Z"),
    });

    exhaustedOnce(outcome, log);
    expect(await slugOfDocument("fresh-held")).toBeUndefined();
  });

  test("a docket move whose candidates are held, the last one retired, ends as exhaustion", async () => {
    await ingest(decisionAt("8Cdo/1/2024", "moving-held"));
    const moving =
      (
        await db
          .select({ id: caseLawDecisions.id, slug: caseLawDecisions.slug })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceDocumentId, "moving-held"))
      ).at(0) ?? panic("Missing the decision whose docket moves");
    const movedTo = "8Cdo/2/2024";
    const baseSlug = createCaseLawDecisionSlug(movedTo);
    // The refresh draws its ladder from the stored decision's id.
    await holdLadder("moving", (attempt) =>
      createCaseLawDecisionSlugCandidate({
        baseSlug,
        identity: moving.id,
        attempt,
      }),
    );

    const log = newLog();
    const outcome = await processDecision({
      input: decisionAt(movedTo, "moving-held"),
      observationOrder: 2n,
      sourceId,
      scopedDb: recordingDb(log),
      observedAt: new Date("2026-07-31T12:01:00.000Z"),
    });

    exhaustedOnce(outcome, log);
    expect(await slugOfDocument("moving-held")).toBe(moving.slug);
  });
});
