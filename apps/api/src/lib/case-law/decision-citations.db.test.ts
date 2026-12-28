import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { compareCodeUnit } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";

import {
  caseLawCitationHostReopens,
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { CITATION_KIND } from "@/api/handlers/case-law/citation-kind";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import type { CitationDirection } from "@/api/lib/case-law/citation-vocabulary";
import {
  listIncomingDecisionCitations,
  listOutgoingDecisionCitations,
} from "@/api/lib/case-law/decision-citations";
import {
  canonicalRuleApplies,
  DECISION_WORK_MANIFESTATIONS_MAX,
  type DecisionWork,
  readDecisionWork,
} from "@/api/lib/case-law/decision-work";
import { LIMITS } from "@/api/lib/limits";
import {
  decodePaginationCursor,
  encodePaginationCursor,
  type Page,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const OPEN_SOURCE_ID = toSafeId<"caseLawSource">(
  "40000000-0000-7000-8000-000000000001",
);
const WITHHELD_SOURCE_ID = toSafeId<"caseLawSource">(
  "40000000-0000-7000-8000-000000000002",
);
const READABLE_COUNTRIES = ["CZE"] as const;
const PAGE_LIMIT = normalizeTenantPageLimit(
  LIMITS.caseLawDecisionCitationPageSize,
);

type ModelDecision = {
  id: SafeId<"caseLawDecision">;
  language: string;
  languageGroupKey: string | null;
  openSource: boolean;
  country: "CZE" | "SVK";
};

type ModelCitation = {
  id: SafeId<"caseLawCitation">;
  citingDecisionId: SafeId<"caseLawDecision">;
  citedDecisionId: SafeId<"caseLawDecision"> | null;
  citationText: string;
  kind: "precedent" | "procedural";
  sectionIndex: number | null;
};

type OutgoingItem = {
  id: SafeId<"caseLawCitation">;
  citationText: string;
  citedDecisionId: SafeId<"caseLawDecision"> | null;
  sectionIndex: number | null;
};

type IncomingItem = {
  id: SafeId<"caseLawCitation">;
  citationText: string;
  citingDecisionId: SafeId<"caseLawDecision">;
  sectionIndex: number | null;
};

type ScannedRow = {
  item: OutgoingItem | IncomingItem;
  scanId: SafeId<"caseLawCitation">;
  visible: boolean;
  canonical: boolean;
  ordinal: number;
};

const oracleCursorId = (cursor: string): string => {
  const id = decodePaginationCursor(cursor)?.at(0);
  return typeof id === "string" ? id : panic("Expected a citation id cursor");
};

const normalizeLanguage = (language: string) =>
  language.toLowerCase().replaceAll("_", "-");

/** Plain-TypeScript oracle for `decisionWorkMembersSql`. */
const oracleWorkMembers = (
  decisions: readonly ModelDecision[],
  subjectId: SafeId<"caseLawDecision">,
): SafeId<"caseLawDecision">[] => {
  const subject = decisions.find((decision) => decision.id === subjectId);
  const groupKey = subject?.languageGroupKey ?? null;
  if (groupKey === null) {
    return [subjectId];
  }
  const group = decisions.filter(
    (decision) => decision.languageGroupKey === groupKey,
  );
  if (group.length > DECISION_WORK_MANIFESTATIONS_MAX) {
    return [subjectId];
  }
  const publicRows = group.filter((decision) => decision.openSource);
  const languageCounts = new Map<string, number>();
  for (const row of publicRows) {
    const normalized = normalizeLanguage(row.language);
    languageCounts.set(normalized, (languageCounts.get(normalized) ?? 0) + 1);
  }
  const versions = publicRows
    .filter((row) => {
      const normalized = normalizeLanguage(row.language);
      return (
        normalized.trim() !== "" && (languageCounts.get(normalized) ?? 0) === 1
      );
    })
    .map((row) => row.id)
    .toSorted(compareCodeUnit);
  return versions.includes(subjectId) ? versions : [subjectId];
};

/**
 * Plain-TypeScript oracle for the canonical citation page rule:
 * scans up to `(pageLimit + 1) * DECISION_WORK_MANIFESTATIONS_MAX` raw rows
 * (or `pageLimit + 1` when `canonicalRuleApplies` is false), evaluates the
 * canonical predicate over the full corpus for each row in the window, and
 * emits the page items and exact cursor boundary.
 */
const oracleCitationPage = ({
  direction,
  decisions,
  citations,
  queuedHosts,
  work,
  cursor,
}: {
  direction: CitationDirection;
  decisions: readonly ModelDecision[];
  citations: readonly ModelCitation[];
  queuedHosts: ReadonlySet<SafeId<"caseLawDecision">>;
  work: DecisionWork;
  cursor: string | undefined;
}): Page<OutgoingItem | IncomingItem> => {
  const afterId = cursor === undefined ? undefined : oracleCursorId(cursor);
  const byId = new Map(decisions.map((decision) => [decision.id, decision]));
  const workMemberSet = new Set(work.manifestationIds);
  const memberCache = new Map<
    SafeId<"caseLawDecision">,
    ReadonlySet<SafeId<"caseLawDecision">>
  >();
  const membersOf = (id: SafeId<"caseLawDecision">) => {
    const cached = memberCache.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const members = new Set(oracleWorkMembers(decisions, id));
    memberCache.set(id, members);
    return members;
  };

  const applyCanonical = canonicalRuleApplies(direction, work);
  const windowSize = applyCanonical
    ? (PAGE_LIMIT + 1) * DECISION_WORK_MANIFESTATIONS_MAX
    : PAGE_LIMIT + 1;

  const anchorOf = (citation: ModelCitation) =>
    direction === "incoming"
      ? citation.citedDecisionId
      : citation.citingDecisionId;
  const relatedOf = (citation: ModelCitation) =>
    direction === "incoming"
      ? citation.citingDecisionId
      : citation.citedDecisionId;

  const windowRows = citations
    .filter((citation) => {
      const anchor = anchorOf(citation);
      if (anchor === null || !workMemberSet.has(anchor)) {
        return false;
      }
      if (direction === "incoming" && queuedHosts.has(anchor)) {
        return false;
      }
      if (afterId !== undefined && compareCodeUnit(citation.id, afterId) <= 0) {
        return false;
      }
      return true;
    })
    .toSorted((left, right) => compareCodeUnit(left.id, right.id))
    .slice(0, windowSize);

  const isCanonical = (row: ModelCitation): boolean => {
    if (!applyCanonical) {
      return true;
    }
    if (direction === "incoming") {
      const citingMembers = membersOf(row.citingDecisionId);
      return !citations.some(
        (rival) =>
          citingMembers.has(rival.citingDecisionId) &&
          compareCodeUnit(rival.citingDecisionId, row.citingDecisionId) < 0 &&
          rival.kind === row.kind &&
          rival.citedDecisionId !== null &&
          workMemberSet.has(rival.citedDecisionId),
      );
    }
    const citedMembers =
      row.citedDecisionId === null ? null : membersOf(row.citedDecisionId);
    return !citations.some(
      (rival) =>
        workMemberSet.has(rival.citingDecisionId) &&
        compareCodeUnit(rival.citingDecisionId, row.citingDecisionId) < 0 &&
        rival.kind === row.kind &&
        (citedMembers === null
          ? rival.citedDecisionId === null &&
            rival.citationText === row.citationText
          : rival.citedDecisionId !== null &&
            citedMembers.has(rival.citedDecisionId)),
    );
  };

  const candidates = windowRows
    .map((row, index) => ({
      row,
      ordinal: index + 1,
      canonical: isCanonical(row),
    }))
    .filter(({ ordinal, canonical }) => ordinal === windowSize || canonical)
    .slice(0, PAGE_LIMIT + 1);

  const toScannedRows = ({
    row,
    ordinal,
    canonical,
  }: (typeof candidates)[number]): ScannedRow[] => {
    const farEndId = relatedOf(row);
    const relatedId =
      direction === "outgoing" && farEndId !== null && queuedHosts.has(farEndId)
        ? null
        : farEndId;
    const farDecision = farEndId === null ? undefined : byId.get(farEndId);
    const fromOpenSource =
      farEndId === null || farDecision?.openSource === true;
    const inReadableCountry =
      farDecision !== undefined &&
      READABLE_COUNTRIES.some((country) => country === farDecision.country);
    const linked = relatedId !== null && inReadableCountry;
    const visible = fromOpenSource && (direction === "outgoing" || linked);

    if (direction === "incoming") {
      if (relatedId === null) {
        return [];
      }
      return [
        {
          item: {
            id: row.id,
            citationText: row.citationText,
            citingDecisionId: relatedId,
            sectionIndex: row.sectionIndex,
          },
          scanId: row.id,
          visible,
          canonical,
          ordinal,
        },
      ];
    }
    return [
      {
        item: {
          id: row.id,
          citationText: row.citationText,
          citedDecisionId: linked ? relatedId : null,
          sectionIndex: row.sectionIndex,
        },
        scanId: row.id,
        visible,
        canonical,
        ordinal,
      },
    ];
  };
  const scannedRows = candidates.flatMap(toScannedRows);

  const canonicalRows = scannedRows.filter((row) => row.canonical);
  const scanned = canonicalRows.slice(0, PAGE_LIMIT);
  const items = scanned.filter((row) => row.visible).map((row) => row.item);
  const lastScanned = scanned.at(-1);
  const windowEnd = scannedRows.find((row) => row.ordinal === windowSize);
  let boundary: SafeId<"caseLawCitation"> | null = null;
  if (canonicalRows.length > PAGE_LIMIT && lastScanned !== undefined) {
    boundary = lastScanned.scanId;
  } else if (windowEnd !== undefined) {
    boundary = windowEnd.scanId;
  }

  return {
    items,
    limit: PAGE_LIMIT,
    nextCursor: boundary === null ? null : encodePaginationCursor([boundary]),
  };
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const withReader = async <T>(
  fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
): Promise<T> =>
  await withPublicLawReaderRole(
    db,
    async (roleTx) =>
      // SAFETY: the role transaction has the same Drizzle read surface as the
      // public-law handle; writes remain on the owner database above.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite test transaction stands in for the public read handle
      await fn(roleTx as unknown as CaseLawPublicReadTransaction),
  );

let caseCounter = 0;

const makeDecisionId = (
  runId: number,
  index: number,
): SafeId<"caseLawDecision"> =>
  toSafeId<"caseLawDecision">(
    `5000${String(runId).padStart(4, "0")}-0000-7000-8000-${String(index).padStart(12, "0")}`,
  );

const makeCitationId = (
  runId: number,
  index: number,
): SafeId<"caseLawCitation"> =>
  toSafeId<"caseLawCitation">(
    `6000${String(runId).padStart(4, "0")}-0000-7000-8000-${String(index).padStart(12, "0")}`,
  );

const walkPages = async <T>(
  readPage: (cursor: string | undefined) => Promise<Page<T>>,
): Promise<Page<T>[]> => {
  const pages: Page<T>[] = [];
  let cursor: string | undefined;
  for (let step = 0; step < 12; step += 1) {
    // db-await-in-loop: keyset pagination depends on the previous page's cursor.
    const page = await readPage(cursor);
    pages.push(page);
    if (page.nextCursor === null) {
      return pages;
    }
    cursor = page.nextCursor;
  }
  return panic("Citation pagination did not terminate");
};

const verifyAgainstOracle = async ({
  decisions,
  citations,
  queuedHosts,
  subjectId,
}: {
  decisions: readonly ModelDecision[];
  citations: readonly ModelCitation[];
  queuedHosts: ReadonlySet<SafeId<"caseLawDecision">>;
  subjectId: SafeId<"caseLawDecision">;
}) => {
  const decisionIds = decisions.map((decision) => decision.id);
  await db.insert(caseLawDecisions).values(
    decisions.map((decision, index) => ({
      id: decision.id,
      sourceId: decision.openSource ? OPEN_SOURCE_ID : WITHHELD_SOURCE_ID,
      caseNumber: `CN-${String(index)}`,
      country: decision.country,
      court: "Court",
      decisionDate: "2024-01-01",
      language: decision.language,
      languageGroupKey: decision.languageGroupKey,
      slug: `prop-${decision.id}`,
    })),
  );
  if (citations.length > 0) {
    await db.insert(caseLawCitations).values(
      citations.map((citation) => ({
        id: citation.id,
        citingDecisionId: citation.citingDecisionId,
        citedDecisionId: citation.citedDecisionId,
        citationText: citation.citationText,
        kind: citation.kind,
        sectionIndex: citation.sectionIndex,
      })),
    );
  }
  if (queuedHosts.size > 0) {
    await db.insert(caseLawCitationHostReopens).values(
      [...queuedHosts].map((hostDecisionId) => ({
        hostDecisionId,
        reason: "identity-moved" as const,
        cursorCitationId: toSafeId<"caseLawCitation">(
          "00000000-0000-0000-0000-000000000000",
        ),
      })),
    );
  }

  try {
    for (const projection of ["membership", "citation-pages"] as const) {
      // db-await-in-loop: verify both work projections against the oracle.
      const work = await withReader(
        async (tx) => await readDecisionWork(tx, subjectId, projection),
      );
      expect(work.manifestationIds).toEqual(
        oracleWorkMembers(decisions, subjectId),
      );

      for (const direction of ["outgoing", "incoming"] as const) {
        // db-await-in-loop: walk every page of each direction.
        const readPage = async (
          cursor: string | undefined,
        ): Promise<Page<OutgoingItem | IncomingItem>> => {
          const page = await withReader(async (tx) =>
            direction === "outgoing"
              ? await listOutgoingDecisionCitations({
                  tx,
                  cursor,
                  work,
                  countries: READABLE_COUNTRIES,
                })
              : await listIncomingDecisionCitations({
                  tx,
                  cursor,
                  work,
                  countries: READABLE_COUNTRIES,
                }),
          );
          if (!("items" in page)) {
            return panic("Expected citation page result");
          }
          return page;
        };
        const actualPages = await walkPages(readPage);

        const expectedPages: Page<OutgoingItem | IncomingItem>[] = [];
        let cursor: string | undefined;
        for (let step = 0; step < 12; step += 1) {
          const page = oracleCitationPage({
            direction,
            decisions,
            citations,
            queuedHosts,
            work,
            cursor,
          });
          expectedPages.push(page);
          if (page.nextCursor === null) {
            break;
          }
          cursor = page.nextCursor;
        }

        expect({ projection, direction, pages: actualPages }).toEqual({
          projection,
          direction,
          pages: expectedPages,
        });
      }
    }
  } finally {
    if (queuedHosts.size > 0) {
      await db
        .delete(caseLawCitationHostReopens)
        .where(
          inArray(caseLawCitationHostReopens.hostDecisionId, [...queuedHosts]),
        );
    }
    await db
      .delete(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, decisionIds));
  }
};

// timeout: a fresh PGlite build with every migration outlasts the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db.insert(caseLawSources).values([
      caseLawSourceRow({
        id: OPEN_SOURCE_ID,
        adapterKey: "citation-prop-open",
        name: "open",
      }),
      caseLawSourceRow({
        id: WITHHELD_SOURCE_ID,
        adapterKey: "citation-prop-withheld",
        name: "withheld",
        descriptor: {
          allowsDerivedAi: false,
          allowsRedistribution: false,
          attribution: null,
          license: "restricted",
        },
      }),
    ]);
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const workSpecArb = fc.record({
  groupNull: fc.boolean(),
  members: fc.array(
    fc.record({
      language: fc.constantFrom("cs", "CS", "de", "en", "fr", "sk", ""),
      openSource: fc.boolean(),
      country: fc.constantFrom<"CZE" | "SVK">("CZE", "SVK"),
    }),
    { minLength: 1, maxLength: 4 },
  ),
});

const edgeSpecArb = (subjectBiased: boolean) =>
  fc.record({
    citingIndex: subjectBiased
      ? fc.oneof(
          { weight: 4, arbitrary: fc.constant(0) },
          { weight: 1, arbitrary: fc.nat({ max: 30 }) },
        )
      : fc.nat({ max: 30 }),
    citedIndex: fc.option(fc.nat({ max: 30 }), { nil: null }),
    citationText: fc.constantFrom("C-1/20", "C-2/20", "C-3/20", "C-4/20"),
    kind: fc.constantFrom<"precedent" | "procedural">(
      CITATION_KIND.PRECEDENT,
      CITATION_KIND.PROCEDURAL,
    ),
    sectionIndex: fc.option(fc.nat({ max: 5 }), { nil: null }),
  });

describe("decision citation window matches the plain-TypeScript oracle", () => {
  // timeout: 30 property-test runs walk both directions and projections on PGlite.
  test(
    "arbitrary works, versions, repeated and unresolved citations match the oracle across all pages",
    async () => {
      await assertProperty(
        "arbitrary works, versions, repeated and unresolved citations match the oracle across all pages",
        fc.asyncProperty(
          fc.array(workSpecArb, { minLength: 2, maxLength: 5 }),
          fc.oneof(
            fc.array(edgeSpecArb(false), { minLength: 0, maxLength: 35 }),
            // Exceed PAGE_LIMIT + 1 on the lowest version so outgoingCutoff fires.
            fc.array(edgeSpecArb(true), { minLength: 65, maxLength: 90 }),
          ),
          fc.array(fc.nat({ max: 30 }), { minLength: 0, maxLength: 2 }),
          async (workSpecs, edgeSpecs, queuedIndices) => {
            caseCounter += 1;
            const runId = caseCounter;
            const decisions: ModelDecision[] = [];
            let decSeq = 1;

            for (const [workIndex, spec] of workSpecs.entries()) {
              const groupKey = spec.groupNull
                ? null
                : `prop-group-${String(runId)}-${String(workIndex)}`;
              for (const member of spec.members) {
                decisions.push({
                  id: makeDecisionId(runId, decSeq),
                  language: member.language,
                  languageGroupKey: groupKey,
                  // Keep decision 0 open and readable so it is a valid subject.
                  openSource: decSeq === 1 ? true : member.openSource,
                  country: decSeq === 1 ? "CZE" : member.country,
                });
                decSeq += 1;
              }
            }

            const subject = decisions.at(0);
            if (subject === undefined) {
              return;
            }

            const citations: ModelCitation[] = edgeSpecs.map((spec, index) => {
              const citing =
                decisions[spec.citingIndex % decisions.length] ??
                panic("Expected citing decision");
              const cited =
                spec.citedIndex === null
                  ? null
                  : (decisions[spec.citedIndex % decisions.length] ??
                    panic("Expected cited decision"));
              return {
                id: makeCitationId(runId, index + 1),
                citingDecisionId: citing.id,
                citedDecisionId: cited?.id ?? null,
                citationText: spec.citationText,
                kind: spec.kind,
                sectionIndex: spec.sectionIndex,
              };
            });

            const queuedHosts = new Set<SafeId<"caseLawDecision">>(
              queuedIndices.map(
                (index) =>
                  (
                    decisions[index % decisions.length] ??
                    panic("Expected queued host decision")
                  ).id,
              ),
            );

            await verifyAgainstOracle({
              decisions,
              citations,
              queuedHosts,
              subjectId: subject.id,
            });
          },
        ),
        { numRuns: 30 },
      );
    },
    { timeout: 120_000 },
  );

  // timeout: multi-page fixture inserts and walks 65 works across both directions on PGlite.
  test(
    "multi-page boundaries with interleaved duplicates and unresolved rows match the oracle",
    async () => {
      caseCounter += 1;
      const runId = caseCounter;
      const subjectGroup = `multi-page-subject-${String(runId)}`;
      const decisions: ModelDecision[] = [
        {
          id: makeDecisionId(runId, 1),
          language: "cs",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: makeDecisionId(runId, 2),
          language: "de",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: makeDecisionId(runId, 3),
          language: "en",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
      ];

      // 65 target works (2 versions each) and 65 citing works (2 versions each)
      // so both outgoing and incoming span multiple 50-row pages.
      const targetWorks: [
        SafeId<"caseLawDecision">,
        SafeId<"caseLawDecision">,
      ][] = [];
      let decSeq = 4;
      for (let index = 0; index < 65; index += 1) {
        const groupKey = `multi-page-target-${String(runId)}-${String(index)}`;
        const first = makeDecisionId(runId, decSeq);
        const second = makeDecisionId(runId, decSeq + 1);
        decSeq += 2;
        decisions.push(
          {
            id: first,
            language: "cs",
            languageGroupKey: groupKey,
            openSource: true,
            country: "CZE",
          },
          {
            id: second,
            language: "en",
            languageGroupKey: groupKey,
            openSource: true,
            country: "CZE",
          },
        );
        targetWorks.push([first, second]);
      }

      const subjectVersions = [
        decisions[0]?.id ?? panic("missing v0"),
        decisions[1]?.id ?? panic("missing v1"),
        decisions[2]?.id ?? panic("missing v2"),
      ] as const;

      const citations: ModelCitation[] = [];
      let citSeq = 1;

      // Interleave outgoing citations (duplicates from v2, v1 ahead of v0) +
      // unresolved rows + some rows only on v1/v2 so out-of-window and
      // in-window rival probes are both exercised across page boundaries.
      for (const [index, [targetA, targetB]] of targetWorks.entries()) {
        citations.push(
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: subjectVersions[2],
            citedDecisionId: targetB,
            citationText: `T-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: 0,
          },
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: subjectVersions[1],
            citedDecisionId: targetA,
            citationText: `T-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: 1,
          },
        );
        if (index % 5 !== 0) {
          citations.push({
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: subjectVersions[0],
            citedDecisionId: targetA,
            citationText: `T-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: 2,
          });
        }
      }
      for (let index = 0; index < 15; index += 1) {
        citations.push(
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: subjectVersions[2],
            citedDecisionId: null,
            citationText: `UNRES-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: 0,
          },
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: subjectVersions[0],
            citedDecisionId: null,
            citationText: `UNRES-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: 0,
          },
        );
      }

      // Interleave incoming citations from the 65 target works (2 versions each)
      // into the subject work, spanning 2 pages.
      for (const [index, [citerA, citerB]] of targetWorks.entries()) {
        citations.push(
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: citerB,
            citedDecisionId: subjectVersions[2],
            citationText: `IN-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: 0,
          },
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: citerA,
            citedDecisionId: subjectVersions[0],
            citationText: `IN-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: 1,
          },
        );
      }

      // One outgoing row and one incoming row owned only by the highest version
      // (v2) so omitting any version from anchors deterministically fails.
      const v2OnlyPeerId = makeDecisionId(runId, decSeq);
      decisions.push({
        id: v2OnlyPeerId,
        language: "en",
        languageGroupKey: null,
        openSource: true,
        country: "CZE",
      });
      citations.push(
        {
          id: makeCitationId(runId, citSeq++),
          citingDecisionId: subjectVersions[2],
          citedDecisionId: v2OnlyPeerId,
          citationText: "V2-ONLY-OUT",
          kind: CITATION_KIND.PRECEDENT,
          sectionIndex: 0,
        },
        {
          id: makeCitationId(runId, citSeq),
          citingDecisionId: v2OnlyPeerId,
          citedDecisionId: subjectVersions[2],
          citationText: "V2-ONLY-IN",
          kind: CITATION_KIND.PRECEDENT,
          sectionIndex: 0,
        },
      );

      await verifyAgainstOracle({
        decisions,
        citations,
        queuedHosts: new Set(),
        subjectId: subjectVersions[0],
      });
    },
    { timeout: 120_000 },
  );

  // timeout: walks three pages of 105+ lowest-version rows with hidden and repeated mentions on PGlite.
  test(
    "outgoing cutoff preserves page boundaries when the lowest version owns 51+ rows across pages with hidden rows and repeated mentions",
    async () => {
      caseCounter += 1;
      const runId = caseCounter;
      const subjectGroup = `cutoff-lowest-${String(runId)}`;
      const v0 = makeDecisionId(runId, 1);
      const v1 = makeDecisionId(runId, 2);
      const v2 = makeDecisionId(runId, 3);
      const openTarget = makeDecisionId(runId, 4);
      const withheldTarget = makeDecisionId(runId, 5);
      const foreignTarget = makeDecisionId(runId, 6);
      const queuedTarget = makeDecisionId(runId, 7);

      const decisions: ModelDecision[] = [
        {
          id: v0,
          language: "cs",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: v1,
          language: "de",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: v2,
          language: "en",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: openTarget,
          language: "cs",
          languageGroupKey: `cutoff-open-${String(runId)}`,
          openSource: true,
          country: "CZE",
        },
        {
          id: withheldTarget,
          language: "cs",
          languageGroupKey: `cutoff-withheld-${String(runId)}`,
          openSource: false,
          country: "CZE",
        },
        {
          id: foreignTarget,
          language: "sk",
          languageGroupKey: `cutoff-foreign-${String(runId)}`,
          openSource: true,
          country: "SVK",
        },
        {
          id: queuedTarget,
          language: "cs",
          languageGroupKey: `cutoff-queued-${String(runId)}`,
          openSource: true,
          country: "CZE",
        },
      ];

      // v0 owns all first 105 canonical outgoing rows (so page 1 and page 2
      // both have >= 51 remaining rows on v0 and trigger outgoingCutoff with
      // both undefined and non-null cursors). Hidden rows, queued targets, and
      // repeated mentions on v0 are interleaved among them.
      const citations: ModelCitation[] = [];
      let citSeq = 1;
      const targets = [
        openTarget,
        withheldTarget,
        foreignTarget,
        queuedTarget,
        null,
      ] as const;

      for (let index = 0; index < 105; index += 1) {
        const cited = targets[index % targets.length] ?? null;
        // Repeated text and repeated targets on v0 keep every mention canonical.
        const text =
          cited === null
            ? `UNRES-${String(index % 3)}`
            : `REF-${String(index % 4)}`;
        citations.push(
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: v0,
            citedDecisionId: cited,
            citationText: text,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: index % 5,
          },
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: v1,
            citedDecisionId: cited,
            citationText: text,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: index % 5,
          },
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: v2,
            citedDecisionId: cited,
            citationText: text,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: index % 5,
          },
        );
      }

      await verifyAgainstOracle({
        decisions,
        citations,
        queuedHosts: new Set([queuedTarget]),
        subjectId: v0,
      });
    },
    { timeout: 120_000 },
  );

  // timeout: walks two pages when v0 is absent from citationAnchors.outgoing on PGlite.
  test(
    "outgoing cutoff uses the lowest populated version when the lowest version has no outgoing rows",
    async () => {
      caseCounter += 1;
      const runId = caseCounter;
      const subjectGroup = `cutoff-absent-v0-${String(runId)}`;
      const v0 = makeDecisionId(runId, 1);
      const v1 = makeDecisionId(runId, 2);
      const v2 = makeDecisionId(runId, 3);
      const target = makeDecisionId(runId, 4);

      const decisions: ModelDecision[] = [
        {
          id: v0,
          language: "cs",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: v1,
          language: "de",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: v2,
          language: "en",
          languageGroupKey: subjectGroup,
          openSource: true,
          country: "CZE",
        },
        {
          id: target,
          language: "cs",
          languageGroupKey: null,
          openSource: true,
          country: "CZE",
        },
      ];

      // v0 has zero outgoing rows (absent from citationAnchors.outgoing).
      // v1 owns 55 outgoing rows (>= 51) and v2 duplicates them.
      const citations: ModelCitation[] = [];
      let citSeq = 1;
      for (let index = 0; index < 55; index += 1) {
        citations.push(
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: v1,
            citedDecisionId: index % 4 === 0 ? null : target,
            citationText: `V1-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: index % 3,
          },
          {
            id: makeCitationId(runId, citSeq++),
            citingDecisionId: v2,
            citedDecisionId: index % 4 === 0 ? null : target,
            citationText: `V1-${String(index)}`,
            kind: CITATION_KIND.PRECEDENT,
            sectionIndex: index % 3,
          },
        );
      }

      await verifyAgainstOracle({
        decisions,
        citations,
        queuedHosts: new Set(),
        subjectId: v0,
      });
    },
    { timeout: 120_000 },
  );
});
