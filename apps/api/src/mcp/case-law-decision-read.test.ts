import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT } from "@stll/api-contract";
import type { CitationTracking } from "@stll/api-contract/citation-tracking";
import {
  PROVISION_CITATION_TYPE,
  type ProvisionCitation,
} from "@stll/api-contract/provision-citation";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { Block } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import type { DecisionCitationDigest } from "@/api/handlers/case-law/decisions/citation-digest";
import type { RankedRelatedDecision } from "@/api/handlers/case-law/decisions/citation-graph";
import { withProvisionQuotations } from "@/api/handlers/case-law/decisions/provision-quotations";
import { LIMITS } from "@/api/lib/limits";
import { isIssuablePaginationCursor } from "@/api/lib/pagination";
import {
  brandPersistedCaseLawCitationId,
  brandPersistedCaseLawDecisionId,
} from "@/api/lib/safe-id-boundaries";
import { locateDecisionBlocks } from "@/api/mcp/case-law-decision-outline";
import {
  citationSummaryOutput,
  compactDecisionMetadata,
  DECISION_QUERY_SECTIONS,
  decisionParagraphs,
  decisionTextAllowances,
  decisionTextVersion,
  decodeDecisionQueryCursor,
  encodeDecisionQueryCursor,
  pageOfOffset,
  paragraphsMatching,
  QUERY_HIT_LIMIT,
  rankCitingDecisions,
  textPageSpan,
  textPageStarts,
  TOP_CITING_DECISIONS,
} from "@/api/mcp/case-law-decision-read";

test("decision text allowances give unused shares only to documents they complete, in input order", () => {
  expect(decisionTextAllowances([100, 1, 100], 90)).toEqual([30, 1, 30]);
  expect(decisionTextAllowances([50, 1, 100], 90)).toEqual([50, 1, 30]);
  expect(decisionTextAllowances([40, 40, 1], 90)).toEqual([40, 40, 1]);
  // Two documents compete for the same remainder: the earlier one wins.
  expect(decisionTextAllowances([50, 1, 50], 90)).toEqual([50, 1, 30]);
});

test("decision text allowances keep a truncated document on the even share", () => {
  assertProperty(
    "decision text allowances keep a truncated document on the even share",
    fc.property(
      fc.array(fc.integer({ min: 0, max: 100_000 }), {
        minLength: 1,
        maxLength: 50,
      }),
      fc.integer({ min: 1, max: 200_000 }),
      (lengths, cap) => {
        const allowances = decisionTextAllowances(lengths, cap);
        expect(allowances).toEqual(decisionTextAllowances(lengths, cap));
        expect(
          allowances.reduce((sum, value) => sum + value, 0),
        ).toBeLessThanOrEqual(cap);
        expect(
          allowances.every((value, index) => value <= (lengths[index] ?? 0)),
        ).toBe(true);
        // A truncated document's window depends only on the cap and the batch
        // size, so its continuation pages stay aligned when siblings change.
        const share = Math.floor(cap / lengths.length);
        for (const [index, value] of allowances.entries()) {
          if (value < (lengths[index] ?? 0)) {
            expect(value).toBe(share);
          }
        }
      },
    ),
  );
});

const decisionId = (n: number) =>
  brandPersistedCaseLawDecisionId(
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  );

const related = (
  n: number,
  overrides: Partial<RankedRelatedDecision> = {},
): RankedRelatedDecision => ({
  id: decisionId(n),
  caseNumber: `${String(n)} Cdo ${String(n)}/2020`,
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  citationAuthority: 0,
  country: "CZE",
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  sourceUrl: null,
  decisionDate: "2020-01-01",
  decisionType: "rozsudek",
  ecli: null,
  language: "cs",
  languageAlternates: [],
  slug: `ns-${String(n)}`,
  ...overrides,
});

const counts = (
  values: Partial<DecisionCitationDigest["summary"]["incoming"]> = {},
) => ({
  negative: 0,
  neutral: 0,
  positive: 0,
  supportive: 0,
  mixed: 0,
  unclassified: 0,
  ...values,
});

const digestOf = (
  overrides: Partial<DecisionCitationDigest> = {},
): DecisionCitationDigest => ({
  doctrineSummary: { status: "unavailable" },
  summary: {
    incoming: counts(),
    outgoing: counts(),
    precision: {
      status: "bounded",
      capped: { incoming: false, outgoing: false },
    },
    incomingTracking: "partly_tracked",
    outgoingTracking: "partly_tracked",
    incomingByYear: [],
  },
  topCiting: { precision: "exact", items: [] },
  cites: [],
  citesMore: false,
  ...overrides,
});

const appUrlOf = (decision: RankedRelatedDecision) =>
  `https://app.test/law/${decision.slug ?? "x"}`;

describe("text pages", () => {
  test.each([
    { length: 10, size: 5, pages: 2 },
    { length: 11, size: 5, pages: 3 },
    { length: 4, size: 5, pages: 1 },
    { length: 5, size: 5, pages: 1 },
    { length: 1, size: 1, pages: 1 },
  ])(
    "$length chars at $size per page is $pages pages",
    ({ length, size, pages }) => {
      const text = "a".repeat(length);
      const starts = textPageStarts(text, size);
      expect(starts).toHaveLength(pages);
      // The pages tile the text: no gap, no overlap, last one partial.
      const spans = starts.map((_, index) =>
        textPageSpan({ page: index + 1, starts, text }),
      );
      expect(
        spans.map((span) => text.slice(span?.start, span?.end)).join(""),
      ).toBe(text);
      expect(spans.at(-1)?.end).toBe(length);
    },
  );

  test("the last page is the partial remainder", () => {
    const text = "0123456789AB";
    const starts = textPageStarts(text, 5);
    expect(textPageSpan({ page: 3, starts, text })).toEqual({
      start: 10,
      end: 12,
    });
  });

  test("a page past the last one has no span", () => {
    const text = "0123456789";
    const starts = textPageStarts(text, 5);
    expect(textPageSpan({ page: 3, starts, text })).toBeNull();
  });

  test("pages never split a supplementary character", () => {
    const text = "𠮷A𠮷";
    const starts = textPageStarts(text, 1);
    const pages = starts.map((_, index) => {
      const span = textPageSpan({ page: index + 1, starts, text });
      return text.slice(span?.start, span?.end);
    });
    expect(pages).toEqual(["𠮷", "A", "𠮷"]);
  });

  test("an offset lands on the page holding it", () => {
    const starts = textPageStarts("a".repeat(12), 5);
    expect(
      [0, 4, 5, 9, 10, 11, 99].map((offset) => pageOfOffset(starts, offset)),
    ).toEqual([1, 1, 2, 2, 3, 3, 3]);
  });
});

describe("text version", () => {
  test("is short, stable and changes with the text", () => {
    const version = decisionTextVersion("The court dismissed the appeal.");
    expect(version.length).toBeLessThanOrEqual(24);
    expect(version).toBe(
      decisionTextVersion("The court dismissed the appeal."),
    );
    expect(version).not.toBe(
      decisionTextVersion("The court allowed the appeal."),
    );
  });
});

describe("compact metadata", () => {
  test("drops values stated elsewhere, native-label duplicates and empties", () => {
    expect(
      compactDecisionMetadata({
        metadata: {
          caseNumber: "21 Cdo 1484/2004",
          court: "Nejvyšší soud",
          decisionDate: "2004-06-30",
          decisionType: "Rozsudek",
          ecli: "ECLI:CZ:NS:2004:21.CDO.1484.2004.1",
          category: "D",
          kategorieRozhodnuti: "D",
          keywords: ["výpověď"],
          heslo: ["výpověď"],
          statutes: [],
          judge: "JUDr. A",
          note: " ",
          published: true,
          reviewed: true,
          pages: 3,
          volume: 3,
        },
        restated: [
          "21 Cdo 1484/2004",
          "Nejvyšší soud",
          "2004-06-30",
          "rozsudek",
          "ECLI:CZ:NS:2004:21.CDO.1484.2004.1",
          null,
        ],
      }),
    ).toEqual({
      category: "D",
      keywords: ["výpověď"],
      heslo: ["výpověď"],
      judge: "JUDr. A",
      // Flags and counts are distinct facts even when equal.
      published: true,
      reviewed: true,
      pages: 3,
      volume: 3,
    });
  });

  // Seen on Polish administrative-court decisions: one judge presides and
  // reports. The roles are two facts, so neither may hide the other.
  test("keeps every role whose holder also holds another role", () => {
    const metadata = {
      presiding: "Jan Kowalski",
      rapporteur: "Jan Kowalski",
      judges: ["Anna Nowak", "Jan Kowalski"],
      kategorieRozhodnuti: "B",
      category: "C",
    };
    expect(
      compactDecisionMetadata({ metadata, restated: ["II FSK 1/20"] }),
    ).toEqual(metadata);
  });
});

describe("citation summary", () => {
  test("counts every treatment and names only those that occur", () => {
    const summary = citationSummaryOutput(
      digestOf({
        summary: {
          incoming: counts({ positive: 2, unclassified: 47, negative: 1 }),
          outgoing: counts({ neutral: 3 }),
          precision: {
            status: "bounded",
            capped: { incoming: true, outgoing: false },
          },
          incomingTracking: "partly_tracked",
          outgoingTracking: "partly_tracked",
          incomingByYear: [],
        },
      }),
      appUrlOf,
    );
    expect(summary.citedBy).toEqual({
      doctrineCounts: { status: "unavailable" },
      count: 50,
      top: { precision: "exact", items: [] },
      capped: true,
      polarity: { negative: 1, positive: 2, unclassified: 47 },
    });
    expect(summary.cites).toEqual({
      doctrineCounts: { status: "unavailable" },
      count: 3,
    });
  });

  test("neither direction claims absence", () => {
    const { summary } = digestOf();
    const output = citationSummaryOutput(
      digestOf({
        summary: {
          ...summary,
          incomingTracking: "not_tracked",
          outgoingTracking: "partly_tracked",
        },
      }),
      appUrlOf,
    );
    expect(output.citedBy.count).toBeNull();
    expect(output.cites.count).toBeNull();

    const tracked = citationSummaryOutput(digestOf(), appUrlOf);
    expect(tracked.citedBy.count).toBeNull();
    expect(tracked.cites.count).toBeNull();
  });

  describe("doctrine counts", () => {
    const none = { distinguishes: 0, limits: 0, not_stated: 0, unread: 0 };
    const doctrineOf = (
      incoming: typeof none,
      incomingTracking: CitationTracking = "partly_tracked",
    ) =>
      citationSummaryOutput(
        digestOf({
          doctrineSummary: {
            status: "available",
            counts: { incoming, outgoing: none },
            capped: { incoming: false, outgoing: false },
            candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
          },
          summary: { ...digestOf().summary, incomingTracking },
        }),
        appUrlOf,
      ).citedBy.doctrineCounts;

    test("where some citers are not read, a zero per treatment is not stated", () => {
      expect(
        doctrineOf({ ...none, limits: 2, unread: 1 }, "partly_tracked"),
      ).toMatchObject({
        status: "available",
        counts: { distinguishes: null, limits: 2, not_stated: null, unread: 1 },
      });
      expect(doctrineOf(none, "not_tracked")).toMatchObject({
        status: "not_read",
        unread: null,
      });
    });

    test("an empty doctrine sample makes no claim in either direction", () => {
      const output = citationSummaryOutput(
        digestOf({
          doctrineSummary: {
            status: "available",
            counts: { incoming: none, outgoing: none },
            capped: { incoming: false, outgoing: false },
            candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
          },
          summary: {
            ...digestOf().summary,
            incomingTracking: "partly_tracked",
            outgoingTracking: "not_tracked",
          },
        }),
        appUrlOf,
      );
      expect(output.citedBy.doctrineCounts.status).toBe("not_read");
      expect(output.cites.doctrineCounts.status).toBe("not_read");
    });

    test("no citation was read: the zeros are not stated as counts", () => {
      expect(doctrineOf({ ...none, unread: 4 })).toEqual({
        status: "not_read",
        unread: 4,
        capped: false,
        candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
      });
      expect(doctrineOf(none, "not_tracked").status).toBe("not_read");
    });

    test("only recorded treatments state counts", () => {
      expect(doctrineOf({ ...none, limits: 1, unread: 4 })).toMatchObject({
        status: "available",
        counts: { distinguishes: null, limits: 1, not_stated: null, unread: 4 },
      });
      expect(doctrineOf(none)).toMatchObject({
        status: "not_read",
        unread: null,
      });
    });
  });

  test("exact counts omit bounded count markers", () => {
    const summary = citationSummaryOutput(
      digestOf({
        summary: {
          incoming: counts({ positive: 51 }),
          outgoing: counts({ neutral: 3 }),
          precision: { status: "exact" },
          incomingTracking: "partly_tracked",
          outgoingTracking: "partly_tracked",
          incomingByYear: [],
        },
      }),
      appUrlOf,
    );
    expect(summary.citedBy).toEqual({
      doctrineCounts: { status: "unavailable" },
      count: 51,
      top: { precision: "exact", items: [] },
      polarity: { positive: 51 },
    });
    expect(summary.cites).toEqual({
      doctrineCounts: { status: "unavailable" },
      count: 3,
    });
  });

  test("an empty graph states no directional count", () => {
    expect(citationSummaryOutput(digestOf(), appUrlOf)).toEqual({
      citedBy: {
        doctrineCounts: { status: "unavailable" },
        count: null,
        top: { precision: "exact", items: [] },
      },
      cites: { doctrineCounts: { status: "unavailable" }, count: null },
    });
  });

  test("top citing decisions: authority first, then the most recent, at most five", () => {
    const ranked = rankCitingDecisions([
      related(1, { citationAuthority: 1, decisionDate: "2010-01-01" }),
      related(2, { citationAuthority: 3, decisionDate: "2001-01-01" }),
      related(3, { citationAuthority: 1, decisionDate: "2020-01-01" }),
      related(4, { citationAuthority: 0, decisionDate: null }),
      related(5, { citationAuthority: 0, decisionDate: "2022-01-01" }),
      related(6, { citationAuthority: 2, decisionDate: "2015-01-01" }),
      related(7, { citationAuthority: 1, decisionDate: "2020-01-01" }),
      // A decision citing twice is one row.
      related(2, { citationAuthority: 3, decisionDate: "2001-01-01" }),
    ]);
    expect(ranked.map(({ id }) => id)).toEqual([
      decisionId(2),
      decisionId(6),
      decisionId(3),
      decisionId(7),
      decisionId(1),
    ]);
    expect(ranked).toHaveLength(TOP_CITING_DECISIONS);
  });

  test("exact counts preserve independently bounded top-citer precision", () => {
    const summary = citationSummaryOutput(
      digestOf({
        summary: { ...digestOf().summary, precision: { status: "exact" } },
        topCiting: {
          precision: "bounded",
          candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
          items: [related(9)],
        },
      }),
      appUrlOf,
    );
    expect(summary.citedBy).not.toHaveProperty("capped");
    expect(summary.citedBy.top).toMatchObject({
      precision: "bounded",
      candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
    });
    expect(summary.citedBy.top.items).toHaveLength(1);
  });

  test("a top row is a citable name, a link and the id to read it by", () => {
    const summary = citationSummaryOutput(
      digestOf({
        summary: { ...digestOf().summary, incoming: counts({ positive: 1 }) },
        topCiting: {
          precision: "exact",
          items: [related(9, { decisionDate: null })],
        },
      }),
      appUrlOf,
    );
    expect(summary.citedBy.top.items).toEqual([
      {
        caseNumber: "9 Cdo 9/2020",
        court: "Nejvyšší soud",
        decisionId: decisionId(9),
        url: "https://app.test/law/ns-9",
      },
    ]);
  });

  test("what it cites: one entry per decision or text, an id only when held", () => {
    const row = (
      n: number,
      citationText: string,
      decision: RankedRelatedDecision | null,
    ) => ({
      id: brandPersistedCaseLawCitationId(
        `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      ),
      citationText,
      textWithheldReason: null,
      sectionIndex: n,
      doctrine: "unread" as const,
      treatment: "unclassified" as const,
      decision,
    });
    const summary = citationSummaryOutput(
      digestOf({
        cites: [
          row(1, "sp. zn. 29 Odo 1/2001", null),
          row(2, "29 Odo 1/2001 ", null),
          row(3, "sp. zn. 29 ODO 1/2001", null),
          row(4, "21 Cdo 5/2019", related(5)),
          row(5, "sp. zn. 21 Cdo 5/2019", related(5)),
        ],
        citesMore: true,
      }),
      appUrlOf,
    );
    expect(summary.cites.decisions).toEqual([
      { citation: "sp. zn. 29 Odo 1/2001", textWithheldReason: null },
      { citation: "29 Odo 1/2001", textWithheldReason: null },
      {
        caseNumber: "5 Cdo 5/2020",
        decisionId: decisionId(5),
        url: "https://app.test/law/ns-5",
      },
    ]);
    expect(summary.cites.more).toBe(true);
  });

  test("restricted unresolved citation text is represented only by its marker", () => {
    const summary = citationSummaryOutput(
      digestOf({
        cites: [
          {
            id: brandPersistedCaseLawCitationId(
              "00000000-0000-4000-8000-000000000099",
            ),
            citationText: null,
            textWithheldReason: "source_licence",
            sectionIndex: null,
            doctrine: "unread" as const,
            treatment: "unclassified",
            decision: null,
          },
        ],
      }),
      appUrlOf,
    );
    expect(summary.cites.decisions).toEqual([
      { citation: null, textWithheldReason: "source_licence" },
    ]);
  });
});

describe("paragraphs matching a query", () => {
  const paragraphs = decisionParagraphs({
    located: null,
    text: [
      "Úvod.",
      "Nájemce zaplatil nájemné včas.",
      "Mezitím.",
      "Soud posoudil výpověď z nájmu.",
      "Závěr.",
    ].join("\n"),
  });

  test("query matches retain court numbering independently of parser anchors", () => {
    const found = paragraphsMatching({
      budget: 8000,
      language: "cs",
      paragraphs: decisionParagraphs({
        located: [
          {
            type: "paragraph",
            anchorId: "p-1",
            number: 48,
            start: 0,
            end: 6,
            text: "Nájem.",
            headingPath: [],
            label: "48",
          },
        ],
        text: "Nájem.",
      }),
      query: "nájem",
    });
    expect(found.paragraphs).toEqual([
      {
        anchorId: "p-1",
        number: 48,
        text: "Nájem.",
        position: 1,
        label: "48",
        headingPath: [],
        hit: true,
      },
    ]);
  });

  test("finds a word in any inflection, with its neighbours", () => {
    const found = paragraphsMatching({
      budget: 8000,
      language: "cs",
      paragraphs,
      query: "nájemného",
    });
    expect(found.hitCount).toBe(1);
    expect(
      found.paragraphs.map(({ position, hit }) => [position, hit]),
    ).toEqual([
      [1, false],
      [2, true],
      [3, false],
    ]);
  });

  test("every word must occur, case and accents aside", () => {
    const found = paragraphsMatching({
      budget: 8000,
      language: "xx",
      paragraphs,
      query: "SOUD vypoved",
    });
    expect(
      found.paragraphs.filter(({ hit }) => hit).map(({ position }) => position),
    ).toEqual([4]);
  });

  test("a query no paragraph holds whole answers empty and names the words", () => {
    const found = paragraphsMatching({
      budget: 8000,
      language: "xx",
      paragraphs: decisionParagraphs({
        located: null,
        text: "alpha beta\nbeta gamma delta\nepsilon",
      }),
      query: "alpha gamma delta zeta",
    });
    expect(found.hitCount).toBe(0);
    expect(found.paragraphs).toEqual([]);
    expect(found.warning?.code).toBe("query_words_apart");
    expect(found.warning?.message).toContain("Nowhere in the decision: zeta.");
    expect(found.warning?.message).toContain(
      "without the rest: alpha, gamma, delta.",
    );
    expect(found.warning?.hint).toContain('query "gamma delta"');
    expect(found.warning?.hint).toContain("1 paragraph holds");
  });

  test("a query with no word in the decision points elsewhere", () => {
    const found = paragraphsMatching({
      budget: 8000,
      language: "cs",
      paragraphs: decisionParagraphs({ located: null, text: "Nájem bytu." }),
      query: "presumption of innocence",
    });
    expect(found.hitCount).toBe(0);
    expect(found.warning?.code).toBe("query_words_absent");
    expect(found.warning?.hint).toContain("search_case_law");
    expect(found.warning?.hint).toContain("(cs)");
  });

  test("a query that matches carries no warning", () => {
    expect(
      paragraphsMatching({
        budget: 8000,
        language: "xx",
        paragraphs: decisionParagraphs({ located: null, text: "alpha beta" }),
        query: "alpha",
      }).warning,
    ).toBeNull();
  });

  test("case-law-decision-query.retry-call-finds-its-paragraph", () => {
    assertProperty(
      "case-law-decision-query.retry-call-finds-its-paragraph",
      fc.property(
        fc.array(
          fc.array(fc.constantFrom("alfa", "beta", "gama", "delta", "eta"), {
            minLength: 1,
            maxLength: 4,
          }),
          { minLength: 1, maxLength: 8 },
        ),
        fc.uniqueArray(
          fc.constantFrom("alfa", "beta", "gama", "delta", "eta", "zeta"),
          { minLength: 1, maxLength: 6 },
        ),
        (lines, words) => {
          const served = decisionParagraphs({
            located: null,
            text: lines.map((line) => line.join(" ")).join("\n"),
          });
          const found = paragraphsMatching({
            budget: 8000,
            language: "xx",
            paragraphs: served,
            query: words.join(" "),
          });
          // A hit and a warning exclude each other, so a partial match can
          // never read as a full one.
          expect(found.warning === null).toBe(found.hitCount > 0);
          if (found.warning !== null) {
            expect(found.paragraphs).toEqual([]);
          }
          if (found.warning?.code !== "query_words_apart") {
            return;
          }
          const retry = /query "([^"]+)"/u.exec(found.warning.hint)?.[1] ?? "";
          const count = /: (\d+) paragraph/u.exec(found.warning.hint)?.[1];
          const again = paragraphsMatching({
            budget: 8000,
            language: "xx",
            paragraphs: served,
            query: retry,
          });
          expect(again.warning).toBeNull();
          expect(String(again.hitCount)).toBe(count ?? "");
        },
      ),
    );
  });

  test("overlapping neighbourhoods are not repeated", () => {
    const found = paragraphsMatching({
      budget: 8000,
      language: "xx",
      paragraphs: decisionParagraphs({ located: null, text: "a x\nb x\nc x" }),
      query: "x",
    });
    expect(found.paragraphs.map(({ position }) => position)).toEqual([1, 2, 3]);
  });

  test("hits beyond the limit or the budget are counted, not returned", () => {
    const many = decisionParagraphs({
      located: null,
      // Hits apart, so no neighbour shown for context is itself a hit.
      text: Array.from({ length: 60 }, () => "hit\nother").join("\n"),
    });
    const capped = paragraphsMatching({
      budget: 1_000_000,
      language: "xx",
      paragraphs: many,
      query: "hit",
    });
    expect(capped.hitCount).toBe(60);
    expect(capped.paragraphs.filter(({ hit }) => hit)).toHaveLength(
      QUERY_HIT_LIMIT,
    );
    expect(capped.truncated).toBe(true);

    const tight = paragraphsMatching({
      budget: 10,
      language: "xx",
      paragraphs: many,
      query: "hit",
    });
    expect(tight.truncated).toBe(true);
    expect(
      tight.paragraphs.map(({ text }) => text).join("").length,
    ).toBeLessThanOrEqual(10);
  });

  test("a cursor walks every match once, in order", () => {
    const many = decisionParagraphs({
      located: null,
      text: Array.from({ length: 60 }, () => "hit\nother").join("\n"),
    });
    const seen: number[] = [];
    let after = 0;
    let pages = 0;
    let more = true;
    while (more) {
      pages += 1;
      const page = paragraphsMatching({
        after,
        budget: 1_000_000,
        language: "xx",
        paragraphs: many,
        query: "hit",
      });
      expect(page.hitCount).toBe(60);
      seen.push(
        ...page.paragraphs
          .filter(({ hit }) => hit)
          .map(({ position }) => position),
      );
      more = page.nextAfter !== null;
      after = page.nextAfter ?? after;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(
      Array.from({ length: 60 }, (_, index) => 2 * index + 1),
    );
  });

  test("a continuation repeats no paragraph across adjacent matches", () => {
    const adjacent = decisionParagraphs({
      located: null,
      text: Array.from({ length: 30 }, () => "hit").join("\n"),
    });
    const first = paragraphsMatching({
      budget: 1_000_000,
      language: "xx",
      paragraphs: adjacent,
      query: "hit",
    });
    const second = paragraphsMatching({
      after: first.nextAfter ?? 0,
      budget: 1_000_000,
      language: "xx",
      paragraphs: adjacent,
      query: "hit",
    });
    const firstPositions = new Set(
      first.paragraphs.map(({ position }) => position),
    );
    expect(
      second.paragraphs.filter(({ position }) => firstPositions.has(position)),
    ).toEqual([]);
  });

  test("a query cursor is bound to its decision, query and section", () => {
    const issuedFor = "decision-a";
    const cursor = encodeDecisionQueryCursor({
      after: 7,
      decisionId: issuedFor,
      query: "výpověď",
      section: undefined,
      textVersion: "version",
    });
    const read = (
      overrides: Partial<Parameters<typeof decodeDecisionQueryCursor>[0]>,
    ) =>
      decodeDecisionQueryCursor({
        cursor,
        decisionIds: [issuedFor],
        query: "výpověď",
        section: undefined,
        ...overrides,
      });
    expect(read({})).toEqual({
      type: "continues",
      after: 7,
      textVersion: "version",
      section: undefined,
    });
    expect(read({ decisionIds: ["decision-b"] })).toEqual({ type: "foreign" });
    expect(read({ query: "jiné" })).toEqual({ type: "foreign" });
    expect(read({ section: "court_reasoning" })).toEqual({
      type: "section_conflict",
      issuedFor: undefined,
    });
    expect(read({ cursor: "not a cursor" })).toEqual({ type: "malformed" });
    // Another tool's cursor is JSON, but not this tool's tuple.
    expect(
      read({
        cursor: Buffer.from(JSON.stringify({ offset: 20 })).toString("base64"),
      }),
    ).toEqual({ type: "foreign" });
  });

  test("every query cursor this tool issues is admitted and continues its own query", () => {
    // Letters whose case round-trips, so an uppercased query is the same one.
    const wordArb = fc
      .array(
        fc.constantFrom(
          ..."abcdefghijklmnopqrstuvwxyzáčďéěíňóřšťúůýž".split(""),
        ),
        {
          minLength: 2,
          maxLength: 10,
        },
      )
      .map((letters) => letters.join(""));
    assertProperty(
      "every query cursor this tool issues is admitted and continues its own query",
      fc.property(
        fc.nat({ max: 1_000_000 }),
        fc.stringMatching(/^[A-Za-z0-9_-]{12}$/u),
        fc.uuid(),
        fc.uuid(),
        fc.array(wordArb, { minLength: 1, maxLength: 12 }),
        fc.constantFrom(undefined, ...DECISION_QUERY_SECTIONS),
        fc.nat(),
        (after, textVersion, requested, resolved, words, section, cut) => {
          const query = words.join(" ");
          const cursor = encodeDecisionQueryCursor({
            after,
            decisionId: resolved,
            query,
            section,
            textVersion,
          });
          expect(isIssuablePaginationCursor(cursor)).toBe(true);
          expect(cursor.length).toBeLessThanOrEqual(
            LIMITS.caseLawDecisionQueryCursorMaxLength,
          );
          const continues = {
            type: "continues",
            after,
            textVersion,
            section,
          } as const;
          // The id the caller passed and the version it was read as.
          const decisionIds = [requested, resolved];
          for (const sameQuery of [
            query,
            `  ${words.join("   ")} `,
            query.toUpperCase(),
            `${words.join(", ")}.`,
          ]) {
            expect(
              decodeDecisionQueryCursor({
                cursor,
                decisionIds,
                query: sameQuery,
                section,
              }),
            ).toEqual(continues);
          }
          // Leaving section out continues the query as it was issued.
          expect(
            decodeDecisionQueryCursor({
              cursor,
              decisionIds,
              query,
              section: undefined,
            }),
          ).toEqual(continues);
          // A cursor cut short never continues anything.
          const truncated = cursor.slice(0, cut % cursor.length);
          expect(
            decodeDecisionQueryCursor({
              cursor: truncated,
              decisionIds,
              query,
              section,
            }).type,
          ).not.toBe("continues");
        },
      ),
      { numRuns: 300 },
    );
  });

  describe("restricting a query to the court's reasoning", () => {
    const paragraph = (headingPath: string[], text: string) => ({
      anchorId: null,
      headingPath,
      label: null,
      text,
    });
    const REASONS = "Odůvodnění:";
    const ASSESSMENT = "IV. Posouzení věci Nejvyšším správním soudem";

    test("keeps matches from the assessment heading and says what it left out", () => {
      const found = paragraphsMatching({
        budget: 8000,
        language: "cs",
        paragraphs: [
          paragraph([REASONS], "žalobce namítá výpověď"),
          paragraph([REASONS], "žalovaná popírá výpověď"),
          paragraph([REASONS, ASSESSMENT], "soud posoudil výpověď"),
          paragraph([REASONS, ASSESSMENT], "závěr"),
        ],
        query: "výpověď",
        section: "court_reasoning",
      });
      expect(found.section).toEqual({
        status: "found",
        heading: ASSESSMENT,
        position: 3,
        hitsBefore: 2,
      });
      expect(found.hitCount).toBe(1);
      expect(found.paragraphs.map(({ position }) => position)).toEqual([3, 4]);
    });

    test("reports a decision with one undivided reasons section, and returns every match", () => {
      const found = paragraphsMatching({
        budget: 8000,
        language: "cs",
        paragraphs: [
          paragraph([REASONS], "žalobce namítá výpověď"),
          paragraph([REASONS], "soud posoudil výpověď"),
        ],
        query: "výpověď",
        section: "court_reasoning",
      });
      expect(found.section).toEqual({
        status: "not_found",
        reason: "no_assessment_heading",
      });
      expect(found.hitCount).toBe(2);
    });

    test("does not guess in a language it has no headings for", () => {
      const found = paragraphsMatching({
        budget: 8000,
        language: "de",
        paragraphs: [paragraph(["Rechtliche Beurteilung"], "Kündigung")],
        query: "Kündigung",
        section: "court_reasoning",
      });
      expect(found.section).toEqual({
        status: "not_found",
        reason: "language_unsupported",
      });
      expect(found.hitCount).toBe(1);
    });

    test("does not take a heading about a court below for the assessment", () => {
      const found = paragraphsMatching({
        budget: 8000,
        language: "cs",
        paragraphs: [
          paragraph(["II. Posouzení věci krajským soudem"], "výpověď první"),
          paragraph([ASSESSMENT], "výpověď druhá"),
        ],
        query: "výpověď",
        section: "court_reasoning",
      });
      expect(found.section).toMatchObject({
        status: "found",
        heading: ASSESSMENT,
        hitsBefore: 1,
      });
    });

    test("words found only before the boundary are no miss", () => {
      const found = paragraphsMatching({
        budget: 8000,
        language: "cs",
        paragraphs: [
          paragraph([REASONS], "žalobce namítá výpověď"),
          paragraph([ASSESSMENT], "soud rozhodl"),
        ],
        query: "výpověď",
        section: "court_reasoning",
      });
      expect(found.hitCount).toBe(0);
      expect(found.warning).toBeNull();
      expect(found.section).toMatchObject({ hitsBefore: 1 });
    });

    test("a query with no section reports none", () => {
      const found = paragraphsMatching({
        budget: 8000,
        language: "cs",
        paragraphs: [paragraph([ASSESSMENT], "výpověď")],
        query: "výpověď",
      });
      expect(found.section).toBeNull();
    });
  });

  test("a match between two long neighbours stays within the budget", () => {
    // Each paragraph alone is longer than the budget: the match is cut to
    // it and neither neighbour fits what is left.
    const long = (word: string) => `${word} ${"x".repeat(9000)}`;
    const found = paragraphsMatching({
      budget: 8000,
      language: "xx",
      paragraphs: [
        { anchorId: null, headingPath: [], label: null, text: long("before") },
        { anchorId: null, headingPath: [], label: null, text: long("match") },
        { anchorId: null, headingPath: [], label: null, text: long("after") },
      ],
      query: "match",
    });
    expect(
      found.paragraphs.reduce((sum, { text }) => sum + text.length, 0),
    ).toBeLessThanOrEqual(8000);
    expect(found.paragraphs.map(({ position }) => position)).toEqual([2]);
    expect(found.truncated).toBe(true);
  });

  test("a neighbour that fits what is left still travels", () => {
    const found = paragraphsMatching({
      budget: 20,
      language: "xx",
      paragraphs: [
        { anchorId: null, headingPath: [], label: null, text: "short" },
        { anchorId: null, headingPath: [], label: null, text: "match here" },
        {
          anchorId: null,
          headingPath: [],
          label: null,
          text: "much too long to fit",
        },
      ],
      query: "match",
    });
    expect(found.paragraphs.map(({ position }) => position)).toEqual([1, 2]);
    expect(found.truncated).toBe(true);
  });

  test("a paragraph longer than the budget is cut to it", () => {
    const found = paragraphsMatching({
      budget: 5,
      language: "xx",
      paragraphs: [
        {
          anchorId: "p-1",
          headingPath: [],
          label: null,
          text: "match and much more text",
        },
      ],
      query: "match",
    });
    expect(found.paragraphs).toEqual([
      {
        anchorId: "p-1",
        headingPath: [],
        label: null,
        text: "match",
        position: 1,
        hit: true,
      },
    ]);
  });

  test("blocks keep their fragments", () => {
    expect(
      decisionParagraphs({
        located: [
          {
            anchorId: "p-1",
            headingPath: [],
            label: null,
            start: 0,
            end: 3,
            text: "One",
            type: "paragraph",
          },
        ],
        text: "One",
      }),
    ).toEqual([{ anchorId: "p-1", headingPath: [], label: null, text: "One" }]);
  });
});

test("query hits and neighbours carry only their enclosing AST headings and publisher labels", () => {
  const blocks = [
    {
      type: "paragraph",
      anchorId: "p-0",
      id: "p-0",
      inlines: [],
      plainText: "Unsectioned",
    },
    {
      type: "heading",
      anchorId: "h-1",
      id: "h-1",
      inlines: [],
      plainText: "II. Posouzení věci",
      level: 1,
    },
    {
      type: "paragraph",
      anchorId: "p-1",
      id: "p-1",
      inlines: [],
      plainText: "23. Majority",
      number: 42,
    },
    {
      type: "heading",
      anchorId: "h-2",
      id: "h-2",
      inlines: [],
      plainText: "Odlišné stanovisko soudce X",
      level: 2,
    },
    {
      type: "paragraph",
      anchorId: "p-2",
      id: "p-2",
      inlines: [],
      plainText: "[007] dissent match",
      role: "dissent",
    },
    {
      type: "paragraph",
      anchorId: "p-3",
      id: "p-3",
      inlines: [],
      plainText: "24. dissent neighbour",
    },
    {
      type: "heading",
      anchorId: "h-3",
      id: "h-3",
      inlines: [],
      plainText: "III. Závěr",
      level: 1,
    },
    {
      type: "paragraph",
      anchorId: "p-4",
      id: "p-4",
      inlines: [],
      plainText: "No printed label",
    },
  ] satisfies Block[];
  const text = blocks.map(({ plainText }) => plainText).join("\n");
  const paragraphs = decisionParagraphs({
    located: locateDecisionBlocks(blocks, text),
    text,
  });
  expect(paragraphs.map(({ headingPath }) => headingPath)).toEqual([
    [],
    [],
    ["II. Posouzení věci"],
    ["II. Posouzení věci"],
    ["II. Posouzení věci", "Odlišné stanovisko soudce X"],
    ["II. Posouzení věci", "Odlišné stanovisko soudce X"],
    [],
    ["III. Závěr"],
  ]);
  expect(paragraphs.map(({ label }) => label)).toEqual([
    null,
    null,
    "42",
    null,
    "007",
    "24",
    null,
    null,
  ]);
  const found = paragraphsMatching({
    budget: 8000,
    language: "xx",
    paragraphs,
    query: "match",
  });
  expect(found.paragraphs).toEqual([
    {
      anchorId: "h-2",
      headingPath: ["II. Posouzení věci"],
      label: null,
      text: "Odlišné stanovisko soudce X",
      position: 4,
      hit: false,
    },
    {
      anchorId: "p-2",
      headingPath: ["II. Posouzení věci", "Odlišné stanovisko soudce X"],
      label: "007",
      text: "[007] dissent match",
      position: 5,
      hit: true,
    },
    {
      anchorId: "p-3",
      headingPath: ["II. Posouzení věci", "Odlišné stanovisko soudce X"],
      label: "24",
      text: "24. dissent neighbour",
      position: 6,
      hit: false,
    },
  ]);
});

test("plain-text passages keep publisher labels separate from their positions without inferred headings", () => {
  const paragraphs = decisionParagraphs({
    located: null,
    text: "\n[23] match\n004. match\n23.match\nIV. match\nmatch [25]\n",
  });
  const found = paragraphsMatching({
    budget: 8000,
    language: "xx",
    paragraphs,
    query: "match",
  });
  expect(
    found.paragraphs.map(({ position, label, headingPath }) => ({
      position,
      label,
      headingPath,
    })),
  ).toEqual([
    { position: 1, label: "23", headingPath: [] },
    { position: 2, label: "004", headingPath: [] },
    { position: 3, label: null, headingPath: [] },
    { position: 4, label: null, headingPath: [] },
    { position: 5, label: null, headingPath: [] },
  ]);
});

test("decision-provision-quotation-replay", async () => {
  const part = fc.constantFrom(
    "Española",
    "😀",
    "della Reg. auton. Sardegna",
    "Čl. 5",
    "  ",
    " ",
  );
  await assertProperty(
    "decision-provision-quotation-replay",
    fc.asyncProperty(
      fc.tuple(part, part, part, part),
      fc.boolean(),
      async (parts, parsedFirst) => {
        let fulltext = "😀 offset ";
        const provisionCitations = parts.map((text, index) => {
          const leadStart = fulltext.length;
          fulltext += text;
          const clauseEnd = fulltext.length;
          fulltext += "; ";
          return (index % 2 === 0) === parsedFirst
            ? ({ type: PROVISION_CITATION_TYPE.PARSED, text } as const)
            : ({
                type: PROVISION_CITATION_TYPE.UNVERIFIED,
                leadStart,
                clauseEnd,
              } as const);
        }) satisfies ProvisionCitation[];
        const serialized = JSON.stringify(provisionCitations);
        const replayed: unknown = JSON.parse(serialized);
        const readFulltext = async () =>
          await Promise.resolve({ type: "text", text: fulltext } as const);
        expect(textPageStarts(fulltext, 6).length).toBeGreaterThan(1);
        for (const citations of [provisionCitations, replayed]) {
          const metadata = await withProvisionQuotations({
            metadata: { provisionCitations: citations },
            readFulltext,
          });
          expect(metadata).toEqual({
            metadata: {},
            provisionQuotations: {
              items: parts.map((quotation) => ({
                target: "decision",
                quotation,
              })),
              quoted: 4,
              omitted: 0,
              unavailable: 0,
            },
          });
        }
      },
    ),
  );
});

test("the registered decision tool builds its UTF-8 bounded quotation output", async () => {
  const { DEFAULT_MCP_TOOL_DEFINITIONS, getStaticMcpToolOutputContract } =
    await import("@/api/mcp/static-tool-definitions");
  const definition =
    DEFAULT_MCP_TOOL_DEFINITIONS.find(
      (tool) => tool.name === "read_case_law_decision",
    ) ?? panic("Missing decision tool");
  expect(
    getStaticMcpToolOutputContract(definition.name)?.outputSchema,
  ).toBeDefined();
});
