import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import {
  DECISION_REVIEW_LINK_LIMIT,
  type DecisionReviewLink,
  type DecisionReviews,
  decisionReviewsSchema,
} from "@stll/api-contract/case-law-reviews";
import { docketFamilyKeyOf } from "@stll/api-contract/decision-docket-reference";
import {
  noticeTitleLabel,
  parseEcjNotice,
} from "@stll/case-law-parsers/eu-ecj-notice";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawDecisionReviews,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { decisionCitationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { writeDecisionReviews } from "@/api/handlers/case-law/ingestion/pipeline/decision-reviews";
import { planDecisionReviews } from "@/api/handlers/case-law/ingestion/review-extractors";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  decisionReviewStatus,
  readDecisionReviewsWithin,
  requireDecisionReviews,
} from "@/api/lib/case-law/decision-reviews";
import {
  NOTICE_MODIFIED_AT_METADATA_KEY,
  type NoticeDate,
  type NoticeDatedMetadata,
  noticeDateOf,
  withLastReadNotice,
} from "@/api/lib/case-law/notice-modified-at";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/** What every EU row states once the parser that keeps the date has read it. */
const REPLAYED = {
  [NOTICE_MODIFIED_AT_METADATA_KEY]: { type: "undated" },
} as const satisfies NoticeDatedMetadata;

test("public appeal evidence is bounded, publication gated and independent of unrelated corpus growth", async () => {
  await using client = await createTestPglite();
  let statements = 0;
  const db = drizzle({
    client,
    logger: {
      logQuery: () => {
        statements += 1;
      },
    },
  });
  const sourceId = createSafeId<"caseLawSource">();
  const closedSourceId = createSafeId<"caseLawSource">();
  const lowerId = createSafeId<"caseLawDecision">();
  const emptyId = createSafeId<"caseLawDecision">();
  const hiddenId = createSafeId<"caseLawDecision">();
  const crossCountryId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ id: sourceId, adapterKey: "appeal-public" }),
    caseLawSourceRow({
      id: closedSourceId,
      adapterKey: "appeal-closed",
      descriptor: {
        allowsRedistribution: false,
        allowsDerivedAi: false,
        attribution: null,
        license: "restricted",
      },
    }),
  ]);
  const decision = (
    id: typeof lowerId,
    selectedSourceId = sourceId,
    country = "CZE",
  ) => ({
    id,
    sourceId: selectedSourceId,
    country,
    court: "Nejvyšší správní soud",
    caseNumber: `7 As 32/2025-${id}`,
    language: "cs",
  });
  const reviewers = Array.from({ length: DECISION_REVIEW_LINK_LIMIT + 1 }, () =>
    createSafeId<"caseLawDecision">(),
  );
  await db
    .insert(caseLawDecisions)
    .values([
      decision(lowerId),
      decision(emptyId),
      decision(hiddenId, closedSourceId),
      decision(crossCountryId, sourceId, "SVK"),
      ...reviewers.map((id) => decision(id)),
    ]);
  await db.insert(caseLawDecisionReviews).values(
    [...reviewers, hiddenId, crossCountryId].map(
      (reviewingDecisionId) =>
        ({
          reviewingDecisionId,
          reviewedDecisionId: lowerId,
          reviewedCaseNumber: "25 A 20/2024-35",
          reviewedCitationKey: "25a20/2024",
          reviewedDocketFamilyKey: "25a20/2024",
          reviewedCourt: "Krajský soud v Ostravě",
          reviewedDecisionDate: "2025-01-16",
          outcome: "upheld",
          source: "opening",
          evidenceClassification: "opening_only",
          openingEvidence: [],
          parserVersion: 1,
        }) satisfies typeof caseLawDecisionReviews.$inferInsert,
    ),
  );
  const read = async () =>
    await withPublicLawReaderRole(db, async (tx) => {
      const before = statements;
      const map = await readDecisionReviewsWithin({
        decisionIds: [lowerId, emptyId, hiddenId],
        countries: ["CZE"],
        tx,
      });
      expect(statements - before).toBe(2);
      return map;
    });
  const before = await read();
  const evidence = requireDecisionReviews(before, lowerId);
  expect(v.safeParse(decisionReviewsSchema, evidence).success).toBe(true);
  expect(evidence.status).toBe("unknown");
  expect(evidence.reviewedByTruncated).toBe(true);
  expect(evidence.reviewedBy.length).toBeGreaterThan(0);
  expect(evidence.reviewedBy.length).toBeLessThanOrEqual(
    DECISION_REVIEW_LINK_LIMIT,
  );
  expect(
    evidence.reviewedBy.every(({ reviewingDecisionId }) =>
      reviewers.some((id) => id === reviewingDecisionId),
    ),
  ).toBe(true);
  expect(requireDecisionReviews(before, emptyId)).toMatchObject({
    status: "none_found",
    basis: "available_corpus",
    reason: "no_link_in_corpus",
  });
  expect(requireDecisionReviews(before, hiddenId).reviews).toEqual([]);
  await db
    .insert(caseLawDecisions)
    .values(
      Array.from({ length: 200 }, () =>
        decision(createSafeId<"caseLawDecision">()),
      ),
    );
  expect(await read()).toEqual(before);
  const page = await withPublicLawReaderRole(db, async (tx) =>
    readDecisionReviewsWithin({
      tx,
      decisionIds: [crossCountryId, emptyId],
      countries: ["CZE", "SVK"],
    }),
  );
  expect(
    v.parse(
      decisionReviewsSchema,
      requireDecisionReviews(page, crossCountryId),
    ),
  ).toMatchObject({
    status: "not_read",
    reason: "reviews_not_extracted_check_court_register",
  });
  expect(
    v.parse(decisionReviewsSchema, requireDecisionReviews(page, emptyId)),
  ).toMatchObject({
    status: "none_found",
    reason: "no_link_in_corpus",
  });
  expect(decisionReviewStatus(evidence.reviewedBy)).toBe("upheld");
  const first =
    evidence.reviewedBy.at(0) ?? panic("Review fixture has no evidence");
  expect(
    decisionReviewStatus([
      ...evidence.reviewedBy,
      { ...first, outcome: "overturned" },
    ]),
  ).toBe("unknown");
  expect(decisionReviewStatus([{ ...first, evidenceStatus: "conflict" }])).toBe(
    "unknown",
  );
  expect(decisionReviewStatus([{ ...first, outcome: "pending" }])).toBe(
    "under_review",
  );
  const cappedId = createSafeId<"caseLawDecision">();
  const hiddenReviewers = Array.from(
    { length: DECISION_REVIEW_LINK_LIMIT + 1 },
    (_, index) =>
      toSafeId<"caseLawDecision">(
        `00000000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
      ),
  );
  await db
    .insert(caseLawDecisions)
    .values([
      decision(cappedId),
      ...hiddenReviewers.map((id) => decision(id, closedSourceId)),
    ]);
  await db.insert(caseLawDecisionReviews).values(
    [...hiddenReviewers, first.reviewingDecisionId].map(
      (reviewingDecisionId) =>
        ({
          reviewingDecisionId: toSafeId<"caseLawDecision">(reviewingDecisionId),
          reviewedDecisionId: cappedId,
          reviewedCaseNumber: "25 A 20/2024-35",
          reviewedCitationKey: "25a20/2024",
          reviewedDocketFamilyKey: "25a20/2024",
          reviewedCourt: "Krajský soud v Ostravě",
          outcome: "upheld",
          source: "opening",
          evidenceClassification: "opening_only",
          openingEvidence: [],
          parserVersion: 1,
        }) satisfies typeof caseLawDecisionReviews.$inferInsert,
    ),
  );
  const capped = await withPublicLawReaderRole(db, async (tx) =>
    requireDecisionReviews(
      await readDecisionReviewsWithin({ decisionIds: [cappedId], tx }),
      cappedId,
    ),
  );
  expect(capped).toMatchObject({
    status: "unknown",
    reviewedBy: [],
    reviewedByTruncated: true,
  });
});

test("one EU edge serves each translation in both directions and repeated evidence collapses", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "eu-ecj" }));
  const versions = (caseNumber: string, ecli: string) =>
    ["fr", "pl", "en"].map((language) => ({
      id: createSafeId<"caseLawDecision">(),
      country: "EU",
      sourceId,
      caseNumber,
      language,
      ecli,
      languageGroupKey: ecli,
      court: caseNumber.startsWith("C") ? "Court of Justice" : "General Court",
      // A version without the review says nothing: its notice was not read.
      metadata: {
        [NOTICE_MODIFIED_AT_METADATA_KEY]: { type: "unread", reason: "absent" },
      } satisfies NoticeDatedMetadata,
    }));
  const lower = versions("T-134/25", "ECLI:EU:T:2026:35");
  const higher = versions("C-108/26 RX", "ECLI:EU:C:2026:838");
  const unrelated =
    versions("T-134/25", "ECLI:EU:T:2026:36").at(0) ?? panic("Missing order");
  unrelated.language = "cs";
  const target = lower.at(0) ?? panic("Missing judgment");
  await db.insert(caseLawDecisions).values([...lower, ...higher, unrelated]);
  // The second version stores the same answer, so the two collapse.
  const outcome = "set_aside_in_whole_or_part";
  for (const reviewer of higher.slice(0, 2)) {
    await db.insert(caseLawDecisionReviews).values({
      reviewingDecisionId: reviewer.id,
      reviewedDecisionId: target.id,
      reviewedCaseNumber: target.caseNumber,
      reviewedCourt: target.court,
      reviewedCitationKey: target.ecli,
      reviewedDocketFamilyKey: "t134/25",
      source: "metadata",
      evidenceClassification: "metadata_only",
      outcome,
      openingEvidence: [],
      parserVersion: 3,
    });
    const map = await withPublicLawReaderRole(
      db,
      async (tx) =>
        await readDecisionReviewsWithin({
          decisionIds: [...higher, ...lower, unrelated].map(({ id }) => id),
          countries: ["EU"],
          tx,
        }),
    );
    for (const { id } of lower) {
      expect(requireDecisionReviews(map, id).status).toBe(outcome);
      expect(requireDecisionReviews(map, id).reviewedBy).toEqual([
        expect.objectContaining({
          reviewedDecisionId: id,
          reviewingCaseNumber: "C-108/26 RX",
          outcome,
        }),
      ]);
    }
    // The Court of Justice says nothing about appeals against it and still
    // names the ruling it reviewed; the General Court's silence stays unread.
    for (const { id } of higher) {
      expect(requireDecisionReviews(map, id)).toMatchObject({
        status: "not_applicable",
        reason: "last_instance_court",
      });
      expect(requireDecisionReviews(map, id).reviews).toEqual([
        expect.objectContaining({
          reviewingDecisionId: id,
          reviewedDecisionId: target.id,
        }),
      ]);
    }
    expect(requireDecisionReviews(map, unrelated.id).status).toBe("not_read");
    expect(requireDecisionReviews(map, unrelated.id).reviewedBy).toEqual([]);
  }
});

const shuffled = <T>(items: readonly T[], seed: number): T[] => {
  let state = seed;
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    const current = copy[index] ?? panic("Shuffle index out of range");
    const swap = copy[other] ?? panic("Shuffle index out of range");
    copy[index] = swap;
    copy[other] = current;
  }
  return copy;
};

const EU_LANGUAGES = ["bg", "cs", "da", "de", "el", "en", "es", "et"] as const;

type ProceedingsCase = {
  proceedings: number;
  languages: number;
  targetEcli: "all" | "one_missing" | "none";
  seed: number;
};

/**
 * What a reader shows of one subject, independent of which row stood for a
 * work. Each corpus has its own source, so earlier corpora in the same
 * database share no language versions with it.
 */
const shownProceedings = async (
  db: ReturnType<typeof drizzle>,
  { proceedings, languages, targetEcli, seed }: ProceedingsCase,
) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: sourceId,
      adapterKey: `eu-reviews-${seed}-${languages}`,
    }),
  );
  const rowsOf = (
    work: { celex: string; caseNumber: string; ecli: string; court: string },
    count: number,
    ecliOf: (index: number) => string | null,
  ) =>
    EU_LANGUAGES.slice(0, count).map((language, index) => {
      const ecli = ecliOf(index);
      return {
        id: createSafeId<"caseLawDecision">(),
        country: "EU",
        sourceId,
        court: work.court,
        caseNumber: work.caseNumber,
        language,
        ecli,
        languageGroupKey: ecli ?? `${sourceId}:${work.caseNumber}`,
        metadata: { celex: work.celex, ...REPLAYED },
      };
    });
  const targetWork = {
    celex: "62025TJ0134",
    caseNumber: "T-134/25",
    ecli: "ECLI:EU:T:2026:35",
    court: "General Court",
  };
  const targets = rowsOf(targetWork, 4, (index) =>
    targetEcli === "none" || (targetEcli === "one_missing" && index === 1)
      ? null
      : targetWork.ecli,
  );
  // Proceeding 0 overturns and sorts last by docket, where an id cap cut it.
  const outcomes = ["overturned", "upheld", "pending", "partly"] as const;
  const reviewerWorks = Array.from({ length: proceedings }, (_, index) => {
    const number = String(900 - index).padStart(4, "0");
    return {
      celex: `62026CJ${number}`,
      caseNumber: `C-${900 - index}/26 P`,
      ecli: `ECLI:EU:C:2026:${900 - index}`,
      court: "Court of Justice",
      outcome: outcomes[index % outcomes.length] ?? panic("No outcome"),
    };
  });
  const reviewers = reviewerWorks.map((work) => ({
    work,
    rows: rowsOf(work, languages, () => work.ecli),
  }));
  const allRows = [...targets, ...reviewers.flatMap(({ rows }) => rows)];
  // Assign the generated ids in a shuffled order, so no id order favours a work.
  const ids = shuffled(
    allRows.map(({ id }) => id),
    seed,
  );
  for (const [index, row] of allRows.entries()) {
    row.id = ids[index] ?? panic("Missing shuffled id");
  }
  await db.insert(caseLawDecisions).values(allRows);
  const representative =
    shuffled(targets, seed + 1).at(0) ?? panic("No target");
  const edges = reviewers.flatMap(({ work, rows }) =>
    rows.flatMap((row) => [
      {
        reviewingDecisionId: row.id,
        reviewedDecisionId: representative.id,
        reviewedCaseNumber: targetWork.caseNumber,
        reviewedCourt: targetWork.court,
        reviewedCitationKey: targetWork.celex,
        reviewedDocketFamilyKey: "t134/25",
        source: "metadata" as const,
        evidenceClassification: "metadata_only" as const,
        // Every translation stores the answer of the work's one notice.
        outcome: work.outcome,
        openingEvidence: [],
        parserVersion: 1,
      },
      // The first proceeding is a joined appeal against a second ruling.
      ...(work === reviewerWorks.at(0)
        ? [
            {
              reviewingDecisionId: row.id,
              reviewedDecisionId: null,
              reviewedCaseNumber: "T-200/25",
              reviewedCourt: targetWork.court,
              reviewedCitationKey: "62025TJ0200",
              reviewedDocketFamilyKey: "t200/25",
              source: "metadata" as const,
              evidenceClassification: "metadata_only" as const,
              outcome: "unknown" as const,
              openingEvidence: [],
              parserVersion: 1,
            },
          ]
        : []),
    ]),
  );
  await db.insert(caseLawDecisionReviews).values(shuffled(edges, seed + 2));
  const subjectIds = [
    ...targets.map(({ id }) => id),
    ...reviewers.flatMap(({ rows }) => rows.map(({ id }) => id)),
  ];
  const map = new Map<SafeId<"caseLawDecision">, DecisionReviews>();
  for (
    let start = 0;
    start < subjectIds.length;
    start += LIMITS.caseLawSearchPageSizeMax
  ) {
    const page = await withPublicLawReaderRole(
      db,
      async (tx) =>
        await readDecisionReviewsWithin({
          decisionIds: subjectIds.slice(
            start,
            start + LIMITS.caseLawSearchPageSizeMax,
          ),
          countries: ["EU"],
          tx,
        }),
    );
    for (const [id, read] of page) {
      map.set(id, read);
    }
  }
  const incoming = targets.map(({ id }) => {
    const read = requireDecisionReviews(map, id);
    return {
      status: read.status,
      truncated: read.reviewedByTruncated,
      links: read.reviewedBy
        .map(
          ({ reviewingCaseNumber, outcome, reviewedDecisionId }) =>
            `${reviewingCaseNumber}:${outcome}:${reviewedDecisionId === id}`,
        )
        .toSorted(),
    };
  });
  const outgoing = reviewers.flatMap(({ work, rows }) =>
    rows.map(({ id }) => {
      const read = requireDecisionReviews(map, id);
      return {
        work: work.caseNumber,
        truncated: read.reviewsTruncated,
        links: read.reviews
          .map(
            ({ reviewedCaseNumber, outcome }) =>
              `${reviewedCaseNumber}:${outcome}`,
          )
          .toSorted(),
      };
    }),
  );
  return { incoming, outgoing };
};

// timeout: one PGlite schema boot, then fifteen corpora of up to 268 language rows.
test(
  "translations never count against the review cap: proceedings shown match one language alone",
  async () => {
    await using client = await createTestPglite();
    const db = drizzle({ client });
    const cases: Omit<ProceedingsCase, "languages">[] = [
      { proceedings: 1, targetEcli: "all", seed: 1 },
      { proceedings: 5, targetEcli: "all", seed: 5 },
      { proceedings: 2, targetEcli: "one_missing", seed: 2 },
      { proceedings: 5, targetEcli: "none", seed: 3 },
      {
        proceedings: DECISION_REVIEW_LINK_LIMIT + 1,
        targetEcli: "one_missing",
        seed: 4,
      },
    ];
    for (const scenario of cases) {
      const baseline = await shownProceedings(db, {
        ...scenario,
        languages: 1,
      });
      const capped = scenario.proceedings > DECISION_REVIEW_LINK_LIMIT;
      for (const view of baseline.incoming) {
        // Every target translation, with or without an ECLI, shows the work's links.
        expect(view).toEqual(
          baseline.incoming.at(0) ?? panic("No target view"),
        );
        expect(view.truncated).toBe(capped);
        expect(view.links).toHaveLength(
          Math.min(scenario.proceedings, DECISION_REVIEW_LINK_LIMIT),
        );
        expect(view.links).toContain("C-900/26 P:overturned:true");
      }
      expect(baseline.outgoing.at(0)?.links).toEqual([
        "T-134/25:overturned",
        "T-200/25:unknown",
      ]);
      for (const languages of [3, EU_LANGUAGES.length]) {
        const translated = await shownProceedings(db, {
          ...scenario,
          languages,
        });
        expect(translated.incoming).toEqual(baseline.incoming);
        const byWork = new Map(
          baseline.outgoing.map(({ work, ...view }) => [work, view]),
        );
        for (const { work, ...view } of translated.outgoing) {
          expect(view).toEqual(byWork.get(work) ?? panic("Unknown work"));
        }
      }
    }
  },
  { timeout: 120_000 },
);

/** What a reader shows of one link: its docket, outcome and evidence. */
const shownLink = (link: DecisionReviewLink, docket: string) =>
  `${docket}:${link.outcome}:${link.evidenceStatus}`;

/** The notices of five rulings, as the Court's data states them. */
const EU_NOTICES = [
  {
    celex: "62026CJ0108",
    caseNumber: "C-108/26 RX",
    target: {
      celex: "62025TJ0134",
      caseNumber: "T-134/25",
      ecli: "ECLI:EU:T:2026:35",
    },
    relation: null,
    codes: ["PREJ", "REEX"],
    title: [
      "Judgment of the Court.#Review of the judgment of the General Court of 21 January 2026 (T‑134/25, EU:T:2026:35)#Case C-108/26 RX.",
    ],
    outcome: "unknown",
  },
  {
    celex: "62022CJ0611",
    caseNumber: "C-611/22 P",
    target: {
      celex: "62021TJ0227",
      caseNumber: "T-227/21",
      ecli: "ECLI:EU:T:2022:447",
    },
    relation: "declaresVoid",
    codes: ["ANNU=RF", "ANNU=OB", "ANNU=RI", "PVOI=OB"],
    title: [],
    outcome: "set_aside_in_whole_or_part",
  },
  {
    celex: "62019CJ0883",
    caseNumber: "C-883/19 P",
    target: {
      celex: "62017TJ0105",
      caseNumber: "T-105/17",
      ecli: "ECLI:EU:T:2019:675",
    },
    relation: "declaresVoid",
    codes: ["ANNU", "PVOI=RF", "PVOI=RI", "PVOI=OB"],
    title: [],
    outcome: "set_aside_in_whole_or_part",
  },
  {
    celex: "62019CJ0362",
    caseNumber: "C-362/19 P",
    target: {
      celex: "62016TJ0865",
      caseNumber: "T-865/16",
      ecli: "ECLI:EU:T:2019:113",
    },
    relation: "declaresVoid",
    codes: ["ANNU", "PVOI=OB"],
    title: [],
    outcome: "set_aside_in_whole_or_part",
  },
  {
    celex: "62023CJ0540",
    caseNumber: "C-540/23 P",
    target: {
      celex: "62021TJ0201",
      caseNumber: "T-201/21",
      ecli: "ECLI:EU:T:2023:333",
    },
    relation: "confirms",
    codes: ["ANNU", "PVOI=RF"],
    title: [],
    outcome: "upheld",
  },
] as const;

test("every language version of a work stores and shows the one answer its notice gives", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "eu-appeals" }));
  for (const notice of EU_NOTICES) {
    const metadata = {
      ...REPLAYED,
      celex: notice.celex,
      reviewRelations: {
        work: [notice.celex],
        confirms: notice.relation === "confirms" ? [notice.target.celex] : [],
        declaresVoid:
          notice.relation === "declaresVoid" ? [notice.target.celex] : [],
        amends: [],
      },
      procedureType: notice.codes.map((code) => ({ code })),
      title: notice.title.flatMap((record) => noticeTitleLabel(record) ?? []),
      noticeTitle: [...notice.title],
      caseIdentifier: [notice.caseNumber],
    };
    const targetId = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id: targetId,
      country: "EU",
      sourceId,
      court: "General Court",
      caseNumber: notice.target.caseNumber,
      docketFamilyKey: docketFamilyKeyOf(notice.target.caseNumber, "EU"),
      language: "en",
      ecli: notice.target.ecli,
      languageGroupKey: notice.target.ecli,
      metadata: { celex: notice.target.celex },
    });
    const rows = ["en", "fr", "cs"].map((language) => ({
      id: createSafeId<"caseLawDecision">(),
      language,
    }));
    await db.insert(caseLawDecisions).values(
      rows.map(({ id, language }) => ({
        id,
        country: "EU",
        sourceId,
        court: "Court of Justice",
        caseNumber: notice.caseNumber,
        language,
        ecli: null,
        languageGroupKey: `${sourceId}:${notice.caseNumber}`,
        metadata,
      })),
    );
    for (const { id, language } of rows) {
      // Each version is planned with text of its own, which nothing reads.
      const reviews = planDecisionReviews({
        country: "EU",
        sections: [
          {
            type: "ruling",
            index: 0,
            title: null,
            text: `${language}: Sets aside the judgment. Dismisses the appeal.`,
          },
        ],
        metadata,
      });
      await runCitationGraphTransaction(
        transactionScopedDb(db),
        async (tx) =>
          await writeDecisionReviews(tx, {
            decisionId: id,
            country: "EU",
            previousIdentity: null,
            reviews,
          }),
      );
    }
    const read = await withPublicLawReaderRole(
      db,
      async (tx) =>
        await readDecisionReviewsWithin({
          decisionIds: [targetId, ...rows.map(({ id }) => id)],
          countries: ["EU"],
          tx,
        }),
    );
    const incoming = requireDecisionReviews(read, targetId);
    expect({
      celex: notice.celex,
      status: incoming.status,
      links: incoming.reviewedBy.map(
        (link) =>
          `${shownLink(link, link.reviewingCaseNumber)}:${link.reviewedDecisionId === targetId}`,
      ),
    }).toEqual({
      celex: notice.celex,
      status: notice.outcome,
      links: [`${notice.caseNumber}:${notice.outcome}:metadata_only:true`],
    });
    for (const { id } of rows) {
      expect(
        requireDecisionReviews(read, id).reviews.map((link) =>
          shownLink(link, link.reviewedCaseNumber),
        ),
      ).toEqual([
        `${notice.target.caseNumber}:${notice.outcome}:metadata_only`,
      ]);
    }
  }
});

/** Every stored result an EU language version can carry. */
const VERSION_RESULTS = [
  ["set_aside_in_whole_or_part", "metadata_only"],
  ["upheld", "metadata_only"],
  ["unknown", "metadata_only"],
  ["unknown", "conflict"],
] as const satisfies readonly (readonly [
  DecisionReviewLink["outcome"],
  DecisionReviewLink["evidenceStatus"],
])[];
/** A version that stores no review: its notice states no relation. */
const NO_REVIEW = ["none", "none"] as const;
type VersionResult = (typeof VERSION_RESULTS)[number] | typeof NO_REVIEW;
/** The two moments a dated notice states, oldest first. */
const NOTICE_INSTANTS = [
  "2025-08-21T21:30:18.794Z",
  "2026-01-07T15:20:17.302Z",
] as const;
/**
 * What a row records of its notice, as one word: nothing (not replayed since
 * the date is kept), a notice not read for this work, a read one without a
 * date, or one of the two moments. `unread after` is a notice not read beside
 * the date of the one read before it.
 */
const NOTICE_RECORDS = [
  "missing",
  "unread",
  "undated",
  ...NOTICE_INSTANTS,
] as const;
const [OLDER_INSTANT, NEWER_INSTANT] = NOTICE_INSTANTS;
const UNREAD_AFTER = [
  "unread after undated",
  `unread after ${OLDER_INSTANT}`,
  `unread after ${NEWER_INSTANT}`,
] as const;
type NoticeRecord =
  (typeof NOTICE_RECORDS)[number] | (typeof UNREAD_AFTER)[number];
/** The moment a record places its review at, `undated`, or undefined for none. */
const keptRecord = (record: NoticeRecord) =>
  ["undated", ...NOTICE_INSTANTS].find(
    (kept) => record === kept || record === `unread after ${kept}`,
  );
const isUnread = (record: NoticeRecord) => record.startsWith("unread");
const storedNoticeDate = (record: NoticeRecord): NoticeDate | undefined => {
  if (record === "missing") {
    return undefined;
  }
  const kept = keptRecord(record);
  if (kept === undefined) {
    return { type: "unread", reason: "absent" };
  }
  const date =
    kept === "undated"
      ? ({ type: "undated" } as const)
      : ({ type: "dated", at: kept } as const);
  return isUnread(record)
    ? { type: "unread", reason: "absent", lastRead: date }
    : date;
};
/** One stored version: its result and what its row records of the notice. */
type StoredVersion = readonly [...VersionResult, NoticeRecord];
const versionsOf = (
  results: readonly VersionResult[],
  records: readonly NoticeRecord[],
): StoredVersion[] =>
  results.flatMap((result) =>
    records.map((record) => [...result, record] as const),
  );

/** Every sequence of `length` versions, so every order too. */
const sequencesOf = (
  length: number,
  versions: readonly StoredVersion[],
): StoredVersion[][] =>
  length === 0
    ? [[]]
    : sequencesOf(length - 1, versions).flatMap((sequence) =>
        versions.map((version) => [...sequence, version]),
      );

const [SET_ASIDE, UPHELD] = VERSION_RESULTS;
const REPLAYED_RECORDS = ["unread", "undated", ...NOTICE_INSTANTS] as const;
const VERSION_MATRICES = [
  {
    versions: "one or two versions",
    sequences: [
      // Every result beside every other, under every pair of notice records.
      ...[1, 2].flatMap((length) =>
        sequencesOf(length, versionsOf(VERSION_RESULTS, REPLAYED_RECORDS)),
      ),
      // A version not yet replayed, alone and beside every record.
      ...versionsOf([SET_ASIDE], ["missing"]).flatMap((legacy) => [
        [legacy],
        ...versionsOf([UPHELD], NOTICE_RECORDS).flatMap((other) => [
          [legacy, other],
          [other, legacy],
        ]),
      ]),
    ],
    works: 16 + 256 + 1 + 10,
    multisets: 16 + 136 + 1 + 5,
  },
  {
    versions: "three versions",
    sequences: [
      // No date places them in time.
      ...sequencesOf(3, versionsOf(VERSION_RESULTS, ["undated"])),
      // Each is dated, or its notice was not read.
      ...sequencesOf(
        3,
        versionsOf([SET_ASIDE, UPHELD], ["unread", ...NOTICE_INSTANTS]),
      ),
    ],
    works: 64 + 216,
    multisets: 20 + 56,
  },
  {
    versions: "versions without the review",
    sequences: [
      // One beside a version with it, under every pair of notice records.
      ...versionsOf([NO_REVIEW], NOTICE_RECORDS).flatMap((without) =>
        versionsOf([SET_ASIDE], NOTICE_RECORDS).flatMap((other) => [
          [without, other],
          [other, without],
        ]),
      ),
      ...sequencesOf(
        3,
        versionsOf([NO_REVIEW, SET_ASIDE], ["unread", ...NOTICE_INSTANTS]),
      ),
    ],
    works: 50 + 216,
    multisets: 25 + 56,
  },
  {
    versions: "two versions, either no longer read",
    // Each beside one that says otherwise, under every record of that one.
    sequences: [
      { result: SET_ASIDE, others: [UPHELD, NO_REVIEW] },
      { result: NO_REVIEW, others: [SET_ASIDE] },
    ].flatMap(({ result, others }) =>
      versionsOf([result], UNREAD_AFTER).flatMap((unread) =>
        versionsOf(others, [...UNREAD_AFTER, ...REPLAYED_RECORDS]).flatMap(
          (other) => [
            [unread, other],
            [other, unread],
          ],
        ),
      ),
    ),
    works: 84 + 42,
    multisets: 42 + 21 - 9,
  },
  {
    versions: "three versions, some no longer read",
    sequences: sequencesOf(
      3,
      versionsOf(
        [SET_ASIDE, UPHELD],
        [
          `unread after ${OLDER_INSTANT}`,
          `unread after ${NEWER_INSTANT}`,
          OLDER_INSTANT,
        ],
      ),
    ),
    works: 216,
    multisets: 56,
  },
] as const;

// timeout: one PGlite schema boot and under 300 works of up to three versions.
test.each(VERSION_MATRICES)(
  "the newest notice answers, and versions that still disagree read as unknown, in any order: $versions",
  async ({ sequences, works: workCount, multisets }) => {
    await using client = await createTestPglite();
    const db = drizzle({ client });
    const sourceId = createSafeId<"caseLawSource">();
    await db
      .insert(caseLawSources)
      .values(caseLawSourceRow({ id: sourceId, adapterKey: "eu-orders" }));
    const targetId = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id: targetId,
      country: "EU",
      sourceId,
      court: "General Court",
      caseNumber: "T-134/25",
      language: "en",
      ecli: "ECLI:EU:T:2026:35",
      languageGroupKey: "ECLI:EU:T:2026:35",
      metadata: { celex: "62025TJ0134" },
    });
    expect(sequences).toHaveLength(workCount);
    // Rows are created in sequence order, so ids follow it within a work.
    const works = sequences.map((sequence, index) => {
      const number = 100 + index;
      const celex = `62026CJ0${number}`;
      return {
        sequence,
        rows: sequence.map(
          ([outcome, evidenceClassification, record], position) => ({
            id: createSafeId<"caseLawDecision">(),
            language: EU_LANGUAGES[position] ?? panic("No language"),
            celex,
            caseNumber: `C-${number}/26 P`,
            outcome,
            evidenceClassification,
            noticeDate: storedNoticeDate(record),
          }),
        ),
      };
    });
    const rows = works.flatMap((work) => work.rows);
    await db.insert(caseLawDecisions).values(
      rows.map(({ id, language, celex, caseNumber, noticeDate }) => ({
        id,
        country: "EU",
        sourceId,
        court: "Court of Justice",
        caseNumber,
        language,
        ecli: null,
        languageGroupKey: `${sourceId}:${caseNumber}`,
        metadata:
          noticeDate === undefined
            ? { celex }
            : { celex, [NOTICE_MODIFIED_AT_METADATA_KEY]: noticeDate },
      })),
    );
    await db.insert(caseLawDecisionReviews).values(
      rows.flatMap(({ id, outcome, evidenceClassification }) =>
        outcome === "none" || evidenceClassification === "none"
          ? []
          : [
              {
                reviewingDecisionId: id,
                reviewedDecisionId: targetId,
                reviewedCaseNumber: "T-134/25",
                reviewedCourt: "General Court",
                reviewedCitationKey: "ECLI:EU:T:2026:35",
                reviewedDocketFamilyKey: "t134/25",
                source: "metadata",
                evidenceClassification,
                outcome,
                openingEvidence: [],
                parserVersion: 1,
              } satisfies typeof caseLawDecisionReviews.$inferInsert,
            ],
      ),
    );
    const read = new Map<SafeId<"caseLawDecision">, DecisionReviews>();
    for (
      let start = 0;
      start < rows.length;
      start += LIMITS.caseLawSearchPageSizeMax
    ) {
      const page = await withPublicLawReaderRole(
        db,
        async (tx) =>
          await readDecisionReviewsWithin({
            decisionIds: rows
              .slice(start, start + LIMITS.caseLawSearchPageSizeMax)
              .map(({ id }) => id),
            countries: ["EU"],
            tx,
          }),
      );
      for (const [id, view] of page) {
        read.set(id, view);
      }
    }
    const byMultiset = new Map<string, string>();
    for (const { sequence, rows: versions } of works) {
      const views = versions.map(({ id }) =>
        requireDecisionReviews(read, id).reviews.map((link) =>
          shownLink(link, link.reviewedCaseNumber),
        ),
      );
      const view = views.at(0) ?? panic("No view");
      // Every translation shows its work the same way.
      for (const other of views) {
        expect(other).toEqual(view);
      }
      // The same versions in another order show the same.
      const multiset = sequence.map((result) => result.join("/")).toSorted();
      const key = multiset.join(",");
      const earlier = byMultiset.get(key);
      if (earlier === undefined) {
        byMultiset.set(key, view.join(","));
      } else {
        expect({ multiset, view: view.join(",") }).toEqual({
          multiset,
          view: earlier,
        });
      }
      // One version not yet replayed holds back the whole work.
      if (sequence.some((version) => version[2] === "missing")) {
        expect({ sequence, view }).toEqual({ sequence, view: [] });
        continue;
      }
      // The newest date decides, with the versions no date places in time.
      const newestOf = (versionsRead: readonly StoredVersion[]) =>
        NOTICE_INSTANTS.findLast((instant) =>
          versionsRead.some((version) => keptRecord(version[2]) === instant),
        );
      const newestRead = newestOf(
        sequence.filter((version) => !isUnread(version[2])),
      );
      const newestKept = newestOf(sequence);
      const anyKept = sequence.some(
        (version) => keptRecord(version[2]) !== undefined,
      );
      const deciding = sequence.filter(([outcome, , record]) => {
        const kept = keptRecord(record);
        if (kept === undefined) {
          // Of an unknown age: it yields to every date, and cannot say that
          // there is no review.
          return !anyKept && outcome !== "none";
        }
        // A version no longer read yields to any newer notice.
        return (
          kept === "undated" ||
          kept === (isUnread(record) ? newestKept : newestRead)
        );
      });
      // They agree only when they store the same outcome; an unknown
      // version beside a known one is a disagreement too, and so is one
      // whose notice states no relation.
      const stored = new Set(deciding.map(([outcome]) => outcome));
      if ([...stored].every((outcome) => outcome === "none")) {
        expect({ sequence, view }).toEqual({ sequence, view: [] });
        continue;
      }
      const disagree =
        stored.size > 1 ||
        deciding.some(([, evidence]) => evidence === "conflict");
      const [only] = stored;
      const expected = disagree
        ? "unknown:conflict"
        : `${only ?? panic("No version")}:metadata_only`;
      expect({ sequence, view }).toEqual({
        sequence,
        view: [`T-134/25:${expected}`],
      });
    }
    expect(byMultiset.size).toBe(multisets);
  },
  { timeout: 120_000 },
);

const APPEAL_CELEX = "62026CJ0700";
const APPEALED_CELEX = "62025TJ0700";

/** One branch notice: its work, and its date and relation to the ruling, if any. */
const appealNotice = (
  celex: string,
  day: string | null,
  relation: string | null,
) => {
  const date =
    day === null
      ? ""
      : `<LASTMODIFICATIONDATE><VALUE>${day}T00:00:00Z</VALUE></LASTMODIFICATIONDATE>`;
  const related =
    relation === null
      ? ""
      : `<${relation}><SAMEAS><URI><TYPE>celex</TYPE><IDENTIFIER>${APPEALED_CELEX}</IDENTIFIER></URI></SAMEAS></${relation}>`;
  return `<NOTICE type="branch"><WORK><RESOURCE_LEGAL_ID_CELEX><VALUE>${celex}</VALUE></RESOURCE_LEGAL_ID_CELEX>${date}${related}</WORK></NOTICE>`;
};
const CONFIRMS = "CASE-LAW_CONFIRMS_RESOURCE_LEGAL";
const DECLARES_VOID = "CASE-LAW_DECLARES_VOID_RESOURCE_LEGAL";

/**
 * What a row of the appeal stores of a notice, as the adapter derives it;
 * `null` is a crawl that found none.
 */
const appealMetadata = (
  xml: string | null,
  code: string,
): NoticeDatedMetadata => {
  if (xml === null) {
    return {
      celex: APPEAL_CELEX,
      [NOTICE_MODIFIED_AT_METADATA_KEY]: { type: "unread", reason: "absent" },
    };
  }
  const { reviewRelations, modifiedAt } = parseEcjNotice(xml);
  return {
    celex: APPEAL_CELEX,
    reviewRelations,
    procedureType: [{ code }],
    [NOTICE_MODIFIED_AT_METADATA_KEY]: noticeDateOf({
      celex: APPEAL_CELEX,
      work: reviewRelations.work,
      modifiedAt,
    }),
  };
};

const UPHELD_LINK = "C-700/26 P:upheld:metadata_only";
const SET_ASIDE_LINK = "C-700/26 P:set_aside_in_whole_or_part:metadata_only";

/**
 * A ruling and the two language versions of its appeal, none replayed yet.
 * `readNotice` replays one version with a notice, and `shown` is what a
 * reader of the ruling sees.
 */
const appealCorpus = async (db: ReturnType<typeof drizzle>) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "eu-notices" }));
  const appealed = createSafeId<"caseLawDecision">();
  const older = createSafeId<"caseLawDecision">();
  const newer = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values([
    {
      id: appealed,
      country: "EU",
      sourceId,
      court: "General Court",
      caseNumber: "T-700/25",
      docketFamilyKey: docketFamilyKeyOf("T-700/25", "EU"),
      language: "en",
      languageGroupKey: "ECLI:EU:T:2026:700",
      metadata: { celex: APPEALED_CELEX },
    },
    ...[older, newer].map((id, index) => ({
      id,
      country: "EU",
      sourceId,
      court: "Court of Justice",
      caseNumber: "C-700/26 P",
      language: index === 0 ? "en" : "fr",
      docketFamilyKey: docketFamilyKeyOf("C-700/26 P", "EU"),
      languageGroupKey: `${sourceId}:C-700/26 P`,
      metadata: { celex: APPEAL_CELEX },
    })),
  ]);
  const readNotice = async (
    id: SafeId<"caseLawDecision">,
    xml: string | null,
    code: string,
  ) => {
    const metadata = appealMetadata(xml, code);
    const [stored] = await db
      .select({ metadata: caseLawDecisions.metadata })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id));
    await db
      .update(caseLawDecisions)
      .set({ metadata: withLastReadNotice(metadata, stored?.metadata ?? null) })
      .where(eq(caseLawDecisions.id, id));
    const reviews = planDecisionReviews({
      country: "EU",
      sections: [],
      metadata,
    });
    await runCitationGraphTransaction(
      transactionScopedDb(db),
      async (tx) =>
        await writeDecisionReviews(tx, {
          decisionId: id,
          country: "EU",
          previousIdentity: null,
          reviews,
        }),
    );
    return reviews;
  };
  const shown = async () => {
    const read = await withPublicLawReaderRole(
      db,
      async (tx) =>
        await readDecisionReviewsWithin({
          decisionIds: [appealed],
          countries: ["EU"],
          tx,
        }),
    );
    const { status, reviewedBy } = requireDecisionReviews(read, appealed);
    return {
      status,
      links: reviewedBy.map((link) =>
        shownLink(link, link.reviewingCaseNumber),
      ),
    };
  };
  /** Back to what the older parser stored: no date and no review. */
  const unreplay = async () => {
    await db
      .delete(caseLawDecisionReviews)
      .where(
        inArray(caseLawDecisionReviews.reviewingDecisionId, [older, newer]),
      );
    await db
      .update(caseLawDecisions)
      .set({ metadata: { celex: APPEAL_CELEX } })
      .where(inArray(caseLawDecisions.id, [older, newer]));
  };
  return { older, newer, readNotice, shown, unreplay };
};

/**
 * A judgment and an order on one docket, and the two language versions of an
 * appeal. `store` gives a version a dismissed appeal against one of the acts,
 * read of a notice with the given date; `views` is what each page shows.
 */
const twoActsCorpus = async (db: ReturnType<typeof drizzle>) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "eu-acts" }));
  const judgment = createSafeId<"caseLawDecision">();
  const order = createSafeId<"caseLawDecision">();
  const older = createSafeId<"caseLawDecision">();
  const newer = createSafeId<"caseLawDecision">();
  const celexOf = new Map([
    [judgment, "62025TJ0701"],
    [order, "62025TO0701"],
  ]);
  const row = (
    id: SafeId<"caseLawDecision">,
    caseNumber: string,
    celex: string,
    language: string,
  ) => ({
    id,
    country: "EU",
    sourceId,
    court: caseNumber.startsWith("C") ? "Court of Justice" : "General Court",
    caseNumber,
    language,
    docketFamilyKey: docketFamilyKeyOf(caseNumber, "EU"),
    languageGroupKey: `${sourceId}:${celex}`,
    metadata: { celex },
  });
  await db
    .insert(caseLawDecisions)
    .values([
      row(judgment, "T-701/25", "62025TJ0701", "en"),
      row(order, "T-701/25", "62025TO0701", "en"),
      row(older, "C-701/26 P", "62026CJ0701", "en"),
      row(newer, "C-701/26 P", "62026CJ0701", "fr"),
    ]);
  const store = async (
    version: SafeId<"caseLawDecision">,
    act: SafeId<"caseLawDecision">,
    day: string | null,
  ) => {
    const noticeDate: NoticeDate =
      day === null
        ? { type: "undated" }
        : { type: "dated", at: `${day}T00:00:00Z` };
    await db
      .update(caseLawDecisions)
      .set({
        metadata: {
          celex: "62026CJ0701",
          [NOTICE_MODIFIED_AT_METADATA_KEY]: noticeDate,
        },
      })
      .where(eq(caseLawDecisions.id, version));
    await db
      .delete(caseLawDecisionReviews)
      .where(eq(caseLawDecisionReviews.reviewingDecisionId, version));
    await db.insert(caseLawDecisionReviews).values({
      reviewingDecisionId: version,
      reviewedDecisionId: act,
      reviewedCaseNumber: "T-701/25",
      reviewedCourt: "General Court",
      reviewedCitationKey: celexOf.get(act) ?? panic("Not an act"),
      reviewedDocketFamilyKey:
        docketFamilyKeyOf("T-701/25", "EU") ?? panic("No docket family"),
      source: "metadata",
      evidenceClassification: "metadata_only",
      outcome: "upheld",
      openingEvidence: [],
      parserVersion: 1,
    });
  };
  const reviewer = "outgoing" as const;
  const views = async () => {
    const read = await withPublicLawReaderRole(
      db,
      async (tx) =>
        await readDecisionReviewsWithin({
          decisionIds: [judgment, order, older, newer],
          countries: ["EU"],
          tx,
        }),
    );
    const incomingOf = (id: SafeId<"caseLawDecision">) => ({
      reviewedBy: requireDecisionReviews(read, id).reviewedBy.map((link) =>
        shownLink(link, link.reviewingCaseNumber),
      ),
    });
    return {
      judgment: incomingOf(judgment),
      order: incomingOf(order),
      [reviewer]: [older, newer].flatMap((id) =>
        requireDecisionReviews(read, id).reviews.map(
          ({ reviewedDecisionId }) => reviewedDecisionId,
        ),
      ),
    };
  };
  return { judgment, order, reviewer, older, newer, store, views };
};

test("a work shows no review until each of its versions is replayed, then the newest notice decides in any order", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { older, newer, readNotice, shown, unreplay } = await appealCorpus(db);
  const replays = [
    async () =>
      await readNotice(
        older,
        appealNotice(APPEAL_CELEX, "2026-03-01", CONFIRMS),
        "PVOI=RF",
      ),
    async () =>
      await readNotice(
        newer,
        appealNotice(APPEAL_CELEX, "2026-03-02", DECLARES_VOID),
        "PVOI=OB",
      ),
  ];
  for (const order of [replays, replays.toReversed()]) {
    await unreplay();
    for (const replay of order) {
      // Held back, and never a statement that there is no appeal.
      expect(await shown()).toEqual({ status: "not_read", links: [] });
      expect(await replay()).toHaveLength(1);
    }
    expect(await shown()).toEqual({
      status: "set_aside_in_whole_or_part",
      links: [SET_ASIDE_LINK],
    });
  }
});

test("a newer notice without the relation ends an older version's review, whatever that version reads later", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { older, newer, readNotice, shown, unreplay } = await appealCorpus(db);
  const dated = async () =>
    await readNotice(
      older,
      appealNotice(APPEAL_CELEX, "2026-03-01", CONFIRMS),
      "PVOI=RF",
    );
  const dropped = async () =>
    await readNotice(
      newer,
      appealNotice(APPEAL_CELEX, "2026-03-02", null),
      "PVOI=RF",
    );
  const ended = { status: "not_read" as const, links: [] };
  for (const order of [
    [dated, dropped],
    [dropped, dated],
  ]) {
    await unreplay();
    for (const replay of order) {
      await replay();
    }
    expect(await shown()).toEqual(ended);
  }
  const conflict = {
    status: "unknown" as const,
    links: ["C-700/26 P:unknown:conflict"],
  };
  // Its next notice is not read, so the version keeps the stored review, which
  // stays the older one however often that repeats.
  for (let refresh = 0; refresh < 2; refresh += 1) {
    expect(await readNotice(older, null, "PVOI=RF")).toBeNull();
    expect(await shown()).toEqual(ended);
  }
  // The newest notice stated no relation. Once it is no longer read, the older
  // one does not decide in its place, and reading it again settles the answer.
  await dated();
  expect(await readNotice(newer, null, "PVOI=RF")).toBeNull();
  expect(await shown()).toEqual(conflict);
  await dropped();
  expect(await shown()).toEqual(ended);

  // Nothing places an undated notice in time, so a disagreement stays open.
  await readNotice(
    older,
    appealNotice(APPEAL_CELEX, null, CONFIRMS),
    "PVOI=RF",
  );
  expect(await shown()).toEqual(conflict);
  await dated();
  await readNotice(newer, appealNotice(APPEAL_CELEX, null, null), "PVOI=RF");
  expect(await shown()).toEqual(conflict);
});

test("a version under another case number and without an ECLI still holds its work back", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { older, newer, readNotice, shown } = await appealCorpus(db);
  const rename = async (caseNumber: string, docketFamilyKey: string | null) =>
    await db
      .update(caseLawDecisions)
      .set({ caseNumber, docketFamilyKey, languageGroupKey: "renamed" })
      .where(eq(caseLawDecisions.id, newer));
  await readNotice(
    older,
    appealNotice(APPEAL_CELEX, "2026-03-01", CONFIRMS),
    "PVOI=RF",
  );
  // A docket without a family leaves only the CELEX, which the public reader
  // cannot look up until it may read the publisher's id. Known: this version
  // is not found yet, so it does not hold the work back.
  await rename("C-700/26 RX", docketFamilyKeyOf("C-700/26 RX", "EU"));
  expect(docketFamilyKeyOf("C-700/26 RX", "EU")).toBeNull();
  expect(await shown()).toEqual({ status: "upheld", links: [UPHELD_LINK] });

  await rename("C-700/26", docketFamilyKeyOf("C-700/26", "EU"));
  expect(await shown()).toEqual({ status: "not_read", links: [] });
  await readNotice(
    newer,
    appealNotice(APPEAL_CELEX, "2026-03-02", DECLARES_VOID),
    "PVOI=OB",
  );
  expect(await shown()).toEqual({
    status: "set_aside_in_whole_or_part",
    links: [SET_ASIDE_LINK],
  });
});

test("a later missing, damaged or foreign notice keeps a version's old review and never dates it", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { older, newer, readNotice, shown } = await appealCorpus(db);
  await readNotice(
    older,
    appealNotice(APPEAL_CELEX, "2026-03-01", CONFIRMS),
    "PVOI=RF",
  );
  // The other version is replayed too, and has no notice yet.
  expect(await readNotice(newer, null, "PVOI=OB")).toBeNull();
  const upheld = { status: "upheld" as const, links: [UPHELD_LINK] };
  expect(await shown()).toEqual(upheld);

  // The printed dates are later than the correction's.
  const unreadNotices = [
    null,
    appealNotice(APPEAL_CELEX, "2026-03-03", CONFIRMS).slice(0, -1),
    appealNotice("62026CJ0701", "2026-03-03", CONFIRMS),
  ];
  for (const xml of unreadNotices) {
    expect(await readNotice(older, xml, "PVOI=RF")).toBeNull();
    // With no other version read, the stored review still answers.
    expect(await shown()).toEqual(upheld);
  }

  await readNotice(
    newer,
    appealNotice(APPEAL_CELEX, "2026-03-02", DECLARES_VOID),
    "PVOI=OB",
  );
  const setAside = {
    status: "set_aside_in_whole_or_part" as const,
    links: [SET_ASIDE_LINK],
  };
  // The stored review keeps the date it was read of, so the newer one decides.
  for (const xml of unreadNotices) {
    expect(await readNotice(older, xml, "PVOI=RF")).toBeNull();
    expect(await shown()).toEqual(setAside);
  }

  // The newest notice decides while it is read. Once it is no longer read the
  // older one does not decide in its place: the answer is open until the
  // newest is read again, or another version reads a newer one.
  const open = {
    status: "unknown" as const,
    links: ["C-700/26 P:unknown:conflict"],
  };
  const readOlder = async () =>
    await readNotice(
      older,
      appealNotice(APPEAL_CELEX, "2026-03-01", CONFIRMS),
      "PVOI=RF",
    );
  const readNewer = async () =>
    await readNotice(
      newer,
      appealNotice(APPEAL_CELEX, "2026-03-02", DECLARES_VOID),
      "PVOI=OB",
    );
  await readOlder();
  expect(await shown()).toEqual(setAside);
  for (const xml of unreadNotices) {
    expect(await readNotice(newer, xml, "PVOI=OB")).toBeNull();
    expect(await shown()).toEqual(open);
    await readNewer();
    expect(await shown()).toEqual(setAside);
  }
  expect(await readNotice(newer, null, "PVOI=OB")).toBeNull();
  expect(await shown()).toEqual(open);
  await readNotice(
    older,
    appealNotice(APPEAL_CELEX, "2026-03-04", CONFIRMS),
    "PVOI=RF",
  );
  expect(await shown()).toEqual(upheld);
});

test("a capped page keeps the overturning review first, however the planner joins its rows", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "capped-order" }));
  const reviewed = createSafeId<"caseLawDecision">();
  const reviewers = Array.from(
    { length: DECISION_REVIEW_LINK_LIMIT + 1 },
    (_, index) =>
      toSafeId<"caseLawDecision">(
        `00000000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
      ),
  );
  const last = reviewers.at(-1) ?? panic("No reviewer");
  await db.insert(caseLawDecisions).values(
    [reviewed, ...reviewers].map((id) => ({
      id,
      sourceId,
      country: "CZE",
      court: "Nejvyšší správní soud",
      caseNumber: `7 As 32/2025-${id}`,
      language: "cs",
    })),
  );
  await db.insert(caseLawDecisionReviews).values(
    reviewers.map(
      (reviewingDecisionId) =>
        ({
          reviewingDecisionId,
          reviewedDecisionId: reviewed,
          reviewedCaseNumber: "25 A 20/2024-35",
          reviewedCitationKey: "25a20/2024",
          reviewedDocketFamilyKey: "25a20/2024",
          reviewedCourt: "Krajský soud v Ostravě",
          outcome: reviewingDecisionId === last ? "overturned" : "upheld",
          source: "opening",
          evidenceClassification: "opening_only",
          openingEvidence: [],
          parserVersion: 1,
        }) satisfies typeof caseLawDecisionReviews.$inferInsert,
    ),
  );
  for (const nestedLoops of ["on", "off"]) {
    const { reviewedBy, reviewedByTruncated } = await withPublicLawReaderRole(
      db,
      async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL enable_nestloop = ${nestedLoops}`));
        return requireDecisionReviews(
          await readDecisionReviewsWithin({
            decisionIds: [reviewed],
            countries: ["CZE"],
            tx,
          }),
          reviewed,
        );
      },
    );
    expect({
      nestedLoops,
      reviewedByTruncated,
      reviewers: reviewedBy.map(
        ({ reviewingDecisionId }) => reviewingDecisionId,
      ),
    }).toEqual({
      nestedLoops,
      reviewedByTruncated: true,
      reviewers: [last, ...reviewers.slice(0, DECISION_REVIEW_LINK_LIMIT - 1)],
    });
  }
});

test("a review is shown on the act the deciding notice names, not on another act of its docket", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { judgment, order, reviewer, older, newer, store, views } =
    await twoActsCorpus(db);
  const incoming = (outcome: string) => ({
    reviewedBy: [`C-701/26 P:${outcome}`],
  });
  const none = { reviewedBy: [] };
  // Both versions were read of one notice date or another; the older named
  // the order, the newer names the judgment.
  await store(older, order, "2026-03-01");
  await store(newer, judgment, "2026-03-02");
  expect(await views()).toEqual({
    judgment: incoming("upheld:metadata_only"),
    order: none,
    [reviewer]: [judgment, judgment],
  });
  // Nothing places either notice in time: each act may be the one reviewed,
  // and the appeal links to neither.
  await store(older, order, null);
  await store(newer, judgment, null);
  expect(await views()).toEqual({
    judgment: incoming("unknown:conflict"),
    order: incoming("unknown:conflict"),
    [reviewer]: [null, null],
  });
});

/** A recorded Cellar notice, as the adapter stores its facts. */
const recordedNoticeMetadata = async (celex: string) => {
  const facts = parseEcjNotice(
    new TextDecoder().decode(
      Bun.gunzipSync(
        await Bun.file(
          new URL(
            `../../handlers/case-law/ingestion/adapters/__fixtures__/eu-ecj-${celex}.en.notice.xml.gz`,
            import.meta.url,
          ),
        ).bytes(),
      ),
    ),
  );
  return {
    celex,
    reviewRelations: facts.reviewRelations,
    procedureType: facts.procedureType,
    title: facts.title,
    noticeTitle: facts.noticeTitle,
    caseIdentifier: facts.caseIdentifier,
    [NOTICE_MODIFIED_AT_METADATA_KEY]: noticeDateOf({
      celex,
      work: facts.reviewRelations.work,
      modifiedAt: facts.modifiedAt,
    }),
  };
};

/** A whole notice of an act, with the procedure codes the Court records. */
const actMetadata = (
  celex: string,
  codes: readonly string[],
  noticeTitle: readonly string[] = [],
) => ({
  celex,
  noticeTitle: [...noticeTitle],
  reviewRelations: {
    work: [celex],
    confirms: [],
    declaresVoid: [],
    amends: [],
  },
  procedureType: codes.map((code) => ({ code })),
  [NOTICE_MODIFIED_AT_METADATA_KEY]: { type: "undated" },
});

/** Court of Justice acts, each written and settled as ingestion does it. */
const remedyCorpus = async (db: ReturnType<typeof drizzle>) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "eu-remedies" }));
  const settle = async (
    id: SafeId<"caseLawDecision">,
    metadata: Record<string, unknown>,
  ) => {
    const reviews = planDecisionReviews({
      country: "EU",
      sections: [],
      metadata,
    });
    await runCitationGraphTransaction(
      async (run) => await db.transaction(run),
      async (tx) =>
        await writeDecisionReviews(
          asTestRaw<Parameters<typeof writeDecisionReviews>[0]>(tx),
          { decisionId: id, country: "EU", previousIdentity: null, reviews },
        ),
    );
  };
  const insertAct = async ({
    celex,
    caseNumber,
    languages = ["en"],
    metadata = {
      celex,
      [NOTICE_MODIFIED_AT_METADATA_KEY]: { type: "unread", reason: "absent" },
    },
  }: {
    celex: string;
    caseNumber: string;
    languages?: readonly string[];
    metadata?: Record<string, unknown>;
  }) => {
    const ids = languages.map(() => createSafeId<"caseLawDecision">());
    await db.insert(caseLawDecisions).values(
      ids.map((id, index) => ({
        id,
        country: "EU",
        sourceId,
        court: "Court of Justice",
        caseNumber,
        citationKey: decisionCitationKeyOf({
          caseNumber,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: "EU",
        }),
        docketFamilyKey: docketFamilyKeyOf(caseNumber, "EU"),
        language: languages[index] ?? panic("No language for a version"),
        ecli: null,
        languageGroupKey: `${sourceId}:${celex}`,
        metadata,
      })),
    );
    for (const id of ids) {
      await settle(id, metadata);
    }
    return ids;
  };
  /** A later observation of a stored act: its metadata, then its reviews. */
  const observeAgain = async (
    id: SafeId<"caseLawDecision">,
    metadata: Record<string, unknown>,
  ) => {
    await db
      .update(caseLawDecisions)
      .set({ metadata })
      .where(eq(caseLawDecisions.id, id));
    await settle(id, metadata);
  };
  /** The ruling a remedy is linked to, or the stored reason it has none. */
  const settledOf = async (reviewer: SafeId<"caseLawDecision">) => {
    const rows = await db
      .select({
        target: caseLawDecisionReviews.reviewedDecisionId,
        reason: caseLawDecisionReviews.unlinkedReason,
      })
      .from(caseLawDecisionReviews)
      .where(eq(caseLawDecisionReviews.reviewingDecisionId, reviewer));
    expect(rows).toHaveLength(1);
    return rows[0] ?? panic("A remedy has no stored review");
  };
  return { insertAct, observeAgain, settle, settledOf };
};

const firstVersion = (ids: readonly SafeId<"caseLawDecision">[]) =>
  ids[0] ?? panic("A seeded act has no version");

/** What the public reader answers for one EU ruling. */
const readEuReviews = async (
  db: ReturnType<typeof drizzle>,
  id: SafeId<"caseLawDecision">,
) => {
  const reviews = requireDecisionReviews(
    await withPublicLawReaderRole(
      db,
      async (tx) =>
        await readDecisionReviewsWithin({
          decisionIds: [id],
          countries: ["EU"],
          tx,
        }),
    ),
    id,
  );
  expect(v.is(decisionReviewsSchema, reviews)).toBe(true);
  return reviews;
};

test.each([
  // The first order on each docket is itself a remedy, numbered like a ruling.
  { order: "62016CO0180", judgment: "62016CJ0180", docket: "C-180/16" },
  { order: "62016CO0422", judgment: "62016CJ0422", docket: "C-422/16" },
])(
  "a remedy on $docket waits for the ruling that decided the case, never settling on the order beside it",
  async ({ order, judgment, docket }) => {
    await using client = await createTestPglite();
    const db = drizzle({ client });
    const { insertAct, observeAgain, settle, settledOf } =
      await remedyCorpus(db);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const reasons = () =>
      warn.mock.calls.flatMap(([event, fields]) =>
        event === "case_law.eu_review.remedy_unlinked" ? [fields] : [],
      );
    try {
      const rectifying = firstVersion(
        await insertAct({
          celex: order,
          caseNumber: docket,
          metadata: await recordedNoticeMetadata(order),
        }),
      );
      const revisionCelex = `${order}(01)`;
      const revision = actMetadata(revisionCelex, ["REVI=RI"]);
      const revising = firstVersion(
        await insertAct({
          celex: revisionCelex,
          caseNumber: docket,
          metadata: revision,
        }),
      );
      const thirdPartyCelex = order.replace("CO", "CT");
      const opposing = firstVersion(
        await insertAct({
          celex: thirdPartyCelex,
          caseNumber: docket,
          metadata: actMetadata(thirdPartyCelex, []),
        }),
      );
      const remedies = [rectifying, revising, opposing];
      const settled = async () => await Promise.all(remedies.map(settledOf));
      const all = <T>(state: T) => remedies.map(() => state);
      expect(await settled()).toEqual(
        all({ target: null, reason: "deciding_ruling_absent" }),
      );
      expect(reasons()).toEqual(
        [order, revisionCelex, thirdPartyCelex].map((celex) => ({
          celex,
          reason: "deciding_ruling_absent",
        })),
      );

      // Listed only: the ruling is known to exist, and not published.
      const decided = await recordedNoticeMetadata("62016CJ0180");
      const ruling = firstVersion(
        await insertAct({
          celex: judgment,
          caseNumber: docket,
          metadata: {
            celex: judgment,
            _stellaPartialObservation: { isListingOnly: true },
          },
        }),
      );
      // The ruling's arrival alone restates why each remedy is unlinked.
      expect(await settled()).toEqual(
        all({ target: null, reason: "deciding_ruling_withheld" }),
      );
      warn.mockClear();
      await settle(revising, revision);
      expect(reasons()).toEqual([
        { celex: revisionCelex, reason: "deciding_ruling_withheld" },
      ]);

      // A notice whose codes do not name it the ruling: the remedies stay
      // unlinked, and the ruling's own answer says that there are some.
      await observeAgain(ruling, actMetadata(judgment, []));
      expect(await settled()).toEqual(
        all({ target: null, reason: "deciding_ruling_unidentified" }),
      );
      expect(await readEuReviews(db, ruling)).toMatchObject({
        status: "not_applicable",
        reason: "remedy_unlinked",
        reviewedBy: [],
      });

      // Its own notice names it the ruling, and every remedy settles on it.
      await observeAgain(ruling, {
        ...actMetadata(judgment, []),
        procedureType: decided.procedureType,
      });
      expect(await settled()).toEqual(all({ target: ruling, reason: null }));
      expect(await readEuReviews(db, ruling)).toMatchObject({
        status: "not_applicable",
        reason: "last_instance_court",
      });

      // A later notice that no longer does unlinks them again.
      await observeAgain(ruling, actMetadata(judgment, ["PREJ", "TAXE"]));
      expect(await settled()).toEqual(
        all({ target: null, reason: "deciding_ruling_unidentified" }),
      );
    } finally {
      warn.mockRestore();
    }
  },
);

test("a remedy finds a ruling stored as dockets were printed before 1989, in either order of arrival", async () => {
  const ruling = {
    celex: "61978CJ0120",
    caseNumber: "120/78",
    metadata: actMetadata("61978CJ0120", ["PREJ"]),
  };
  const remedy = {
    celex: "61978CO0120(01)",
    caseNumber: "120/78",
    metadata: actMetadata("61978CO0120(01)", ["RECT"]),
  };
  for (const isRulingFirst of [true, false]) {
    await using client = await createTestPglite();
    const { insertAct, settledOf } = await remedyCorpus(drizzle({ client }));
    const earlier = firstVersion(
      await insertAct(isRulingFirst ? ruling : remedy),
    );
    const later = firstVersion(
      await insertAct(isRulingFirst ? remedy : ruling),
    );
    expect(await settledOf(isRulingFirst ? later : earlier)).toEqual({
      target: isRulingFirst ? earlier : later,
      reason: null,
    });
  }
});

test("an order beside a ruling never takes its remedies, whichever field prints its form", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { insertAct, settledOf } = await remedyCorpus(db);
  // An order on costs that records a result, its form in the title alone.
  const costs = firstVersion(
    await insertAct({
      celex: "62016CO0180",
      caseNumber: "C-180/16",
      metadata: actMetadata(
        "62016CO0180",
        ["PVOI=RF"],
        ["Order of the Court.#Case C-180/16 P-DEP."],
      ),
    }),
  );
  const remedy = firstVersion(
    await insertAct({
      celex: "62016CO0180(01)",
      caseNumber: "C-180/16",
      metadata: actMetadata("62016CO0180(01)", ["RECT"]),
    }),
  );
  expect(await settledOf(remedy)).toEqual({
    target: null,
    reason: "deciding_ruling_absent",
  });
  // Nor does its own answer claim that the remedy may be against it.
  expect(await readEuReviews(db, costs)).toMatchObject({
    status: "not_applicable",
    reason: "last_instance_court",
  });
});

test("a ruling a remedy may be against says that one is unlinked, under either spelling of its docket, and only while the remedy is public", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { insertAct } = await remedyCorpus(db);
  // An order on a reference may have closed the case: its codes do not say.
  const order = firstVersion(
    await insertAct({
      celex: "61978CO0120",
      caseNumber: "120/78",
      metadata: actMetadata("61978CO0120", ["PREJ"], ["Case 120/78."]),
    }),
  );
  const unrelated = firstVersion(
    await insertAct({
      celex: "61978CJ0121",
      caseNumber: "121/78",
      metadata: actMetadata("61978CJ0121", ["PREJ"]),
    }),
  );
  const none = { status: "not_applicable", reason: "last_instance_court" };
  expect(await readEuReviews(db, order)).toMatchObject(none);
  const remedy = firstVersion(
    await insertAct({
      celex: "61978CO0120(01)",
      caseNumber: "120/78",
      metadata: actMetadata("61978CO0120(01)", ["RECT"]),
    }),
  );
  expect(await readEuReviews(db, order)).toMatchObject({
    status: "not_applicable",
    reason: "remedy_unlinked",
    reviewedBy: [],
  });
  // Neither another docket's ruling nor the remedy itself is the one.
  expect(await readEuReviews(db, unrelated)).toMatchObject(none);
  expect(await readEuReviews(db, remedy)).toMatchObject(none);
  await db
    .update(caseLawDecisions)
    .set({ redactedAt: new Date("2026-01-01T00:00:00Z") })
    .where(eq(caseLawDecisions.id, remedy));
  expect(await readEuReviews(db, order)).toMatchObject(none);
});

test("the newest notice of a remedy says whether it is linked, and none does while a version waits for its replay", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { insertAct, observeAgain } = await remedyCorpus(db);
  // Its codes do not name it the ruling, so ingestion links no remedy to it.
  const ruling = firstVersion(
    await insertAct({
      celex: "62016CJ0180",
      caseNumber: "C-180/16",
      metadata: actMetadata("62016CJ0180", []),
    }),
  );
  const celex = "62016CO0180(01)";
  const [unlinkedVersion, otherVersion] = await insertAct({
    celex,
    caseNumber: "C-180/16",
    languages: ["en", "fr"],
    metadata: actMetadata(celex, ["RECT"]),
  });
  if (unlinkedVersion === undefined || otherVersion === undefined) {
    return panic("A seeded remedy has no second version");
  }
  const [older, newer] = NOTICE_INSTANTS;
  const at = (instant: string) => ({ type: "dated", at: instant }) as const;
  const unreadAfter = (instant: string) =>
    ({ type: "unread", reason: "absent", lastRead: at(instant) }) as const;
  const answerWith = async (
    unlinkedDate: NoticeDate,
    other: { says: "linked" | "no remedy"; date: NoticeDate | undefined },
  ) => {
    await observeAgain(unlinkedVersion, {
      ...actMetadata(celex, ["RECT"]),
      [NOTICE_MODIFIED_AT_METADATA_KEY]: unlinkedDate,
    });
    await observeAgain(otherVersion, {
      ...actMetadata(celex, other.says === "linked" ? ["RECT"] : []),
      [NOTICE_MODIFIED_AT_METADATA_KEY]: other.date,
    });
    const stored = await db
      .update(caseLawDecisionReviews)
      .set({ reviewedDecisionId: ruling, unlinkedReason: null })
      .where(eq(caseLawDecisionReviews.reviewingDecisionId, otherVersion))
      .returning({ id: caseLawDecisionReviews.reviewingDecisionId });
    expect(stored).toHaveLength(other.says === "linked" ? 1 : 0);
    const reviews = await readEuReviews(db, ruling);
    return {
      reason: "reason" in reviews ? reviews.reason : null,
      listed: reviews.reviewedBy.length,
    };
  };
  for (const says of ["linked", "no remedy"] as const) {
    // A newer notice supersedes the version that is linked to none.
    for (const stale of [at(older), unreadAfter(older)]) {
      expect(
        await answerWith(stale, { says, date: at(newer) }),
        `${says} after ${stale.type}`,
      ).toEqual({
        reason: "last_instance_court",
        listed: says === "linked" ? 1 : 0,
      });
    }
    // An older one does not.
    expect(await answerWith(at(newer), { says, date: at(older) })).toEqual({
      reason: "remedy_unlinked",
      listed: 0,
    });
    // One not replayed yet may be newer.
    expect(await answerWith(at(newer), { says, date: undefined })).toEqual({
      reason: "remedies_partial",
      listed: 0,
    });
  }
});

test("a final ruling's links are read before its empty answer", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { insertAct } = await remedyCorpus(db);
  const ruling = firstVersion(
    await insertAct({
      celex: "62019CJ0012",
      caseNumber: "C-12/19",
      metadata: actMetadata("62019CJ0012", ["PREJ"]),
    }),
  );
  const reviewer = firstVersion(
    await insertAct({
      celex: "62020CJ0044",
      caseNumber: "C-44/20",
      metadata: actMetadata("62020CJ0044", ["PVOI=RF"]),
    }),
  );
  // No writer stores an appeal link to a final ruling. One that is there is
  // shown for what it is, never hidden behind the empty answer.
  await db.insert(caseLawDecisionReviews).values({
    reviewingDecisionId: reviewer,
    reviewedDecisionId: ruling,
    reviewedCaseNumber: "T-12/19",
    reviewedCitationKey: "t-12/19",
    reviewedDocketFamilyKey: "t-12/19",
    reviewedCourt: "General Court",
    outcome: "upheld",
    source: "metadata",
    evidenceClassification: "metadata_only",
    openingEvidence: [],
    parserVersion: 6,
  });
  expect(await readEuReviews(db, ruling)).toMatchObject({
    status: "upheld",
    reviewedBy: [{ kind: "appeal" }],
  });
  // Beside a remedy it is a broken owner rule, and no answer is given.
  await insertAct({
    celex: "62019CO0012",
    caseNumber: "C-12/19",
    metadata: actMetadata("62019CO0012", ["RECT"]),
  });
  expect(String(await rejectionOf(readEuReviews(db, ruling)))).toContain(
    "A ruling has both appeal and remedy links",
  );
});

test("a final ruling whose remedies are read in part says so, and never an appeal status", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { insertAct } = await remedyCorpus(db);
  const ruling = firstVersion(
    await insertAct({
      celex: "62019CJ0012",
      caseNumber: "C-12/19",
      metadata: actMetadata("62019CJ0012", ["PREJ"]),
    }),
  );
  const read = async () =>
    requireDecisionReviews(
      await withPublicLawReaderRole(
        db,
        async (tx) =>
          await readDecisionReviewsWithin({
            decisionIds: [ruling],
            countries: ["EU"],
            tx,
          }),
      ),
      ruling,
    );
  await insertAct({
    celex: "62019CO0012",
    caseNumber: "C-12/19",
    metadata: actMetadata("62019CO0012", ["RECT"]),
  });
  expect(await read()).toMatchObject({
    status: "not_applicable",
    reason: "last_instance_court",
    reviewedBy: [{ kind: "rectification" }],
  });
  // A revision not replayed yet is held back.
  const held = "62019CO0012(01)";
  await insertAct({
    celex: held,
    caseNumber: "C-12/19",
    metadata: {
      ...actMetadata(held, ["REVI=OB"]),
      [NOTICE_MODIFIED_AT_METADATA_KEY]: undefined,
    },
  });
  const partial = await read();
  expect(partial).toMatchObject({
    status: "not_applicable",
    reason: "remedies_partial",
    reviewedByTruncated: false,
    reviewedBy: [{ kind: "rectification" }],
  });
  expect(v.is(decisionReviewsSchema, partial)).toBe(true);
  // More remedies than one answer lists.
  const numbered = Array.from(
    { length: DECISION_REVIEW_LINK_LIMIT },
    (_, index) => `62019CO0012(${String(index + 2).padStart(2, "0")})`,
  );
  for (const celex of numbered) {
    await insertAct({
      celex,
      caseNumber: "C-12/19",
      metadata: actMetadata(celex, ["RECT"]),
    });
  }
  expect(await read()).toMatchObject({
    status: "not_applicable",
    reason: "remedies_partial",
    reviewedByTruncated: true,
  });
});

test("a rectified or revised ruling says so by kind, stays final, and a docket with two deciding rulings settles on neither", async () => {
  await using client = await createTestPglite();
  const db = drizzle({ client });
  const { insertAct } = await remedyCorpus(db);
  // C-180/16 P: the judgment, the Advocate General's opinion beside it, and
  // the order rectifying the judgment, in two languages.
  const judgment = firstVersion(
    await insertAct({
      celex: "62016CJ0180",
      caseNumber: "C-180/16 P",
      metadata: actMetadata("62016CJ0180", ["ANNU", "SANC", "PVOI=RF"]),
    }),
  );
  await insertAct({ celex: "62016CC0180", caseNumber: "C-180/16 P" });
  const rectifying = await insertAct({
    celex: "62016CO0180",
    caseNumber: "C-180/16 P-REC",
    languages: ["en", "fr"],
    metadata: await recordedNoticeMetadata("62016CO0180"),
  });
  // C-577/18 P: the order disposing of the appeal, another order numbered
  // beside it, and the inadmissible revision.
  const order = firstVersion(
    await insertAct({
      celex: "62018CO0577",
      caseNumber: "C-577/18 P",
      metadata: actMetadata(
        "62018CO0577",
        ["RESP", "FONC", "PVOI=RI"],
        ["Order of the Court.#Case C-577/18 P."],
      ),
    }),
  );
  await insertAct({ celex: "62018CO0577(02)", caseNumber: "C-577/18 P" });
  const revising = firstVersion(
    await insertAct({
      celex: "62018CO0577(01)",
      caseNumber: "C-577/18 P-REV",
      metadata: await recordedNoticeMetadata("62018CO0577(01)"),
    }),
  );
  // C-9/20 P: a judgment and an order that both decide on one docket, and an
  // application to supplement that names neither.
  const first = firstVersion(
    await insertAct({
      celex: "62020CJ0009",
      caseNumber: "C-9/20 P",
      metadata: actMetadata("62020CJ0009", ["PVOI=OB"]),
    }),
  );
  await insertAct({
    celex: "62020CO0009",
    caseNumber: "C-9/20 P",
    metadata: actMetadata(
      "62020CO0009",
      ["PVOI=RF"],
      ["Order of the Court.#Case C-9/20 P."],
    ),
  });
  const supplementing = firstVersion(
    await insertAct({
      celex: "62020CO0009(01)",
      caseNumber: "C-9/20 P",
      metadata: actMetadata("62020CO0009(01)", ["PVOI", "OMST=RF"]),
    }),
  );
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    assertRemedyReads({
      read: await withPublicLawReaderRole(
        db,
        async (tx) =>
          await readDecisionReviewsWithin({
            decisionIds: [
              judgment,
              order,
              first,
              ...rectifying,
              revising,
              supplementing,
            ],
            countries: ["EU"],
            tx,
          }),
      ),
      unclassifiedCounts: warn.mock.calls.filter(
        ([message]) =>
          message === "case_law.decision_reviews.unclassified_links",
      ),
      ids: { judgment, order, first, rectifying, supplementing },
    });
  } finally {
    warn.mockRestore();
  }
});

/** What the reader answers for the seeded remedies. */
const assertRemedyReads = ({
  read,
  unclassifiedCounts,
  ids: { judgment, order, first, rectifying, supplementing },
}: {
  read: ReadonlyMap<SafeId<"caseLawDecision">, DecisionReviews>;
  unclassifiedCounts: readonly unknown[];
  ids: Record<
    "judgment" | "order" | "first" | "supplementing",
    SafeId<"caseLawDecision">
  > & { rectifying: readonly SafeId<"caseLawDecision">[] };
}) => {
  const shown = (link: DecisionReviewLink, docket: string) =>
    `${link.kind}:${docket}:${link.outcome}`;
  const incoming = (id: SafeId<"caseLawDecision">) => {
    const reviews = requireDecisionReviews(read, id);
    return {
      status: reviews.status,
      reason: "reason" in reviews ? reviews.reason : null,
      reviewedBy: reviews.reviewedBy.map((link) => ({
        link: shown(link, link.reviewingCaseNumber),
        resolved: link.reviewedDecisionId === id,
      })),
    };
  };
  // A remedy is listed by kind; the final ruling's status stays silent on
  // appeals.
  expect(incoming(judgment)).toEqual({
    status: "not_applicable",
    reason: "last_instance_court",
    reviewedBy: [
      { link: "rectification:C-180/16 P-REC:unknown", resolved: true },
    ],
  });
  expect(incoming(order)).toEqual({
    status: "not_applicable",
    reason: "last_instance_court",
    reviewedBy: [{ link: "revision:C-577/18 P-REV:upheld", resolved: true }],
  });
  // Two deciding rulings on one docket: the link is kept, unresolved, and the
  // ruling it may be against says so. The remedy itself says nothing of it.
  expect(incoming(first)).toEqual({
    status: "not_applicable",
    reason: "remedy_unlinked",
    reviewedBy: [],
  });
  expect(incoming(supplementing)).toEqual({
    status: "not_applicable",
    reason: "last_instance_court",
    reviewedBy: [],
  });
  for (const id of rectifying) {
    expect(
      requireDecisionReviews(read, id).reviews.map((link) => ({
        link: shown(link, link.reviewedCaseNumber),
        resolved: link.reviewedDecisionId !== null,
      })),
    ).toEqual([{ link: "rectification:C-180/16:unknown", resolved: true }]);
  }
  expect(
    requireDecisionReviews(read, supplementing).reviews.map((link) => ({
      link: shown(link, link.reviewedCaseNumber),
      resolved: link.reviewedDecisionId !== null,
    })),
  ).toEqual([{ link: "unclassified:C-9/20:unknown", resolved: false }]);
  // The unclassified remedy is counted once per read.
  expect(unclassifiedCounts).toEqual([
    ["case_law.decision_reviews.unclassified_links", { count: 1 }],
  ]);
  for (const reviews of read.values()) {
    expect(v.is(decisionReviewsSchema, reviews)).toBe(true);
  }
};
