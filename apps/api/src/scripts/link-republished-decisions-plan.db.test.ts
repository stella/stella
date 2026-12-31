import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { compareCodeUnit } from "@stll/collation";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitations,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  type CaseLawDecisionAliasPairKind,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { drainCitationArrivals } from "@/api/handlers/case-law/citation-arrivals";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import { resolveCitationBatch } from "@/api/lib/case-law/citation-resolution";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { writeDecisionResolution } from "@/api/lib/case-law/decision-resolution-write";
import {
  applyRepublishedDecisionBatch,
  type DecisionAliasPair,
  type ReadPartHosts,
  type RepublishedDecisionCandidate,
  reverseRepublishedDecisionBatch,
  selectRepublishedDecisionCandidates,
  selectRepublishedDecisionReport,
  SOURCE_AUTHORITY,
} from "@/api/scripts/link-republished-decisions-plan";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { drainTestCitationKeyReopens } from "@/api/tests/helpers/citation-key-reopen";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const REPUBLISHED = {
  type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
} as const;

type TestTransaction = Parameters<
  Parameters<ReturnType<typeof drizzle>["transaction"]>[0]
>[0];

/** A batch's transaction, admitted to the graph exclusively as the run admits it. */
const inGraph = async <T>(
  database: ReturnType<typeof drizzle>,
  run: (tx: ExclusiveCitationGraphTransaction<TestTransaction>) => Promise<T>,
): Promise<T> =>
  await runExclusiveCitationGraphTransaction(
    database.transaction.bind(database),
    run,
  );

const courtSource = createSafeId<"caseLawSource">();
const republisherSource = createSafeId<"caseLawSource">();
const canonicalId = createSafeId<"caseLawDecision">();
const retiredId = createSafeId<"caseLawDecision">();

beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
  },
  { timeout: 120_000 },
);

// A projection generation changes which decision writes can commit. Restore
// the database before seeding so every test starts with the same guards.
beforeEach(async () => {
  await client.exec(`
    TRUNCATE TABLE case_law_sources, case_law_decisions, case_law_citation_arrivals,
      case_law_citation_key_reopens, corpus_index_generations, corpus_index_projection_states CASCADE
  `);
  await db.insert(caseLawSources).values([
    { id: courtSource, adapterKey: ADAPTER_KEYS.PL_TK, name: "Court" },
    {
      id: republisherSource,
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      name: "Republisher",
    },
  ]);
  const common = {
    country: "POL",
    court: "Trybunał Konstytucyjny",
    language: "pl",
    caseNumber: "SK 14/11",
    docketFamilyKey: "sk:14:11",
    decisionDate: "2012-07-18",
    decisionType: "wyrok",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...common,
      id: canonicalId,
      sourceId: courtSource,
      sourceDocumentId: "court-1",
      createdAt: new Date("2020-01-01"),
    },
    {
      ...common,
      id: retiredId,
      sourceId: republisherSource,
      sourceDocumentId: "publisher-1",
      createdAt: new Date("2019-01-01"),
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values([
    {
      sourceId: courtSource,
      sourceDocumentId: "court-1",
      decisionId: canonicalId,
      sourceRawS3Key: "raw/court",
    },
    {
      sourceId: republisherSource,
      sourceDocumentId: "publisher-1",
      decisionId: retiredId,
      sourceRawS3Key: "raw/republisher",
    },
    {
      sourceId: republisherSource,
      sourceDocumentId: "publisher-already-canonical",
      decisionId: canonicalId,
      sourceRawS3Key: "raw/already-canonical",
    },
  ]);
});

afterAll(async () => await client.close());

test("every adapter has an authority rank", () => {
  for (const adapterKey of Object.values(ADAPTER_KEYS)) {
    expect(SOURCE_AUTHORITY[adapterKey]).toBeOneOf([0, 1]);
  }
});

test(
  "bounded apply pages progress past pairs linked by earlier runs",
  async () => {
    const isolatedClient = await createTestPglite();
    const isolatedDb = drizzle({ client: isolatedClient });
    const officialSource = createSafeId<"caseLawSource">();
    const publisherSource = createSafeId<"caseLawSource">();
    await isolatedDb.insert(caseLawSources).values([
      { id: officialSource, adapterKey: ADAPTER_KEYS.PL_TK, name: "Official" },
      {
        id: publisherSource,
        adapterKey: ADAPTER_KEYS.PL_COURTS,
        name: "Publisher",
      },
    ]);
    const pairs = ["page-one", "page-two"].map((docket, index) => ({
      canonicalId: createSafeId<"caseLawDecision">(),
      docket,
      duplicateId: createSafeId<"caseLawDecision">(),
      index,
    }));
    await isolatedDb.insert(caseLawDecisions).values(
      pairs.flatMap(({ canonicalId: id, docket, duplicateId, index }) => {
        const common = {
          country: "POL",
          court: `Pagination court ${String(index)}`,
          language: "pl",
          caseNumber: `P ${String(index)}/26`,
          docketFamilyKey: docket,
          decisionDate: "2026-07-01",
          decisionType: "wyrok",
        };
        return [
          {
            ...common,
            id,
            sourceId: officialSource,
            sourceDocumentId: `${docket}-official`,
          },
          {
            ...common,
            id: duplicateId,
            sourceId: publisherSource,
            sourceDocumentId: `${docket}-publisher`,
          },
        ];
      }),
    );
    await isolatedDb.insert(caseLawDecisionSourceIdentities).values(
      pairs.map(({ docket, duplicateId }) => ({
        sourceId: publisherSource,
        sourceDocumentId: `${docket}-publisher`,
        decisionId: duplicateId,
      })),
    );

    const applied: SafeId<"caseLawDecision">[] = [];
    for (let page = 0; page < 2; page += 1) {
      const candidates = await selectRepublishedDecisionCandidates(
        isolatedDb,
        1,
      );
      expect(candidates).toHaveLength(1);
      const candidate =
        candidates.at(0) ??
        panic("Pagination fixture must select one candidate");
      await inGraph(isolatedDb, async (tx) => {
        const outcomes = await applyRepublishedDecisionBatch(
          tx,
          REPUBLISHED,
          candidates,
          async () => undefined,
        );
        expect(outcomes).toEqual([
          { type: "linked", retiredId: candidate.duplicate.id },
        ]);
        applied.push(candidate.duplicate.id);
      });
    }
    expect(new Set(applied)).toEqual(
      new Set(pairs.map(({ duplicateId }) => duplicateId)),
    );
    expect(await selectRepublishedDecisionCandidates(isolatedDb, 1)).toEqual(
      [],
    );
    expect(
      (await selectRepublishedDecisionReport(isolatedDb)).outcomes
        .separateAlreadyRetired,
    ).toBe(2);
    await isolatedClient.close();
  },
  { timeout: 120_000 },
);

test(
  "a survivor-refused pair never occupies an actionable page",
  async () => {
    const isolatedClient = await createTestPglite();
    const isolatedDb = drizzle({ client: isolatedClient });
    const officialSource = createSafeId<"caseLawSource">();
    const publisherSource = createSafeId<"caseLawSource">();
    const firstPublisherSource = createSafeId<"caseLawSource">();
    await isolatedDb.insert(caseLawSources).values([
      { id: officialSource, adapterKey: ADAPTER_KEYS.PL_TK, name: "Official" },
      {
        id: publisherSource,
        adapterKey: ADAPTER_KEYS.PL_COURTS,
        name: "Publisher",
      },
      {
        id: firstPublisherSource,
        adapterKey: ADAPTER_KEYS.AT_COURTS,
        name: "First publisher",
      },
    ]);
    const refusedRetiredId = createSafeId<"caseLawDecision">();
    const survivorId = createSafeId<"caseLawDecision">();
    const refusedCanonicalId = createSafeId<"caseLawDecision">();
    const eligibleCanonicalId = createSafeId<"caseLawDecision">();
    const eligibleDuplicateId = createSafeId<"caseLawDecision">();
    const common = (court: string, docketFamilyKey: string) => ({
      country: "POL",
      court,
      language: "pl",
      caseNumber: docketFamilyKey,
      docketFamilyKey,
      decisionDate: "2026-07-02",
      decisionType: "wyrok",
    });
    await isolatedDb.insert(caseLawDecisions).values([
      {
        ...common("Refused court", "retired-docket"),
        id: refusedRetiredId,
        sourceId: firstPublisherSource,
        sourceDocumentId: "retired",
      },
      {
        ...common("Refused court", "refused-docket"),
        id: survivorId,
        sourceId: publisherSource,
        sourceDocumentId: "survivor",
      },
      {
        ...common("Refused court", "refused-docket"),
        id: refusedCanonicalId,
        sourceId: officialSource,
        sourceDocumentId: "refused-canonical",
      },
      {
        ...common("Eligible court", "eligible-docket"),
        id: eligibleCanonicalId,
        sourceId: officialSource,
        sourceDocumentId: "eligible-canonical",
      },
      {
        ...common("Eligible court", "eligible-docket"),
        id: eligibleDuplicateId,
        sourceId: publisherSource,
        sourceDocumentId: "eligible-duplicate",
      },
    ]);
    await isolatedDb.insert(caseLawDecisionSourceIdentities).values({
      sourceId: firstPublisherSource,
      sourceDocumentId: "retired",
      decisionId: survivorId,
    });
    await isolatedDb.insert(caseLawDecisionAliases).values({
      retiredDecisionId: refusedRetiredId,
      canonicalDecisionId: survivorId,
      pairKind: REPUBLISHED.type,
    });

    const candidates = await selectRepublishedDecisionCandidates(isolatedDb, 1);
    expect(candidates).toHaveLength(1);
    expect(candidates.at(0)?.duplicate.id).toBe(eligibleDuplicateId);
    const report = await selectRepublishedDecisionReport(isolatedDb);
    expect(report.outcomes.separateAliasGroupSurvivor).toBe(1);
    await isolatedClient.close();
  },
  { timeout: 120_000 },
);

// timeout: booting the full PGlite schema can exceed the default test budget.
test(
  "a citation of a retired copy is answered by its canonical decision, and by the copy again once unlinked",
  async () => {
    const isolatedClient = await createTestPglite();
    const isolatedDb = drizzle({ client: isolatedClient });
    const officialSource = createSafeId<"caseLawSource">();
    const publisherSource = createSafeId<"caseLawSource">();
    const canonical = createSafeId<"caseLawDecision">();
    const copy = createSafeId<"caseLawDecision">();
    const citing = createSafeId<"caseLawDecision">();
    const newcomer = createSafeId<"caseLawDecision">();
    const SHARED = "sk/14/2011";
    const COPY_ONLY = "iicsk/9/2011";
    const COPY_LEGACY = "kio/77/2011";
    const ruling = {
      country: "POL",
      court: "Trybunał Konstytucyjny",
      language: "pl",
      caseNumber: "SK 14/11",
      docketFamilyKey: "sk:14:11",
      decisionDate: "2012-07-18",
      decisionType: "wyrok",
    };
    const caseNumberOf = (
      decisionId: SafeId<"caseLawDecision">,
      normalizedValue: string,
    ) => ({
      decisionId,
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: normalizedValue,
      normalizedValue,
    });
    await isolatedDb.insert(caseLawSources).values([
      { id: officialSource, adapterKey: ADAPTER_KEYS.PL_TK, name: "Official" },
      {
        id: publisherSource,
        adapterKey: ADAPTER_KEYS.PL_COURTS,
        name: "Publisher",
      },
    ]);
    await isolatedDb.insert(caseLawDecisions).values([
      {
        ...ruling,
        id: canonical,
        sourceId: officialSource,
        sourceDocumentId: "official",
      },
      {
        ...ruling,
        id: copy,
        sourceId: publisherSource,
        sourceDocumentId: "publisher",
        citationKey: citationFixtureKeyOf(COPY_LEGACY),
      },
      {
        ...ruling,
        id: citing,
        sourceId: officialSource,
        sourceDocumentId: "citing",
        caseNumber: "SK 1/20",
        docketFamilyKey: "sk:1:20",
        decisionDate: "2020-01-15",
      },
    ]);
    await isolatedDb.insert(caseLawDecisionSourceIdentities).values({
      sourceId: publisherSource,
      sourceDocumentId: "publisher",
      decisionId: copy,
    });
    await isolatedDb
      .insert(caseLawDecisionIdentifiers)
      .values([
        caseNumberOf(canonical, SHARED),
        caseNumberOf(copy, SHARED),
        caseNumberOf(copy, COPY_ONLY),
      ]);
    await isolatedDb.insert(caseLawCitations).values(
      [SHARED, COPY_ONLY, COPY_LEGACY].map((key) => ({
        citingDecisionId: citing,
        citationText: key,
        citationKey: citationFixtureKeyOf(key),
        identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        normalizedIdentifierValue: key,
        resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
      })),
    );

    /** Every queued change drained and every pending citation decided. */
    const answers = async () => {
      await drainCitationArrivals(isolatedDb.transaction.bind(isolatedDb));
      await drainTestCitationKeyReopens(isolatedDb);
      await resolveCitationBatch(transactionScopedDb(isolatedDb), {
        limit: 50,
        after: null,
      });
      const rows = await isolatedDb
        .select({
          key: caseLawCitations.citationText,
          decisionId: caseLawCitations.citedDecisionId,
          status: caseLawCitations.resolutionStatus,
        })
        .from(caseLawCitations);
      return Object.fromEntries(
        rows.map(({ key, decisionId, status }) => [key, decisionId ?? status]),
      );
    };
    const AMBIGUOUS = CITATION_RESOLUTION_STATUS.AMBIGUOUS;
    const apart = {
      [SHARED]: AMBIGUOUS,
      [COPY_ONLY]: copy,
      [COPY_LEGACY]: copy,
    };
    expect(await answers()).toEqual(apart);

    const pair = { canonical: { id: canonical }, duplicate: { id: copy } };
    const link = async () =>
      await inGraph(
        isolatedDb,
        async (tx) =>
          await applyRepublishedDecisionBatch(
            tx,
            REPUBLISHED,
            [pair],
            async () => undefined,
          ),
      );
    const unlink = async () =>
      await inGraph(
        isolatedDb,
        async (tx) =>
          await reverseRepublishedDecisionBatch(
            tx,
            REPUBLISHED.type,
            { type: "page", limit: 10 },
            async () => undefined,
          ),
      );
    expect(await link()).toEqual([{ type: "linked", retiredId: copy }]);
    const linked = {
      [SHARED]: canonical,
      [COPY_ONLY]: canonical,
      [COPY_LEGACY]: canonical,
    };
    expect(await answers()).toEqual(linked);

    await isolatedDb
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: new Date("2026-05-08") })
      .where(eq(caseLawDecisions.id, canonical));
    expect(await unlink()).toEqual([
      { type: "refused_withdrawn", retiredId: copy },
    ]);
    expect(await answers()).toEqual(linked);
    await isolatedDb
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: null })
      .where(eq(caseLawDecisions.id, canonical));
    expect(await unlink()).toEqual([{ type: "reversed", retiredId: copy }]);
    expect(await answers()).toEqual(apart);

    // Another decision under the keys only the copy states contests the links
    // the canonical decision holds by them.
    await link();
    expect(await answers()).toEqual(linked);
    await inGraph(isolatedDb, async (tx) => {
      await writeDecisionResolution(tx, [newcomer], async (write) => {
        await write.insert(caseLawDecisions).values({
          ...ruling,
          id: newcomer,
          sourceId: officialSource,
          sourceDocumentId: "newcomer",
          caseNumber: "II CSK 9/11",
          docketFamilyKey: "iicsk:9:11",
          citationKey: citationFixtureKeyOf(COPY_LEGACY),
        });
        await write
          .insert(caseLawDecisionIdentifiers)
          .values(caseNumberOf(newcomer, COPY_ONLY));
        return { value: undefined, written: new Set([newcomer]) };
      });
    });
    expect(await answers()).toEqual({
      [SHARED]: canonical,
      [COPY_ONLY]: AMBIGUOUS,
      [COPY_LEGACY]: AMBIGUOUS,
    });
    await isolatedClient.close();
  },
  { timeout: 120_000 },
);

test("dry run is read-only and court authority wins over storage age", async () => {
  const candidates = await db.transaction(
    async (tx) => await selectRepublishedDecisionCandidates(tx, 10),
  );
  expect(candidates).toHaveLength(1);
  expect(candidates.at(0)).toMatchObject({
    canonical: { id: canonicalId },
    duplicate: { id: retiredId },
  });
  expect(await db.select().from(caseLawDecisionAliases)).toEqual([]);
  expect(await db.select().from(caseLawDecisionSourceIdentities)).toHaveLength(
    3,
  );
});

test("apply skips a candidate whose canonical decision was erased after selection", async () => {
  const selectedCanonicalId = createSafeId<"caseLawDecision">();
  const selectedRetiredId = createSafeId<"caseLawDecision">();
  const common = {
    country: "POL",
    court: "Erasure fixture court",
    language: "pl",
    caseNumber: "E 1/26",
    docketFamilyKey: "e:1:26",
    decisionDate: "2026-03-04",
    decisionType: "wyrok",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...common,
      id: selectedCanonicalId,
      sourceId: courtSource,
      sourceDocumentId: "erasure-court",
      createdAt: new Date("2026-03-04"),
    },
    {
      ...common,
      id: selectedRetiredId,
      sourceId: republisherSource,
      sourceDocumentId: "erasure-republisher",
      createdAt: new Date("2026-03-05"),
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values([
    {
      sourceId: courtSource,
      sourceDocumentId: "erasure-court",
      decisionId: selectedCanonicalId,
    },
    {
      sourceId: republisherSource,
      sourceDocumentId: "erasure-republisher",
      decisionId: selectedRetiredId,
    },
  ]);
  const candidates = await selectRepublishedDecisionCandidates(db, 100);
  const candidate = candidates.find(
    ({ duplicate }) => duplicate.id === selectedRetiredId,
  );
  expect(candidate).toBeDefined();

  await db
    .update(caseLawDecisions)
    .set({ redactedAt: new Date("2026-03-06") })
    .where(eq(caseLawDecisions.id, selectedCanonicalId));
  expect(
    (await selectRepublishedDecisionCandidates(db, 100)).some(
      ({ canonical, duplicate }) =>
        canonical.id === selectedCanonicalId ||
        duplicate.id === selectedCanonicalId,
    ),
  ).toBe(false);

  if (!candidate) {
    panic("Erasure fixture must be selected before redaction");
  }
  await inGraph(db, async (tx) => {
    expect(
      await applyRepublishedDecisionBatch(
        tx,
        REPUBLISHED,
        [candidate],
        async () => panic("An erased candidate must not be reconciled"),
      ),
    ).toEqual([{ type: "skipped_erased", retiredId: selectedRetiredId }]);
  });
  expect(
    await db
      .select()
      .from(caseLawDecisionAliases)
      .where(eq(caseLawDecisionAliases.retiredDecisionId, selectedRetiredId)),
  ).toEqual([]);
  expect(
    await db
      .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
      .from(caseLawDecisionSourceIdentities)
      .where(
        inArray(caseLawDecisionSourceIdentities.decisionId, [
          selectedCanonicalId,
          selectedRetiredId,
        ]),
      ),
  ).toEqual(
    expect.arrayContaining([
      { decisionId: selectedCanonicalId },
      { decisionId: selectedRetiredId },
    ]),
  );
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(
      inArray(caseLawDecisionSourceIdentities.decisionId, [
        selectedCanonicalId,
        selectedRetiredId,
      ]),
    );
  await db
    .delete(caseLawDecisions)
    .where(
      inArray(caseLawDecisions.id, [selectedCanonicalId, selectedRetiredId]),
    );
});

test("apply resolves the retired id and reverse restores identity ownership", async () => {
  const before = await db.select().from(caseLawDecisionSourceIdentities);
  const candidates = await db.transaction(
    async (tx) => await selectRepublishedDecisionCandidates(tx, 10),
  );
  const reconciled: string[] = [];
  await inGraph(db, async (tx) => {
    expect(
      await applyRepublishedDecisionBatch(
        tx,
        REPUBLISHED,
        candidates,
        async (applied, direction) => {
          reconciled.push(
            ...applied.map(
              (candidate) => `${direction}:${candidate.duplicate.id}`,
            ),
          );
        },
      ),
    ).toEqual([{ type: "linked", retiredId }]);
  });
  const identities = await db.select().from(caseLawDecisionSourceIdentities);
  expect(new Set(identities.map(({ decisionId }) => decisionId))).toEqual(
    new Set([canonicalId]),
  );
  expect(
    await db
      .select({
        retiredDecisionId:
          caseLawDecisionAliasMovedIdentities.retiredDecisionId,
        sourceDocumentId: caseLawDecisionAliasMovedIdentities.sourceDocumentId,
      })
      .from(caseLawDecisionAliasMovedIdentities),
  ).toEqual([
    { retiredDecisionId: retiredId, sourceDocumentId: "publisher-1" },
  ]);
  const resolved = await db
    .select({ id: canonicalDecisionIdSql(caseLawDecisions.id) })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, retiredId));
  expect(resolved).toEqual([{ id: canonicalId }]);
  expect(reconciled).toEqual([`apply:${retiredId}`]);

  await inGraph(db, async (tx) => {
    expect(
      await reverseRepublishedDecisionBatch(
        tx,
        REPUBLISHED.type,
        { type: "page", limit: 10 },
        async (reversed, direction) => {
          reconciled.push(
            ...reversed.map(
              (candidate) => `${direction}:${candidate.duplicate.id}`,
            ),
          );
        },
      ),
    ).toEqual([{ type: "reversed", retiredId }]);
  });
  expect(await db.select().from(caseLawDecisionAliases)).toEqual([]);
  expect(
    (await db.select().from(caseLawDecisionSourceIdentities))
      .map(({ sourceId, decisionId, sourceRawS3Key }) => ({
        sourceId,
        decisionId,
        sourceRawS3Key,
      }))
      .toSorted((a, b) =>
        compareCodeUnit(
          `${a.sourceId}:${a.sourceRawS3Key ?? ""}`,
          `${b.sourceId}:${b.sourceRawS3Key ?? ""}`,
        ),
      ),
  ).toEqual(
    before
      .map(({ sourceId, decisionId, sourceRawS3Key }) => ({
        sourceId,
        decisionId,
        sourceRawS3Key,
      }))
      .toSorted((a, b) =>
        compareCodeUnit(
          `${a.sourceId}:${a.sourceRawS3Key ?? ""}`,
          `${b.sourceId}:${b.sourceRawS3Key ?? ""}`,
        ),
      ),
  );
  expect(reconciled).toContain(`reverse:${retiredId}`);
});

test("a survivor cannot be retired into a later publication", async () => {
  const firstSource = createSafeId<"caseLawSource">();
  const firstId = createSafeId<"caseLawDecision">();
  const survivorId = createSafeId<"caseLawDecision">();
  const laterId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawSources).values({
    id: firstSource,
    adapterKey: ADAPTER_KEYS.AT_COURTS,
    name: "First republisher",
  });
  const common = {
    country: "POL",
    court: "Chained repair fixture court",
    language: "pl",
    caseNumber: "C 1/26",
    docketFamilyKey: "c:1:26",
    decisionDate: "2026-06-01",
    decisionType: "wyrok",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...common,
      id: firstId,
      sourceId: firstSource,
      sourceDocumentId: "chain-first",
      createdAt: new Date("2026-06-02"),
    },
    {
      ...common,
      id: survivorId,
      sourceId: republisherSource,
      sourceDocumentId: "chain-survivor",
      createdAt: new Date("2026-06-01"),
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values([
    {
      sourceId: firstSource,
      sourceDocumentId: "chain-first",
      decisionId: firstId,
    },
    {
      sourceId: republisherSource,
      sourceDocumentId: "chain-survivor",
      decisionId: survivorId,
    },
  ]);
  const firstCandidate = (
    await selectRepublishedDecisionCandidates(db, 100)
  ).find(({ duplicate }) => duplicate.id === firstId);
  expect(firstCandidate).toBeDefined();
  if (!firstCandidate) {
    panic("Initial chain fixture must be selected");
  }
  await inGraph(
    db,
    async (tx) =>
      await applyRepublishedDecisionBatch(
        tx,
        REPUBLISHED,
        [firstCandidate],
        async () => undefined,
      ),
  );

  // Keep the retired row out of the next exact-match component. The later
  // court publication would otherwise retire the lower-authority survivor.
  await db
    .update(caseLawDecisions)
    .set({ docketFamilyKey: "retired:c:1:26" })
    .where(eq(caseLawDecisions.id, firstId));
  await db.insert(caseLawDecisions).values({
    ...common,
    id: laterId,
    sourceId: courtSource,
    sourceDocumentId: "chain-later",
    createdAt: new Date("2026-06-03"),
  });
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: courtSource,
    sourceDocumentId: "chain-later",
    decisionId: laterId,
  });
  const refused = (await selectRepublishedDecisionCandidates(db, 100)).find(
    ({ duplicate }) => duplicate.id === survivorId,
  );
  expect(refused).toBeUndefined();
  expect(
    (await selectRepublishedDecisionReport(db)).outcomes
      .separateAliasGroupSurvivor,
  ).toBeGreaterThanOrEqual(1);
  expect(
    await db
      .select({ id: canonicalDecisionIdSql(caseLawDecisions.id) })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, firstId)),
  ).toEqual([{ id: survivorId }]);
  expect(
    await inGraph(
      db,
      async (tx) =>
        await reverseRepublishedDecisionBatch(
          tx,
          REPUBLISHED.type,
          { type: "page", limit: 1 },
          async () => undefined,
        ),
    ),
  ).toEqual([{ type: "reversed", retiredId: firstId }]);
  const fixtureIds = [firstId, survivorId, laterId];
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(inArray(caseLawDecisionSourceIdentities.decisionId, fixtureIds));
  await db
    .delete(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, fixtureIds));
  await db.delete(caseLawSources).where(eq(caseLawSources.id, firstSource));
});

test("selection excludes a decision that is already retired", async () => {
  const ids = [
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
  ];
  const [retired, survivor, later] = ids;
  if (!retired || !survivor || !later) {
    panic("Retired selection fixture requires three ids");
  }
  const common = {
    country: "POL",
    court: "Retired selection fixture court",
    language: "pl",
    caseNumber: "RS 1/26",
    docketFamilyKey: "rs:1:26",
    decisionDate: "2026-06-02",
    decisionType: "wyrok",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...common,
      id: retired,
      sourceId: republisherSource,
      sourceDocumentId: "retired-selection",
    },
    {
      ...common,
      id: survivor,
      sourceId: republisherSource,
      sourceDocumentId: "retired-survivor",
    },
  ]);
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retired,
    canonicalDecisionId: survivor,
    pairKind: REPUBLISHED.type,
  });
  await db
    .update(caseLawDecisions)
    .set({ docketFamilyKey: "survivor:rs:1:26" })
    .where(eq(caseLawDecisions.id, survivor));
  await db.insert(caseLawDecisions).values({
    ...common,
    id: later,
    sourceId: courtSource,
    sourceDocumentId: "retired-later",
  });
  const candidate = (await selectRepublishedDecisionCandidates(db, 100)).find(
    ({ duplicate }) => duplicate.id === retired,
  );
  expect(candidate).toBeUndefined();
  expect(
    (await selectRepublishedDecisionReport(db)).outcomes.separateAlreadyRetired,
  ).toBeGreaterThanOrEqual(1);
  await db
    .delete(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.retiredDecisionId, retired));
  await db.delete(caseLawDecisions).where(inArray(caseLawDecisions.id, ids));
});

test("apply rechecks retirement after candidate selection", async () => {
  const selectedRetiredId = createSafeId<"caseLawDecision">();
  const selectedCanonicalId = createSafeId<"caseLawDecision">();
  const concurrentCanonicalId = createSafeId<"caseLawDecision">();
  const common = {
    country: "POL",
    court: "Concurrent repair fixture court",
    language: "pl",
    caseNumber: "CR 1/26",
    docketFamilyKey: "cr:1:26",
    decisionDate: "2026-06-03",
    decisionType: "wyrok",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...common,
      id: selectedRetiredId,
      sourceId: republisherSource,
      sourceDocumentId: "concurrent-retired",
    },
    {
      ...common,
      id: selectedCanonicalId,
      sourceId: courtSource,
      sourceDocumentId: "concurrent-selected",
    },
    {
      ...common,
      id: concurrentCanonicalId,
      sourceId: republisherSource,
      sourceDocumentId: "concurrent-winner",
      docketFamilyKey: "concurrent:winner",
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: republisherSource,
    sourceDocumentId: "concurrent-retired",
    decisionId: selectedRetiredId,
  });
  const candidate = (await selectRepublishedDecisionCandidates(db, 100)).find(
    ({ duplicate }) => duplicate.id === selectedRetiredId,
  );
  expect(candidate?.disposition).toBe("link");
  if (!candidate) {
    panic("Concurrent fixture must be selected before retirement");
  }
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: selectedRetiredId,
    canonicalDecisionId: concurrentCanonicalId,
    pairKind: REPUBLISHED.type,
  });
  expect(
    await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          REPUBLISHED,
          [candidate],
          async () =>
            panic("A concurrently retired candidate must not be reconciled"),
        ),
    ),
  ).toEqual([
    { type: "separate_already_retired", retiredId: selectedRetiredId },
  ]);
  await db
    .delete(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.retiredDecisionId, selectedRetiredId));
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(eq(caseLawDecisionSourceIdentities.decisionId, selectedRetiredId));
  await db
    .delete(caseLawDecisions)
    .where(
      inArray(caseLawDecisions.id, [
        selectedRetiredId,
        selectedCanonicalId,
        concurrentCanonicalId,
      ]),
    );
});

/** Each change leaves the selected pair no longer an exclusive match. */
const PAIR_CHANGES = [
  {
    change: "its date moved",
    set: { decisionDate: "2026-06-05" },
  },
  {
    change: "its type was reread",
    set: { decisionType: "postanowienie" },
  },
  {
    change: "its court was corrected",
    set: { court: "Another court" },
  },
  {
    change: "its docket key was rebuilt",
    set: { docketFamilyKey: "changed:docket" },
  },
  {
    change: "its text was withdrawn",
    set: { textWithdrawnAt: new Date("2026-06-07") },
  },
  { change: "its date was withdrawn", set: { decisionDate: null } },
  { change: "a third publication arrived", set: null },
] as const;

test.each(PAIR_CHANGES)(
  "apply skips a selected pair when $change",
  async ({ set }) => {
    const selectedRetiredId = createSafeId<"caseLawDecision">();
    const selectedCanonicalId = createSafeId<"caseLawDecision">();
    const thirdId = createSafeId<"caseLawDecision">();
    const thirdSource = createSafeId<"caseLawSource">();
    const common = {
      country: "POL",
      court: "Changed pair fixture court",
      language: "pl",
      caseNumber: "CP 1/26",
      docketFamilyKey: "cp:1:26",
      decisionDate: "2026-06-04",
      decisionType: "wyrok",
    };
    await db.insert(caseLawSources).values({
      id: thirdSource,
      adapterKey: ADAPTER_KEYS.PL_SN,
      name: "Third publisher",
    });
    await db.insert(caseLawDecisions).values([
      {
        ...common,
        id: selectedRetiredId,
        sourceId: republisherSource,
        sourceDocumentId: "changed-retired",
        createdAt: new Date("2026-06-05"),
      },
      {
        ...common,
        id: selectedCanonicalId,
        sourceId: courtSource,
        sourceDocumentId: "changed-canonical",
        createdAt: new Date("2026-06-05"),
      },
    ]);
    await db.insert(caseLawDecisionSourceIdentities).values({
      sourceId: republisherSource,
      sourceDocumentId: "changed-retired",
      decisionId: selectedRetiredId,
    });
    const until = new Date("2026-06-06");
    const select = async () =>
      (await selectRepublishedDecisionCandidates(db, 100, until)).find(
        ({ duplicate }) => duplicate.id === selectedRetiredId,
      );
    const candidate = await select();
    if (!candidate) {
      panic("Changed pair fixture must be selected first");
    }

    if (set === null) {
      // Stored after the run's bound, and still a second match for the pair.
      await db.insert(caseLawDecisions).values({
        ...common,
        id: thirdId,
        sourceId: thirdSource,
        sourceDocumentId: "changed-third",
        createdAt: new Date("2026-06-07"),
      });
    } else {
      await db
        .update(caseLawDecisions)
        .set(set)
        .where(eq(caseLawDecisions.id, selectedRetiredId));
    }

    expect(
      await inGraph(
        db,
        async (tx) =>
          await applyRepublishedDecisionBatch(
            tx,
            REPUBLISHED,
            [candidate],
            async () => panic("A changed pair must not be reconciled"),
          ),
      ),
    ).toEqual([{ type: "skipped_changed", retiredId: selectedRetiredId }]);
    // Selection refuses it too, so it cannot hold a place on the next page.
    expect(await select()).toBeUndefined();
    expect(
      await db
        .select()
        .from(caseLawDecisionAliases)
        .where(eq(caseLawDecisionAliases.retiredDecisionId, selectedRetiredId)),
    ).toEqual([]);
    expect(
      await db
        .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
        .from(caseLawDecisionSourceIdentities)
        .where(
          eq(
            caseLawDecisionSourceIdentities.sourceDocumentId,
            "changed-retired",
          ),
        ),
    ).toEqual([{ decisionId: selectedRetiredId }]);

    await db
      .delete(caseLawDecisionSourceIdentities)
      .where(eq(caseLawDecisionSourceIdentities.decisionId, selectedRetiredId));
    await db
      .delete(caseLawDecisions)
      .where(
        inArray(caseLawDecisions.id, [
          selectedRetiredId,
          selectedCanonicalId,
          thirdId,
        ]),
      );
    await db.delete(caseLawSources).where(eq(caseLawSources.id, thirdSource));
  },
);

test("report counts missing dates and ambiguous matches from the corpus", async () => {
  const ambiguityIds = [
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
  ];
  await db.insert(caseLawDecisions).values([
    ...ambiguityIds.map((id, index) => ({
      id,
      sourceId: index === 0 ? courtSource : republisherSource,
      sourceDocumentId: `ambiguous-${String(index)}`,
      country: "POL",
      court: "Report fixture court",
      language: "pl",
      caseNumber: "R 1/26",
      docketFamilyKey: "r:1:26",
      decisionDate: "2026-01-02",
      decisionType: "ruling",
    })),
    {
      id: createSafeId<"caseLawDecision">(),
      sourceId: courtSource,
      sourceDocumentId: "missing-date",
      country: "POL",
      court: "Partial report fixture court",
      language: "pl",
      caseNumber: "R 2/26",
      docketFamilyKey: "r:2:26",
      decisionType: "ruling",
    },
    {
      id: createSafeId<"caseLawDecision">(),
      sourceId: republisherSource,
      sourceDocumentId: "dated-peer",
      country: "POL",
      court: "Partial report fixture court",
      language: "pl",
      caseNumber: "R 2/26",
      docketFamilyKey: "r:2:26",
      decisionDate: "2026-01-02",
      decisionType: "ruling",
    },
  ]);

  const report = await selectRepublishedDecisionReport(db);

  expect(report.outcomes.separatePartial.dateAbsent).toBe(1);
  expect(report.outcomes.separateAmbiguous).toBe(1);
});

test("court-name fallback links whichever UUID side has the court id", async () => {
  await db.transaction(async (tx) => {
    // Restore the exact court rule along with the rows that predate it.
    await tx.execute(sql`SAVEPOINT court_name_fixture`);
    await tx.execute(
      sql`ALTER TABLE case_law_decisions DROP CONSTRAINT case_law_decisions_court_id_by_country`,
    );
    const orientations = ["lower", "higher"] as const;
    const expected = new Set<SafeId<"caseLawDecision">>();
    for (const [index, courtIdSide] of orientations.entries()) {
      const ids = [
        createSafeId<"caseLawDecision">(),
        createSafeId<"caseLawDecision">(),
      ].toSorted(compareCodeUnit);
      const lowerId =
        ids.at(0) ??
        panic("Court orientation fixture requires two decision ids");
      const higherId =
        ids.at(1) ??
        panic("Court orientation fixture requires two decision ids");
      expected.add(lowerId);
      expected.add(higherId);
      await tx.insert(caseLawDecisions).values([
        {
          id: lowerId,
          sourceId: courtSource,
          sourceDocumentId: `court-orientation-${String(index)}`,
          country: "POL",
          court: "Sąd orientacyjny",
          courtId: courtIdSide === "lower" ? `pl:orientation:${index}` : null,
          language: "pl",
          caseNumber: `O ${String(index + 1)}/26`,
          docketFamilyKey: `o:${String(index + 1)}:26`,
          decisionDate: "2026-02-03",
          decisionType: "wyrok",
        },
        {
          id: higherId,
          sourceId: republisherSource,
          sourceDocumentId: `republisher-orientation-${String(index)}`,
          country: "POL",
          court: "Sąd orientacyjny",
          courtId: courtIdSide === "higher" ? `pl:orientation:${index}` : null,
          language: "pl",
          caseNumber: `O ${String(index + 1)}/26`,
          docketFamilyKey: `o:${String(index + 1)}:26`,
          decisionDate: "2026-02-03",
          decisionType: "wyrok",
        },
      ]);
    }

    const candidates = await selectRepublishedDecisionCandidates(tx, 100);
    const linkedIds = new Set(
      candidates.flatMap(({ canonical, duplicate }) => [
        canonical.id,
        duplicate.id,
      ]),
    );
    for (const id of expected) {
      expect(linkedIds.has(id)).toBe(true);
    }
    await tx.execute(sql`ROLLBACK TO SAVEPOINT court_name_fixture`);
  });
});

test("reverse restores the projection desired state for every repaired pair", async () => {
  const secondCourtSource = createSafeId<"caseLawSource">();
  const secondCanonicalId = createSafeId<"caseLawDecision">();
  const secondRetiredId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawSources).values({
    id: secondCourtSource,
    adapterKey: ADAPTER_KEYS.PL_KIO,
    name: "Second court",
  });
  const common = {
    country: "POL",
    court: "Krajowa Izba Odwoławcza",
    language: "pl",
    caseNumber: "KIO 42/24",
    docketFamilyKey: "kio:42:24",
    decisionDate: "2024-04-02",
    decisionType: "wyrok",
  };
  await db.insert(caseLawDecisions).values([
    {
      ...common,
      id: secondCanonicalId,
      sourceId: secondCourtSource,
      sourceDocumentId: "second-court",
      createdAt: new Date("2024-04-02"),
    },
    {
      ...common,
      id: secondRetiredId,
      sourceId: republisherSource,
      sourceDocumentId: "second-republisher",
      createdAt: new Date("2024-04-03"),
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values([
    {
      sourceId: secondCourtSource,
      sourceDocumentId: "second-court",
      decisionId: secondCanonicalId,
    },
    {
      sourceId: republisherSource,
      sourceDocumentId: "second-republisher",
      decisionId: secondRetiredId,
    },
  ]);

  const generation = "case_law_v5";
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation,
    cluster: "q09",
    manifestDigest: "0".repeat(64),
    status: "building",
  });
  const desiredValues = (
    candidate: DecisionAliasPair,
    direction: "apply" | "reverse",
  ) =>
    [candidate.canonical.id, candidate.duplicate.id].map(
      (entityId) =>
        ({
          family: "case_law",
          generation,
          entityId,
          desiredAction:
            entityId === candidate.duplicate.id && direction === "apply"
              ? "erase"
              : "upsert",
          desiredEpoch: 1n,
          desiredFingerprint:
            entityId === candidate.duplicate.id && direction === "apply"
              ? null
              : "a".repeat(64),
          desiredIndexId:
            entityId === candidate.duplicate.id && direction === "apply"
              ? null
              : "b".repeat(64),
        }) satisfies typeof corpusIndexProjectionStates.$inferInsert,
    );
  const conflict = {
    target: [
      corpusIndexProjectionStates.family,
      corpusIndexProjectionStates.generation,
      corpusIndexProjectionStates.entityId,
    ],
    set: {
      desiredAction: sql`excluded.desired_action`,
      desiredFingerprint: sql`excluded.desired_fingerprint`,
      desiredIndexId: sql`excluded.desired_index_id`,
    },
  };
  const candidates = await selectRepublishedDecisionCandidates(db, 10);
  expect(candidates).toHaveLength(2);
  await inGraph(db, async (tx) => {
    await applyRepublishedDecisionBatch(
      tx,
      REPUBLISHED,
      candidates,
      async (applied, direction) => {
        await tx
          .insert(corpusIndexProjectionStates)
          .values(
            applied.flatMap((candidate) => desiredValues(candidate, direction)),
          )
          .onConflictDoUpdate(conflict);
      },
    );
  });
  const desiredActions = async () =>
    Object.fromEntries(
      (
        await db
          .select({
            entityId: corpusIndexProjectionStates.entityId,
            desiredAction: corpusIndexProjectionStates.desiredAction,
          })
          .from(corpusIndexProjectionStates)
      ).map(({ entityId, desiredAction }) => [entityId, desiredAction]),
    );
  expect(await desiredActions()).toMatchObject({
    [retiredId]: "erase",
    [secondRetiredId]: "erase",
  });

  await inGraph(db, async (tx) => {
    await reverseRepublishedDecisionBatch(
      tx,
      REPUBLISHED.type,
      { type: "page", limit: 10 },
      async (reversed, direction) => {
        await tx
          .insert(corpusIndexProjectionStates)
          .values(
            reversed.flatMap((candidate) =>
              desiredValues(candidate, direction),
            ),
          )
          .onConflictDoUpdate(conflict);
      },
    );
  });

  expect(await desiredActions()).toEqual({
    [canonicalId]: "upsert",
    [retiredId]: "upsert",
    [secondCanonicalId]: "upsert",
    [secondRetiredId]: "upsert",
  });
});

test("reverse prioritizes a reversible pair and refuses erased or unrestorable pairs", async () => {
  const retiredIds = [
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
  ].toSorted(compareCodeUnit);
  const erasedRetiredId =
    retiredIds.at(0) ?? panic("Reverse fixture requires three retired ids");
  const unrestorableRetiredId =
    retiredIds.at(1) ?? panic("Reverse fixture requires three retired ids");
  const reversibleRetiredId =
    retiredIds.at(2) ?? panic("Reverse fixture requires three retired ids");
  const erasedCanonicalId = createSafeId<"caseLawDecision">();
  const unrestorableCanonicalId = createSafeId<"caseLawDecision">();
  const reversibleCanonicalId = createSafeId<"caseLawDecision">();
  const pairs = [
    {
      canonicalId: erasedCanonicalId,
      docket: "reverse-erased",
      retiredId: erasedRetiredId,
    },
    {
      canonicalId: unrestorableCanonicalId,
      docket: "reverse-unrestorable",
      retiredId: unrestorableRetiredId,
    },
    {
      canonicalId: reversibleCanonicalId,
      docket: "reverse-ready",
      retiredId: reversibleRetiredId,
    },
  ];
  await db.insert(caseLawDecisions).values(
    pairs.flatMap((pair, index) => {
      const { docket } = pair;
      const common = {
        country: "POL",
        court: `Reverse fixture court ${String(index)}`,
        language: "pl",
        caseNumber: `RV ${String(index)}/26`,
        docketFamilyKey: docket,
        decisionDate: "2026-05-06",
        decisionType: "wyrok",
      };
      return [
        {
          ...common,
          id: pair.canonicalId,
          sourceId: courtSource,
          sourceDocumentId: `${docket}-court`,
        },
        {
          ...common,
          id: pair.retiredId,
          sourceId: republisherSource,
          sourceDocumentId: `${docket}-republisher`,
        },
      ];
    }),
  );
  await db.insert(caseLawDecisionSourceIdentities).values(
    pairs.flatMap((pair) => [
      {
        sourceId: courtSource,
        sourceDocumentId: `${pair.docket}-court`,
        decisionId: pair.canonicalId,
      },
      {
        sourceId: republisherSource,
        sourceDocumentId: `${pair.docket}-republisher`,
        decisionId: pair.retiredId,
      },
    ]),
  );
  // A second republisher identity: reverse must restore both or neither.
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: republisherSource,
    sourceDocumentId: "reverse-unrestorable-republisher-mirror",
    decisionId: unrestorableRetiredId,
  });
  const candidates = await selectRepublishedDecisionCandidates(db, 100);
  const reverseCandidates = candidates.filter(({ duplicate }) =>
    retiredIds.includes(duplicate.id),
  );
  expect(reverseCandidates).toHaveLength(3);
  await inGraph(db, async (tx) => {
    expect(
      await applyRepublishedDecisionBatch(
        tx,
        REPUBLISHED,
        reverseCandidates,
        async () => undefined,
      ),
    ).toHaveLength(3);
  });
  await db
    .update(caseLawDecisions)
    .set({ redactedAt: new Date("2026-05-07") })
    .where(eq(caseLawDecisions.id, erasedCanonicalId));
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(
      eq(
        caseLawDecisionSourceIdentities.sourceDocumentId,
        "reverse-unrestorable-republisher",
      ),
    );

  const reconciled: SafeId<"caseLawDecision">[] = [];
  const recordReconciled = async (batch: readonly DecisionAliasPair[]) => {
    reconciled.push(...batch.map(({ duplicate }) => duplicate.id));
  };
  expect(
    await inGraph(
      db,
      async (tx) =>
        await reverseRepublishedDecisionBatch(
          tx,
          REPUBLISHED.type,
          { type: "page", limit: 1 },
          recordReconciled,
        ),
    ),
  ).toEqual([{ type: "reversed", retiredId: reversibleRetiredId }]);
  expect(
    await inGraph(
      db,
      async (tx) =>
        await reverseRepublishedDecisionBatch(
          tx,
          REPUBLISHED.type,
          { type: "page", limit: 2 },
          recordReconciled,
        ),
    ),
  ).toEqual([
    { type: "refused_erased", retiredId: erasedRetiredId },
    { type: "refused_unrestorable", retiredId: unrestorableRetiredId },
  ]);
  expect(reconciled).toEqual([reversibleRetiredId]);
  expect(
    await db
      .select({ retiredId: caseLawDecisionAliases.retiredDecisionId })
      .from(caseLawDecisionAliases)
      .where(inArray(caseLawDecisionAliases.retiredDecisionId, retiredIds))
      .orderBy(caseLawDecisionAliases.retiredDecisionId),
  ).toEqual([
    { retiredId: erasedRetiredId },
    { retiredId: unrestorableRetiredId },
  ]);
  expect(
    await db
      .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
      .from(caseLawDecisionSourceIdentities)
      .where(
        eq(
          caseLawDecisionSourceIdentities.sourceDocumentId,
          "reverse-unrestorable-republisher-mirror",
        ),
      ),
  ).toEqual([{ decisionId: unrestorableCanonicalId }]);
});

/**
 * Two posts of a collection source that a host's ruling holds as parts: one
 * host, two parts, neither part naming the host's date or type. The
 * republished check refuses such a pair by design; the collection-part kind
 * asks where each post points instead.
 */
const collectionPartFixture = async () => {
  const hostSource = createSafeId<"caseLawSource">();
  const collectionSource = createSafeId<"caseLawSource">();
  const hostId = createSafeId<"caseLawDecision">();
  const otherHostId = createSafeId<"caseLawDecision">();
  const firstPartId = createSafeId<"caseLawDecision">();
  const secondPartId = createSafeId<"caseLawDecision">();
  const thirdPartId = createSafeId<"caseLawDecision">();
  // A post of the host's own source; no part folds into its own source.
  const sameSourcePartId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawSources).values([
    { id: hostSource, adapterKey: ADAPTER_KEYS.CZ_NS, name: "Host court" },
    {
      id: collectionSource,
      adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
      name: "Collection",
    },
  ]);
  const host = {
    country: "CZE",
    court: "Nejvyšší soud",
    language: "cs",
    caseNumber: "Ts 42/2003",
    docketFamilyKey: "ts:42:2003",
    decisionDate: "2004-01-01",
    decisionType: "rozsudek",
    sourceId: hostSource,
    createdAt: new Date("2020-01-01"),
  };
  const part = {
    country: "CZE",
    court: "Nejvyšší soud",
    language: "cs",
    caseNumber: "Ts 42/2003",
    docketFamilyKey: "ts:42:2003",
    decisionDate: null,
    decisionType: "materiály",
    sourceId: collectionSource,
    createdAt: new Date("2021-01-01"),
  };
  await db.insert(caseLawDecisions).values([
    { ...host, id: hostId, sourceDocumentId: "host-1" },
    {
      ...host,
      id: otherHostId,
      caseNumber: "Ts 43/2003",
      docketFamilyKey: "ts:43:2003",
      sourceDocumentId: "host-2",
    },
    { ...part, id: firstPartId, sourceDocumentId: "post-1" },
    { ...part, id: secondPartId, sourceDocumentId: "post-2" },
    { ...part, id: thirdPartId, sourceDocumentId: "post-3" },
    {
      ...part,
      id: sameSourcePartId,
      sourceId: hostSource,
      sourceDocumentId: "host-post",
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values([
    {
      sourceId: collectionSource,
      sourceDocumentId: "post-1",
      decisionId: firstPartId,
    },
    {
      sourceId: collectionSource,
      sourceDocumentId: "post-2",
      decisionId: secondPartId,
    },
    {
      sourceId: collectionSource,
      sourceDocumentId: "post-3",
      decisionId: thirdPartId,
    },
    {
      sourceId: hostSource,
      sourceDocumentId: "host-post",
      decisionId: sameSourcePartId,
    },
  ]);
  const candidate = (
    partId: SafeId<"caseLawDecision">,
  ): RepublishedDecisionCandidate => ({
    canonical: {
      adapterKey: ADAPTER_KEYS.CZ_NS,
      createdAt: host.createdAt,
      id: hostId,
    },
    duplicate: {
      adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
      createdAt: part.createdAt,
      id: partId,
    },
    disposition: "link",
  });
  const ownerOf = async (sourceDocumentId: string) =>
    await db
      .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
      .from(caseLawDecisionSourceIdentities)
      .where(
        eq(caseLawDecisionSourceIdentities.sourceDocumentId, sourceDocumentId),
      );
  const cleanUp = async () => {
    const parts = [
      firstPartId,
      secondPartId,
      thirdPartId,
      sameSourcePartId,
      hostId,
    ];
    await db
      .delete(caseLawDecisionAliasMovedIdentities)
      .where(
        inArray(caseLawDecisionAliasMovedIdentities.retiredDecisionId, parts),
      );
    await db
      .delete(caseLawDecisionAliases)
      .where(inArray(caseLawDecisionAliases.retiredDecisionId, parts));
    await db
      .delete(caseLawDecisionSourceIdentities)
      .where(
        inArray(caseLawDecisionSourceIdentities.sourceId, [
          hostSource,
          collectionSource,
        ]),
      );
    await db
      .delete(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, [hostId, otherHostId, ...parts]));
    await db
      .delete(caseLawSources)
      .where(inArray(caseLawSources.id, [hostSource, collectionSource]));
  };
  return {
    hostId,
    otherHostId,
    hostSource,
    collectionSource,
    firstPartId,
    secondPartId,
    thirdPartId,
    sameSourcePartId,
    candidate,
    candidates: [candidate(firstPartId), candidate(secondPartId)],
    ownerOf,
    cleanUp,
  };
};

/** Every alias of these retired ids, with its kind. */
const aliasesOf = async (retiredIds: readonly SafeId<"caseLawDecision">[]) =>
  await db
    .select({
      retiredDecisionId: caseLawDecisionAliases.retiredDecisionId,
      canonicalDecisionId: caseLawDecisionAliases.canonicalDecisionId,
      pairKind: caseLawDecisionAliases.pairKind,
    })
    .from(caseLawDecisionAliases)
    .where(inArray(caseLawDecisionAliases.retiredDecisionId, retiredIds))
    .orderBy(caseLawDecisionAliases.retiredDecisionId);

/** Each named part's post points at the host. */
const pointingAtHost =
  (hostId: SafeId<"caseLawDecision">): ReadPartHosts =>
  async (_tx, retiredIds) =>
    await Promise.resolve(new Map(retiredIds.map((id) => [id, hostId])));

/** Runs `run` over a fresh fixture and removes it whatever happens. */
const withCollectionParts = async (
  run: (
    fixture: Awaited<ReturnType<typeof collectionPartFixture>>,
  ) => Promise<void>,
): Promise<void> => {
  const fixture = await collectionPartFixture();
  try {
    await run(fixture);
  } finally {
    await fixture.cleanUp();
  }
};

test("the republished check refuses collection parts, which share a host and not its ruling", async () => {
  await withCollectionParts(async (fixture) => {
    const outcomes = await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          REPUBLISHED,
          fixture.candidates,
          async () => panic("A refused pair must not be reconciled"),
        ),
    );
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toContainEqual({
      type: "skipped_changed",
      retiredId: fixture.firstPartId,
    });
    expect(outcomes).toContainEqual({
      type: "skipped_changed",
      retiredId: fixture.secondPartId,
    });
    expect(await fixture.ownerOf("post-1")).toEqual([
      { decisionId: fixture.firstPartId },
    ]);
  });
});

test("a collection part is linked only while its post still points at the planned host", async () => {
  await withCollectionParts(async (fixture) => {
    const asked: string[][] = [];
    // The first post still names the host; the second now names another.
    const readPartHosts: ReadPartHosts = async (_tx, retiredIds) => {
      asked.push([...retiredIds]);
      return await Promise.resolve(
        new Map([
          [fixture.firstPartId, fixture.hostId],
          [fixture.secondPartId, fixture.otherHostId],
        ]),
      );
    };
    const reconciled: string[] = [];
    const outcomes = await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          { type: "collection-part", readPartHosts },
          fixture.candidates,
          async (applied, direction) => {
            reconciled.push(
              ...applied.map(({ duplicate }) => `${direction}:${duplicate.id}`),
            );
          },
        ),
    );
    expect(asked).toEqual([[fixture.firstPartId, fixture.secondPartId]]);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toContainEqual({
      type: "linked",
      retiredId: fixture.firstPartId,
    });
    expect(outcomes).toContainEqual({
      type: "skipped_changed",
      retiredId: fixture.secondPartId,
    });
    expect(reconciled).toEqual([`apply:${fixture.firstPartId}`]);
    // The linked part's identity moved to the host; the skipped one's did not.
    expect(await fixture.ownerOf("post-1")).toEqual([
      { decisionId: fixture.hostId },
    ]);
    expect(await fixture.ownerOf("post-2")).toEqual([
      { decisionId: fixture.secondPartId },
    ]);
    expect(
      await db
        .select({ id: canonicalDecisionIdSql(caseLawDecisions.id) })
        .from(caseLawDecisions)
        .where(
          inArray(caseLawDecisions.id, [
            fixture.firstPartId,
            fixture.secondPartId,
          ]),
        )
        .orderBy(caseLawDecisions.id),
    ).toEqual(
      [
        { key: fixture.firstPartId, id: fixture.hostId },
        { key: fixture.secondPartId, id: fixture.secondPartId },
      ]
        .toSorted((a, b) => compareCodeUnit(a.key, b.key))
        .map(({ id }) => ({ id })),
    );
  });
});

test("a collection part whose post points at no host is skipped", async () => {
  await withCollectionParts(async (fixture) => {
    const outcomes = await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          {
            type: "collection-part",
            readPartHosts: async () => await Promise.resolve(new Map()),
          },
          fixture.candidates.slice(0, 1),
          async () => panic("A skipped part must not be reconciled"),
        ),
    );
    expect(outcomes).toEqual([
      { type: "skipped_changed", retiredId: fixture.firstPartId },
    ]);
    expect(
      await db
        .select()
        .from(caseLawDecisionAliases)
        .where(
          eq(caseLawDecisionAliases.retiredDecisionId, fixture.firstPartId),
        ),
    ).toEqual([]);
  });
});

test("two parts fold into one host in one batch, each alias recorded as a collection part", async () => {
  await withCollectionParts(async (fixture) => {
    const outcomes = await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          {
            type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart,
            readPartHosts: pointingAtHost(fixture.hostId),
          },
          fixture.candidates,
          async () => undefined,
        ),
    );
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toContainEqual({
      type: "linked",
      retiredId: fixture.firstPartId,
    });
    expect(outcomes).toContainEqual({
      type: "linked",
      retiredId: fixture.secondPartId,
    });
    expect(await fixture.ownerOf("post-1")).toEqual([
      { decisionId: fixture.hostId },
    ]);
    expect(await fixture.ownerOf("post-2")).toEqual([
      { decisionId: fixture.hostId },
    ]);
    expect(
      await aliasesOf([fixture.firstPartId, fixture.secondPartId]),
    ).toEqual(
      [fixture.firstPartId, fixture.secondPartId]
        .toSorted(compareCodeUnit)
        .map((retiredDecisionId) => ({
          retiredDecisionId,
          canonicalDecisionId: fixture.hostId,
          pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart,
        })),
    );
  });
});

test("a part of its host's own source is not folded, so reverse never meets a pair apply cannot write", async () => {
  await withCollectionParts(async (fixture) => {
    const outcomes = await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          {
            type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart,
            readPartHosts: pointingAtHost(fixture.hostId),
          },
          [fixture.candidate(fixture.sameSourcePartId)],
          async () => panic("A same-source part must not be reconciled"),
        ),
    );
    expect(outcomes).toEqual([
      { type: "skipped_changed", retiredId: fixture.sameSourcePartId },
    ]);
    expect(await aliasesOf([fixture.sameSourcePartId])).toEqual([]);
    expect(await fixture.ownerOf("host-post")).toEqual([
      { decisionId: fixture.sameSourcePartId },
    ]);
  });
});

test("a host erased between plan and write takes no part", async () => {
  await withCollectionParts(async (fixture) => {
    await db
      .update(caseLawDecisions)
      .set({ redactedAt: new Date("2026-12-18") })
      .where(eq(caseLawDecisions.id, fixture.hostId));
    const outcomes = await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          {
            type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart,
            readPartHosts: pointingAtHost(fixture.hostId),
          },
          fixture.candidates,
          async () => panic("No part of an erased host is reconciled"),
        ),
    );
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toContainEqual({
      type: "skipped_erased",
      retiredId: fixture.firstPartId,
    });
    expect(outcomes).toContainEqual({
      type: "skipped_erased",
      retiredId: fixture.secondPartId,
    });
    expect(
      await aliasesOf([fixture.firstPartId, fixture.secondPartId]),
    ).toEqual([]);
  });
});

test("a host retired between plan and write takes no part", async () => {
  await withCollectionParts(async (fixture) => {
    await db.insert(caseLawDecisionAliases).values({
      retiredDecisionId: fixture.hostId,
      canonicalDecisionId: fixture.otherHostId,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
    const outcomes = await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          {
            type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart,
            readPartHosts: pointingAtHost(fixture.hostId),
          },
          fixture.candidates,
          async () => panic("No part of a retired host is reconciled"),
        ),
    );
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toContainEqual({
      type: "separate_already_retired",
      retiredId: fixture.firstPartId,
    });
    expect(outcomes).toContainEqual({
      type: "separate_already_retired",
      retiredId: fixture.secondPartId,
    });
    expect(
      await aliasesOf([fixture.firstPartId, fixture.secondPartId]),
    ).toEqual([]);
    expect(await fixture.ownerOf("post-1")).toEqual([
      { decisionId: fixture.firstPartId },
    ]);
  });
});

/**
 * An alias with its moved identity, written as an apply of `pairKind` would
 * leave it.
 */
const aliasAsApplied = async ({
  retiredDecisionId,
  canonicalDecisionId,
  sourceId,
  sourceDocumentId,
  pairKind,
}: {
  retiredDecisionId: SafeId<"caseLawDecision">;
  canonicalDecisionId: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
  pairKind: CaseLawDecisionAliasPairKind;
}) => {
  // The identity moves first: a cross-source alias needs the canonical to own
  // a post of the retired row's source.
  await db
    .update(caseLawDecisionSourceIdentities)
    .set({ decisionId: canonicalDecisionId })
    .where(
      eq(caseLawDecisionSourceIdentities.sourceDocumentId, sourceDocumentId),
    );
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId,
    canonicalDecisionId,
    pairKind,
  });
  await db.insert(caseLawDecisionAliasMovedIdentities).values({
    retiredDecisionId,
    sourceId,
    sourceDocumentId,
  });
};

test("reverse takes only its own kind, never the other", async () => {
  await withCollectionParts(async (fixture) => {
    await inGraph(
      db,
      async (tx) =>
        await applyRepublishedDecisionBatch(
          tx,
          {
            type: CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart,
            readPartHosts: pointingAtHost(fixture.hostId),
          },
          [fixture.candidate(fixture.firstPartId)],
          async () => undefined,
        ),
    );
    await aliasAsApplied({
      retiredDecisionId: fixture.secondPartId,
      canonicalDecisionId: fixture.otherHostId,
      sourceId: fixture.collectionSource,
      sourceDocumentId: "post-2",
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
    const reverse = async (pairKind: CaseLawDecisionAliasPairKind) =>
      await inGraph(
        db,
        async (tx) =>
          await reverseRepublishedDecisionBatch(
            tx,
            pairKind,
            { type: "page", limit: 100 },
            async () => undefined,
          ),
      );
    const fixtureParts = [fixture.firstPartId, fixture.secondPartId];
    const ours = (
      outcomes: Awaited<ReturnType<typeof reverse>>,
    ): Awaited<ReturnType<typeof reverse>> =>
      outcomes.filter((outcome) => fixtureParts.includes(outcome.retiredId));

    // The republished reverse undoes the republished alias alone.
    expect(ours(await reverse(REPUBLISHED.type))).toEqual([
      { type: "reversed", retiredId: fixture.secondPartId },
    ]);
    expect(await fixture.ownerOf("post-2")).toEqual([
      { decisionId: fixture.secondPartId },
    ]);
    expect(await fixture.ownerOf("post-1")).toEqual([
      { decisionId: fixture.hostId },
    ]);

    // The collection-part reverse undoes the collection part alone.
    expect(
      ours(await reverse(CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart)),
    ).toEqual([{ type: "reversed", retiredId: fixture.firstPartId }]);
    expect(await fixture.ownerOf("post-1")).toEqual([
      { decisionId: fixture.firstPartId },
    ]);

    expect(await aliasesOf(fixtureParts)).toEqual([]);
  });
});
