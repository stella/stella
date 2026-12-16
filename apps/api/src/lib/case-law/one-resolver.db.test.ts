import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import {
  DEFAULT_SEARCH_EXCERPT,
  DEFAULT_SEARCH_SORT,
} from "@stll/api-contract/search";
import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { compareCodeUnit } from "@stll/collation";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import {
  caseLawCitations,
  caseLawDecisionCitationStatsState,
  caseLawDecisions,
  caseLawRemovedDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { readCitationGraphFacts } from "@/api/handlers/case-law/analysis/significance";
import { CITATION_KIND } from "@/api/handlers/case-law/citation-kind";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  listDecisionCitationsHandler,
  listLeadingCitationsHandler,
  summarizeDecisionCitationsHandler,
} from "@/api/handlers/case-law/decisions/citation-graph";
import { caseLawSearchPlan } from "@/api/handlers/case-law/decisions/search";
import { readDecisionCountries } from "@/api/handlers/chat/tools/corpus-resource-countries";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { recomputeDecisionCitationAuthority } from "@/api/lib/case-law/citation-authority";
import type { CitationDirection } from "@/api/lib/case-law/citation-vocabulary";
import { readCitedDecisions } from "@/api/lib/case-law/cited-decision-reads";
import {
  DECISION_ABSORBED_ROWS_MAX,
  DECISION_ABSORPTION_KIND,
  isDecisionAbsorptionSql,
  metadataWithDecisionAbsorption,
  readDecisionAbsorption,
} from "@/api/lib/case-law/decision-absorption";
import { readPublicDecisionBadges } from "@/api/lib/case-law/decision-badges";
import {
  listIncomingDecisionCitations,
  listOutgoingDecisionCitationRoutes,
  listOutgoingDecisionCitations,
} from "@/api/lib/case-law/decision-citations";
import { readDecisionReviewsByIds } from "@/api/lib/case-law/decision-reviews";
import { readPublicDecisionSummaries } from "@/api/lib/case-law/decision-summaries";
import { readDecisionWork } from "@/api/lib/case-law/decision-work";
import { readPreferredLanguageVersionIds } from "@/api/lib/case-law/language-alternates";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import {
  decisionIdOf,
  readPendingTextCountsBySource,
  resolvedDecisionIdForTesting,
  resolveDecisionIds,
  withRedistributableSubject,
} from "@/api/lib/case-law/public-subject";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { readPublishedDecisionTextStates } from "@/api/lib/case-law/published-decision-text-states";
import { readCaseLawPassagePointersTx } from "@/api/lib/legal-search/corpus-passage-reader";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { readSearchPreview } from "@/api/lib/search/preview";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestCaseLawReader,
  createTestWithdrawalCopyReader,
} from "@/api/tests/helpers/withdrawn-copy-reader";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * Every read by decision id follows an absorbed row to the decision it went
 * into, through the one resolver, and every count treats the row as part of
 * that decision. The absorbed rows here carry no text of their own and keep
 * `text_withdrawn_at` empty unless a case says, so a count cannot tell them
 * apart by a withdrawal.
 */

// timeout: PGlite applies every migration in this file's first hook
setDefaultTimeout(120_000);

const clock = createTestClock();
let testDb: TestDatabase;
const caseLawDb = createTestCaseLawReader(() => testDb);
const readCopies = createTestWithdrawalCopyReader(() => testDb);

const sourceId = createSafeId<"caseLawSource">();
/** A published decision holding its text. */
const holderId = createSafeId<"caseLawDecision">();
/** A textless row absorbed into the holder as its reasons. */
const absorbedId = createSafeId<"caseLawDecision">();
/** A second row absorbed into the holder. */
const secondAbsorbedId = createSafeId<"caseLawDecision">();
/** A decision whose text was taken back, and a row absorbed into it. */
const withdrawnHolderId = createSafeId<"caseLawDecision">();
const intoWithdrawnId = createSafeId<"caseLawDecision">();
/** A row absorbed into a decision that is gone. */
const orphanId = createSafeId<"caseLawDecision">();
/** Decisions taken down while rows stay absorbed into them, and those rows. */
const removedHolderId = createSafeId<"caseLawDecision">();
const intoRemovedId = createSafeId<"caseLawDecision">();
const redactedHolderId = createSafeId<"caseLawDecision">();
const intoRedactedId = createSafeId<"caseLawDecision">();
/** A listing-only row still awaiting its text. */
const awaitingId = createSafeId<"caseLawDecision">();
/** A decision citing the absorbed row by the row's own id. */
const citingId = createSafeId<"caseLawDecision">();

const decisionIds = [
  holderId,
  absorbedId,
  secondAbsorbedId,
  withdrawnHolderId,
  intoWithdrawnId,
  orphanId,
  removedHolderId,
  intoRemovedId,
  redactedHolderId,
  intoRedactedId,
  awaitingId,
  citingId,
];

const decisionRow = (id: SafeId<"caseLawDecision">, caseNumber: string) => ({
  id,
  sourceId,
  caseNumber,
  court: "Test Court",
  country: "CZE",
  language: "cs",
});

/** Absorbs `id` into `into` as its reasons. */
const absorb = async (
  id: SafeId<"caseLawDecision">,
  into: SafeId<"caseLawDecision">,
) => {
  await testDb
    .update(caseLawDecisions)
    .set({
      metadata: metadataWithDecisionAbsorption(
        metadataMarkedListingOnly(caseLawDecisions.metadata),
        {
          decisionId: into,
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          sourceDocumentId: `syn-reasons-${id}`,
        },
      ),
    })
    .where(eq(caseLawDecisions.id, id));
};

/** Drops the record and keeps the row listing-only, as a release may. */
const dropRecord = async (id: SafeId<"caseLawDecision">) => {
  await testDb
    .update(caseLawDecisions)
    .set({
      metadata: sql`${caseLawDecisions.metadata} - '_stellaAbsorbedInto'`,
    })
    .where(eq(caseLawDecisions.id, id));
};

beforeAll(async () => {
  testDb = await getTestDb();
  // Migrations create the configuration headlines are cut with; the schema
  // push does not, and another file of this process may have.
  await testDb.execute(sql`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'stella_unaccent') THEN
        CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple);
      END IF;
    END $$`);
  await testDb.insert(caseLawSources).values(
    caseLawSourceRow({
      adapterKey: `one-resolver-${sourceId}`,
      descriptor: {
        allowsDerivedAi: true,
        allowsRedistribution: true,
        attribution: null,
        license: "public-domain",
      },
      id: sourceId,
      name: "One resolver fixture",
    }),
  );
  await testDb.insert(caseLawDecisions).values([
    {
      ...decisionRow(holderId, "Holder 1"),
      slug: `holder-${holderId}`,
      fulltext: "Soud rozhodl takto.",
    },
    decisionRow(absorbedId, "Holder 1 copy"),
    decisionRow(secondAbsorbedId, "Holder 1 second copy"),
    {
      ...decisionRow(withdrawnHolderId, "Withdrawn 1"),
      fulltext: "Text vzat zpět.",
      textWithdrawnAt: new Date(clock.now()),
    },
    decisionRow(intoWithdrawnId, "Withdrawn 1 copy"),
    decisionRow(orphanId, "Orphan 1"),
    { ...decisionRow(removedHolderId, "Removed 1"), fulltext: "Text." },
    decisionRow(intoRemovedId, "Removed 1 copy"),
    { ...decisionRow(redactedHolderId, "Redacted 1"), fulltext: "Text." },
    decisionRow(intoRedactedId, "Redacted 1 copy"),
    {
      ...decisionRow(awaitingId, "Awaiting 1"),
      metadata: metadataMarkedListingOnly(sql`'{}'::jsonb`),
    },
    { ...decisionRow(citingId, "Citing 1"), fulltext: "Viz Holder 1." },
  ]);
  await absorb(absorbedId, holderId);
  await absorb(secondAbsorbedId, holderId);
  await absorb(intoWithdrawnId, withdrawnHolderId);
  await absorb(orphanId, createSafeId<"caseLawDecision">());
  await absorb(intoRemovedId, removedHolderId);
  await absorb(intoRedactedId, redactedHolderId);
});

afterAll(async () => {
  await testDb
    .delete(caseLawRemovedDecisions)
    .where(inArray(caseLawRemovedDecisions.decisionId, decisionIds));
  await testDb
    .delete(caseLawCitations)
    .where(inArray(caseLawCitations.citingDecisionId, decisionIds));
  await testDb
    .delete(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, decisionIds));
  await releaseTestDb();
});

describe("the resolver", () => {
  test("an absorbed id resolves to the decision it went into, one hop", async () => {
    const resolutions = await caseLawDb(
      async (tx) =>
        await resolveDecisionIds(tx, [absorbedId, holderId, orphanId]),
    );
    expect(resolutions.get(absorbedId)).toMatchObject({
      requestedId: absorbedId,
      decisionId: holderId,
      hop: {
        absorbedId,
        decisionId: holderId,
        anchorPrefix: `reasons-syn-reasons-${absorbedId}-`,
      },
    });
    expect(resolutions.get(holderId)).toEqual({
      requestedId: holderId,
      decisionId: resolvedDecisionIdForTesting(holderId),
      hop: null,
    });
    // The record is followed as written; readers gate the decision it names.
    expect(resolutions.get(orphanId)?.hop).not.toBeNull();
  });
});

describe("reads by decision id", () => {
  test("a scoped read's country is the country of the decision it reads", async () => {
    const countries = await readDecisionCountries(
      [absorbedId, holderId, orphanId, "not-a-uuid"],
      caseLawDb,
    );
    expect(Object.fromEntries(countries)).toEqual({
      [absorbedId]: "CZE",
      [holderId]: "CZE",
    });
  });

  test("an absorbed id carries the text state of the decision it went into", async () => {
    const states = await readPublishedDecisionTextStates(
      [absorbedId, holderId],
      caseLawDb,
    );
    expect(states.get(absorbedId)).toBeDefined();
    expect(states.get(absorbedId)).toEqual(states.get(holderId));
  });

  test("a summary asked for by an absorbed id is the decision's, under the id asked for", async () => {
    const summaries = await readPublicDecisionSummaries({
      caseLawDb,
      decisionIds: [absorbedId, holderId, orphanId],
    });
    expect(
      summaries.map(({ requestedId, id, caseNumber }) => ({
        requestedId,
        id,
        caseNumber,
      })),
    ).toEqual([
      { requestedId: absorbedId, id: holderId, caseNumber: "Holder 1" },
      { requestedId: holderId, id: holderId, caseNumber: "Holder 1" },
    ]);
  });

  test("reviews asked for by an absorbed id are the decision's, under the id asked for", async () => {
    const reviews = await readDecisionReviewsByIds({
      caseLawDb,
      decisionIds: [absorbedId, holderId],
    });
    // Read on the published holder, appeals are extracted and none link it.
    // Read on the unpublished row itself they would be `not_read`.
    expect(reviews.get(holderId)?.status).toBe("none_found");
    expect(reviews.get(absorbedId)).toEqual(reviews.get(holderId));
  });

  test("a badge and a cited decision asked for by an absorbed id are the decision's", async () => {
    const badges = await readPublicDecisionBadges({
      caseLawDb,
      decisionIds: [absorbedId, holderId, orphanId, awaitingId],
      readCourtWeights: async () => courtWeightMapFromSeed(),
    });
    expect(
      new Map([...badges.unwrap()].map(([id, badge]) => [id, badge.id])),
    ).toEqual(
      new Map([
        [absorbedId, holderId],
        [holderId, holderId],
      ]),
    );
    const cited = await readCitedDecisions(
      [absorbedId, holderId, orphanId, awaitingId],
      caseLawDb,
    );
    expect(new Map([...cited].map(([id, found]) => [id, found.id]))).toEqual(
      new Map<string, SafeId<"caseLawDecision">>([
        [absorbedId, holderId],
        [holderId, holderId],
      ]),
    );
  });

  test("a search hit's preview opens the decision the hit's row went into", async () => {
    const previewOf = async (resultId: string) =>
      (
        await readSearchPreview(
          {
            query: "rozhodl",
            resultId,
            type: "case-law",
            // A case-law preview reads no tenant data.
            organizationId: toSafeId<"organization">("org_preview"),
            userId: toSafeId<"user">("user_preview"),
            accessibleWorkspaceIds: [],
          },
          transactionScopedDb(testDb),
        )
      ).unwrap();
    const held = await previewOf(holderId);
    expect(held?.type === "plain-text" ? held.content : held).toContain(
      "Holder 1 ",
    );
    expect(await previewOf(absorbedId)).toEqual(held);
    expect(await previewOf(absorbedId.toUpperCase())).toEqual(held);
    expect(await previewOf(orphanId)).toBeNull();
  });

  test("a search hit's passage is read from the decision the hit's row went into", async () => {
    const pointers = await transactionScopedDb(testDb)(
      async (tx) =>
        await readCaseLawPassagePointersTx(tx, [
          holderId,
          absorbedId,
          orphanId,
          intoWithdrawnId,
        ]),
    );
    const held =
      pointers.find(({ documentId }) => documentId === holderId) ??
      panic("The decision itself has a payload");
    expect(held.anchorPrefix).toBe("");
    expect(pointers).toEqual([
      held,
      {
        ...held,
        documentId: absorbedId,
        anchorPrefix: `${DECISION_SUPPLEMENT_KIND.REASONS}-syn-reasons-${absorbedId}-`,
      },
    ]);
  });

  test("the version in a preferred language is the decision's, under the id asked for", async () => {
    const versionId = createSafeId<"caseLawDecision">();
    const languageGroupKey = `one-resolver-${versionId}`;
    await testDb.insert(caseLawDecisions).values({
      ...decisionRow(versionId, "Holder 1 (en)"),
      fulltext: "The court held.",
      language: "en",
      languageGroupKey,
    });
    await testDb
      .update(caseLawDecisions)
      .set({ languageGroupKey })
      .where(eq(caseLawDecisions.id, holderId));

    const versions = await readPreferredLanguageVersionIds({
      caseLawDb,
      decisionIds: [absorbedId, holderId, orphanId],
      language: "en",
    });
    expect(new Map(versions)).toEqual(
      new Map<string, string>([
        [absorbedId, versionId],
        [holderId, versionId],
      ]),
    );

    await testDb
      .update(caseLawDecisions)
      .set({ languageGroupKey: null })
      .where(eq(caseLawDecisions.id, holderId));
    await testDb
      .delete(caseLawDecisions)
      .where(eq(caseLawDecisions.id, versionId));
  });
});

describe("withdrawal", () => {
  test("is read on the decision an id opens, whatever the row's own mark", async () => {
    const projection = await readCopies({
      values: null,
      decisionIds: [absorbedId, intoWithdrawnId, orphanId, holderId],
    });
    const withdrawn = [absorbedId, intoWithdrawnId, orphanId, holderId].filter(
      (id) => projection.marker(null, id) !== null,
    );
    // The row absorbed into a withdrawn decision carries no mark of its own
    // and is masked with the decision. The orphan's record leads to no
    // decision, so its own unmarked row decides: shown.
    expect(new Set(withdrawn)).toEqual(new Set([intoWithdrawnId]));
  });

  test("a copy saved through an absorbed row is masked once the decision it names is redacted or removed", async () => {
    const takenDown = [intoRemovedId, intoRedactedId];
    const maskedOf = async () => {
      const projection = await readCopies({
        values: null,
        decisionIds: takenDown,
      });
      return takenDown.filter((id) => projection.marker(null, id) !== null);
    };
    expect(await maskedOf()).toEqual([]);

    // A redaction erases the payload with the mark.
    await testDb
      .update(caseLawDecisions)
      .set({
        redactedAt: new Date(clock.now()),
        fulltext: null,
        sections: null,
        documentAst: null,
        contentHash: null,
        sourceRaw: null,
      })
      .where(eq(caseLawDecisions.id, redactedHolderId));
    // As the removal owner does: the row goes, its tombstone stays, in one
    // transaction. The absorbed row keeps its record and its clean status.
    await testDb.transaction(async (tx) => {
      await tx
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.id, removedHolderId));
      await tx
        .insert(caseLawRemovedDecisions)
        .values({ decisionId: removedHolderId });
    });

    expect(new Set(await maskedOf())).toEqual(new Set(takenDown));

    // The row stays absorbed through the takedown, so ending it shows the
    // decision through the row again; the removed decision stays withdrawn.
    await testDb
      .update(caseLawDecisions)
      .set({ redactedAt: null })
      .where(eq(caseLawDecisions.id, redactedHolderId));
    expect(await maskedOf()).toEqual([intoRemovedId]);
  });

  test("a redacted absorbed row is masked while the decision it went into is published", async () => {
    const marked = async () => {
      const projection = await readCopies({
        values: null,
        decisionIds: [secondAbsorbedId, holderId],
      });
      return [secondAbsorbedId, holderId].filter(
        (id) => projection.marker(null, id) !== null,
      );
    };
    const take = async (
      values: Partial<typeof caseLawDecisions.$inferInsert>,
    ) => {
      await testDb
        .update(caseLawDecisions)
        .set(values)
        .where(eq(caseLawDecisions.id, secondAbsorbedId));
    };
    const at = new Date(clock.now());

    // A withdrawal of the row's text is the absorption itself: the text
    // stands in the decision, so nothing is masked.
    await take({ textWithdrawnAt: at });
    expect(await marked()).toEqual([]);
    // A redaction takes the row down on its own account.
    await take({ redactedAt: at });
    try {
      expect(await marked()).toEqual([secondAbsorbedId]);
    } finally {
      await take({ redactedAt: null, textWithdrawnAt: null });
    }
    expect(await marked()).toEqual([]);
  });
});

describe("counts", () => {
  test("an absorbed row awaits no text", async () => {
    const counts = await caseLawDb(
      async (tx) => await readPendingTextCountsBySource(tx, [sourceId]),
    );
    // The awaiting row alone: the absorbed rows are textless and listing-only
    // too, but the decisions they went into hold their text.
    expect(counts).toEqual([{ sourceId, pendingTextCount: 1 }]);
  });

  test("the population projection leaves an absorbed row out of the pending-text bucket", async () => {
    const pendingOf = async (id: SafeId<"caseLawDecision">) => {
      const rows = await testDb.execute<{ pending: boolean }>(sql`
        SELECT public.case_law_population_buckets(d) @> '[{"kind": "pending-text"}]'::jsonb AS pending
          FROM public.case_law_decisions d
         WHERE d.id = ${id}`);
      return rows.rows.at(0)?.pending;
    };
    expect(await pendingOf(awaitingId)).toBe(true);
    expect(await pendingOf(absorbedId)).toBe(false);
  });

  /** The citing decision's citations, replaced by one per cited id. */
  const cite = async (...cited: readonly SafeId<"caseLawDecision">[]) => {
    await testDb
      .delete(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, citingId));
    if (cited.length === 0) {
      return;
    }
    await testDb.insert(caseLawCitations).values(
      cited.map((citedDecisionId, sectionIndex) => ({
        id: createSafeId<"caseLawCitation">(),
        citingDecisionId: citingId,
        citedDecisionId,
        citationText: `Mention ${sectionIndex}`,
        kind: CITATION_KIND.PRECEDENT,
        sectionIndex,
      })),
    );
  };

  const withSubject = async <T>(
    id: SafeId<"caseLawDecision">,
    read: (subject: RedistributableDecisionSubject) => Promise<T>,
  ): Promise<T> =>
    (await withRedistributableSubject(
      caseLawDb,
      "search",
      { kind: "id", id },
      read,
    )) ?? panic("expected a public decision");

  /** What a decision's page shows of one direction: totals, list, leaders. */
  const pageOf = async (
    id: SafeId<"caseLawDecision">,
    direction: CitationDirection,
  ) =>
    await withSubject(id, async (subject) => {
      const summary = await summarizeDecisionCitationsHandler({ subject });
      const list = await listDecisionCitationsHandler({
        subject,
        query: { direction },
      });
      const leading = await listLeadingCitationsHandler({
        subject,
        query: { direction },
      });
      return {
        total: Object.values(summary[direction]).reduce(
          (sum, count) => sum + count,
          0,
        ),
        listed:
          "items" in list
            ? list.items.map((item) => item.decision?.id ?? null)
            : panic("expected a citation page"),
        leading: leading.items.map((item) => item.decision.id),
      };
    });

  /** The stored citation figures a search hit on the holder carries. */
  const searchHitOf = async (id: SafeId<"caseLawDecision">) => {
    const plan = caseLawSearchPlan({
      identityIds: [id],
      body: { country: "CZE", query: "Holder" },
      configs: [
        {
          languages: ["cs"],
          regconfig: "simple",
          includeDefault: false,
          useUnaccent: false,
        },
      ],
      courtWeights: courtWeightMapFromSeed(),
      excerpt: DEFAULT_SEARCH_EXCERPT,
      limit: 1,
      parsedCursor: null,
      queryUsed: "Holder",
      sort: DEFAULT_SEARCH_SORT,
    });
    const hits = await testDb.execute<{
      citation_authority: number | null;
      citation_count: number | null;
    }>(plan.hits);
    return hits.rows.at(0) ?? panic("The holder is a hit");
  };

  /** The citation figures stored on the holder. */
  const storedFiguresOf = async (id: SafeId<"caseLawDecision">) =>
    (
      await testDb
        .select({
          citation_authority: caseLawDecisions.citationAuthority,
          citation_count: caseLawDecisions.citationCount,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id))
    ).at(0) ?? panic("The holder is stored");

  /** The figures the ranking sweep stores on the holder. */
  const sweptFiguresOf = async (id: SafeId<"caseLawDecision">) => {
    await testDb.transaction(
      async (tx) =>
        await recomputeDecisionCitationAuthority(tx, {
          decisionId: id,
          now: { type: "pinned", at: new Date("2026-06-01T00:00:00Z") },
          courtWeightEntries: [],
        }),
    );
    return await storedFiguresOf(id);
  };

  const setStats = async (status: "exact" | "absent") => {
    await testDb
      .delete(caseLawDecisionCitationStatsState)
      .where(eq(caseLawDecisionCitationStatsState.decisionId, citingId));
    if (status === "exact") {
      await testDb.execute(
        sql`SELECT refresh_decision_citation_stats(${citingId}::uuid)`,
      );
    }
  };

  const CITED_ONCE = {
    total: 1,
    listed: [holderId],
    leading: [holderId],
  };

  test.each([
    { named: "the absorbed row alone", cited: [absorbedId] },
    { named: "the decision alone", cited: [holderId] },
    {
      named: "the decision and the absorbed row",
      cited: [holderId, absorbedId],
    },
    {
      named: "the absorbed row and the decision",
      cited: [absorbedId, holderId],
    },
    {
      named: "two rows absorbed into it",
      cited: [absorbedId, secondAbsorbedId],
    },
    {
      named: "the decision and both rows",
      cited: [secondAbsorbedId, holderId, absorbedId],
    },
  ])("a host citing $named counts once, everywhere", async ({ cited }) => {
    await cite(...cited);
    for (const stats of ["exact", "absent"] as const) {
      await setStats(stats);
      expect(await pageOf(citingId, "outgoing")).toEqual(CITED_ONCE);
    }
    const incoming = await pageOf(holderId, "incoming");
    expect(incoming.total).toBe(1);
    expect(incoming.listed).toEqual([citingId]);
    expect((await sweptFiguresOf(holderId)).citation_count).toBe(1);
    expect((await searchHitOf(holderId)).citation_count).toBe(1);
  });

  test("a work holds every row absorbed into its decision", async () => {
    const added = Array.from({ length: DECISION_ABSORBED_ROWS_MAX - 2 }, () =>
      createSafeId<"caseLawDecision">(),
    );
    await testDb
      .insert(caseLawDecisions)
      .values(added.map((id, index) => decisionRow(id, `Further ${index}`)));
    const workOf = async () =>
      await withSubject(
        holderId,
        async (subject) => await readDecisionWork(subject.tx, subject.id),
      );
    const expected = (ids: readonly SafeId<"caseLawDecision">[]) => ({
      subjectId: holderId,
      manifestationIds: [holderId, ...ids].toSorted(compareCodeUnit),
      absorbedIds: ids.toSorted(compareCodeUnit),
    });
    try {
      for (const id of added) {
        await absorb(id, holderId);
      }
      const all = [absorbedId, secondAbsorbedId, ...added];
      expect(all).toHaveLength(DECISION_ABSORBED_ROWS_MAX);
      expect(await workOf()).toEqual(expected(all));
    } finally {
      await testDb
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, added));
    }
  });

  test("a row whose record is not valid fails every read of the work, and none goes on without it", async () => {
    // The citing decision's own work is whole; the row stands in the work of
    // the decision its citation of the other absorbed row opens.
    await cite(absorbedId);
    await setStats("absent");
    const ownWork = async () =>
      await withSubject(
        holderId,
        async (subject) => await readDecisionWork(subject.tx, subject.id),
      );
    const reads = [
      ownWork,
      async () =>
        await withSubject(
          citingId,
          async (subject) =>
            await summarizeDecisionCitationsHandler({ subject }),
        ),
      async () =>
        await withSubject(
          citingId,
          async (subject) =>
            await listDecisionCitationsHandler({
              subject,
              query: { direction: "outgoing" },
            }),
        ),
      async () =>
        await withSubject(
          citingId,
          async ({ id, tx, countries }) =>
            await listOutgoingDecisionCitations({
              tx,
              countries,
              work: await readDecisionWork(tx, id),
              cursor: undefined,
            }),
        ),
    ];
    const invalid = `invalid absorption record of decision ${secondAbsorbedId}`;
    const failureOf = async (read: () => Promise<unknown>) => {
      const error = await rejectionOf(read());
      const messages: string[] = [];
      for (
        let cause: unknown = error;
        cause instanceof Error;
        cause = cause.cause
      ) {
        messages.push(cause.message);
      }
      return messages.join("\n");
    };
    try {
      await testDb
        .update(caseLawDecisions)
        .set({
          metadata: sql`jsonb_set(${caseLawDecisions.metadata}, '{_stellaAbsorbedInto,kind}', '"unknown"')`,
        })
        .where(eq(caseLawDecisions.id, secondAbsorbedId));
      for (const read of reads) {
        expect(await failureOf(read)).toContain(invalid);
      }
    } finally {
      await absorb(secondAbsorbedId, holderId);
    }
    for (const read of reads) {
      await read();
    }
    expect((await ownWork()).absorbedIds).toContain(secondAbsorbedId);
  });

  test("a record is valid in a statement exactly when it is valid read out", async () => {
    const MISSING = Symbol("missing");
    const values = {
      decisionId: [holderId, MISSING, null, 5],
      kind: [
        DECISION_SUPPLEMENT_KIND.REASONS,
        DECISION_ABSORPTION_KIND.SAME_DOCUMENT,
        MISSING,
        null,
        "unknown",
        ["x"],
      ],
      sourceDocumentId: ["syn", MISSING, 1],
      outerAnchorPrefix: [MISSING, "reasons-1-", null, 3],
    };
    const records: unknown[] = [null, "text", 7, [], {}];
    for (const decisionId of values.decisionId) {
      for (const kind of values.kind) {
        for (const sourceDocumentId of values.sourceDocumentId) {
          for (const outerAnchorPrefix of values.outerAnchorPrefix) {
            records.push(
              Object.fromEntries(
                Object.entries({
                  decisionId,
                  kind,
                  sourceDocumentId,
                  outerAnchorPrefix,
                }).filter(([, value]) => value !== MISSING),
              ),
            );
          }
        }
      }
    }
    const answers = await testDb.execute<{ valid: boolean }>(sql`
      SELECT ${isDecisionAbsorptionSql(sql`stored.record`)} AS valid
        FROM jsonb_array_elements(${JSON.stringify(records)}::text::jsonb)
             WITH ORDINALITY AS stored (record, position)
       ORDER BY stored.position`);
    const expected = records.map(
      (record) => readDecisionAbsorption(record) !== null,
    );
    expect(answers.rows.map(({ valid }) => valid)).toEqual(expected);
    expect(new Set(expected).size).toBe(2);
  });

  test("a decision is not counted until the sweep has passed it, and then at zero too", async () => {
    await cite();
    await testDb
      .update(caseLawDecisions)
      .set({ citationCount: null })
      .where(eq(caseLawDecisions.id, holderId));
    const pageCount = async () =>
      (
        await withSubject(
          holderId,
          async (subject) =>
            await summarizeDecisionCitationsHandler({ subject }),
        )
      ).incomingCount;
    expect((await searchHitOf(holderId)).citation_count).toBeNull();
    expect(await pageCount()).toBe("not_counted");
    expect((await sweptFiguresOf(holderId)).citation_count).toBe(0);
    expect((await searchHitOf(holderId)).citation_count).toBe(0);
    expect(await pageCount()).toBe(0);
  });

  test("a search hit carries the stored count and ranking signal, whatever they count", async () => {
    for (const cited of [
      [],
      [absorbedId],
      [holderId, holderId],
      [holderId, absorbedId, secondAbsorbedId],
    ]) {
      await cite(...cited);
      const stored = await sweptFiguresOf(holderId);
      expect(stored.citation_count === 0).toBe(cited.length === 0);
      expect(stored.citation_authority === 0).toBe(cited.length === 0);
      expect(await searchHitOf(holderId)).toMatchObject(stored);
    }
  });

  test("the significance graph of an absorbed id is the decision's, each citing decision once", async () => {
    await cite(absorbedId, holderId);
    resetPublicCaseLawConfigForTesting();
    const factsOf = async (id: SafeId<"caseLawDecision">) =>
      await caseLawDb(async (tx) => {
        const resolution = (await resolveDecisionIds(tx, [id])).get(id);
        return await readCitationGraphFacts({
          tx,
          decisionId:
            resolution?.decisionId ?? panic("Every named id resolves"),
        });
      });
    const facts = await factsOf(absorbedId);
    expect(facts).toMatchObject({
      decisionId: holderId,
      citedByCount: 1,
      citingDecisionIds: [citingId],
    });
    expect(await factsOf(holderId)).toEqual(facts);
    resetPublicCaseLawConfigForTesting();
  });

  test("a citation of an absorbed row counts for nothing while its decision is not published", async () => {
    await cite(orphanId, intoRemovedId);
    for (const stats of ["exact", "absent"] as const) {
      await setStats(stats);
      expect(await pageOf(citingId, "outgoing")).toEqual({
        total: 0,
        listed: [],
        leading: [],
      });
    }
  });

  test("a citation of a row whose record is gone counts for nothing", async () => {
    await cite(absorbedId);
    await setStats("exact");
    await dropRecord(absorbedId);
    try {
      expect((await pageOf(citingId, "outgoing")).total).toBe(0);
    } finally {
      await absorb(absorbedId, holderId);
    }
    expect((await pageOf(citingId, "outgoing")).total).toBe(1);
  });

  /** Runs `read` while the holder's country is not on the public list. */
  const withHolderNotPublic = async <T>(read: () => Promise<T>): Promise<T> => {
    const setCountry = async (country: string) => {
      await testDb
        .update(caseLawDecisions)
        .set({ country })
        .where(eq(caseLawDecisions.id, holderId));
    };
    await setCountry("XAA");
    try {
      return await read();
    } finally {
      await setCountry("CZE");
    }
  };

  /** One direction's citations of the citing decision as its text reads them. */
  const textReadOf = async (direction: CitationDirection) =>
    await withSubject(citingId, async ({ id, tx, countries }) => {
      const options = { tx, countries, cursor: undefined };
      const work = await readDecisionWork(tx, id);
      if (direction === "incoming") {
        const incoming = await listIncomingDecisionCitations({
          ...options,
          work,
        });
        return "items" in incoming
          ? incoming.items.map(({ citingDecisionId }) => citingDecisionId)
          : panic("expected a citation page");
      }
      const outgoing = await listOutgoingDecisionCitations({
        ...options,
        work,
      });
      const routes = await listOutgoingDecisionCitationRoutes({
        ...options,
        decisionId: decisionIdOf(id),
      });
      return "items" in outgoing && "items" in routes
        ? {
            once: outgoing.items.map((item) => item.citedDecisionId),
            each: routes.items.map((item) => [item.citedDecisionId, item.url]),
          }
        : panic("expected citation pages");
    });

  test.each([
    { named: "the absorbed row", cited: [absorbedId] },
    { named: "the decision", cited: [holderId] },
    {
      named: "the decision and the absorbed row",
      cited: [holderId, absorbedId],
    },
    {
      named: "two rows absorbed into it",
      cited: [absorbedId, secondAbsorbedId],
    },
  ])(
    "a host citing $named of a country not public yet shows the text once, unlinked",
    async ({ cited }) => {
      await cite(...cited);
      await withHolderNotPublic(async () => {
        for (const stats of ["exact", "absent"] as const) {
          await setStats(stats);
          expect(await pageOf(citingId, "outgoing")).toEqual({
            total: 1,
            listed: [null],
            leading: [],
          });
        }
        expect(await textReadOf("outgoing")).toEqual({
          once: [null],
          each: cited.map(() => [null, null]),
        });
      });
    },
  );

  test("a citation an absorbed row states shows where its decision is public, and nowhere else", async () => {
    await cite();
    const id = createSafeId<"caseLawCitation">();
    await testDb.insert(caseLawCitations).values({
      id,
      citingDecisionId: absorbedId,
      citedDecisionId: citingId,
      citationText: "Mention",
      kind: CITATION_KIND.PRECEDENT,
      sectionIndex: 0,
    });
    const shown = async () => ({
      listed: (await pageOf(citingId, "incoming")).listed,
      read: await textReadOf("incoming"),
    });
    try {
      expect(await shown()).toEqual({ listed: [holderId], read: [holderId] });
      expect(await withHolderNotPublic(shown)).toEqual({
        listed: [],
        read: [],
      });
    } finally {
      await testDb.delete(caseLawCitations).where(eq(caseLawCitations.id, id));
    }
  });

  test("the reader places every mention its own text prints", async () => {
    await cite(holderId, absorbedId);
    const routes = await withSubject(
      citingId,
      async ({ id, tx, countries }) =>
        await listOutgoingDecisionCitationRoutes({
          decisionId: decisionIdOf(id),
          tx,
          countries,
          cursor: undefined,
        }),
    );
    expect(
      "items" in routes
        ? routes.items.map(({ citedDecisionId }) => citedDecisionId)
        : routes,
    ).toEqual([holderId, holderId]);
  });
});
