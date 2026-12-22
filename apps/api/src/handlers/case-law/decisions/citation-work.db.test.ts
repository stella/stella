/**
 * Citations belong to the judgment, not to one language version's row.
 *
 * The fixture is a judgment held in three languages whose edges sit on
 * different versions, as resolution leaves them: a citing judgment's Czech
 * version cites the Czech version and its German version the German one, and
 * only two versions carry outgoing rows, one of them repeating the other's
 * references. Every citation read must answer the same for each version, and
 * count each citation once. A decision that is its work's only version, and
 * two same-language decisions an ECLI-less docket groups together, must read
 * as they always did.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { CITATION_KIND } from "@/api/handlers/case-law/citation-kind";
import {
  listDecisionCitationsHandler,
  listLeadingCitationsHandler,
  listTopCitingDecisionsHandler,
  summarizeDecisionCitationsHandler,
} from "@/api/handlers/case-law/decisions/citation-graph";
import { readDecisionHandler } from "@/api/handlers/case-law/decisions/get";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { recomputeCitationAuthorityBatch } from "@/api/lib/case-law/citation-authority";
import type { CitationDirection } from "@/api/lib/case-law/citation-vocabulary";
import {
  listIncomingDecisionCitations,
  listOutgoingDecisionCitations,
} from "@/api/lib/case-law/decision-citations";
import {
  canonicalRuleApplies,
  DECISION_WORK_MANIFESTATIONS_MAX,
  decisionWorkQuery,
  readDecisionWork,
  workGroupKeySql,
} from "@/api/lib/case-law/decision-work";
import {
  listPublicDecisionLanguageAlternates,
  readPublicDecisionLanguageAlternatesByGroup,
} from "@/api/lib/case-law/language-alternates";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { queryCountLogger } from "@/api/lib/db-query-counter";
import { LIMITS } from "@/api/lib/limits";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { planLines } from "@/api/tests/helpers/explain-plan";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/** Ids in a fixed order: the canonical version is the lowest decision id. */
const decisionId = (value: number): SafeId<"caseLawDecision"> =>
  toSafeId<"caseLawDecision">(
    `10000000-0000-7000-8000-${String(value).padStart(12, "0")}`,
  );
const citationId = (value: number): SafeId<"caseLawCitation"> =>
  toSafeId<"caseLawCitation">(
    `20000000-0000-7000-8000-${String(value).padStart(12, "0")}`,
  );

const sourceId = toSafeId<"caseLawSource">(
  "30000000-0000-7000-8000-000000000001",
);
/** A source whose decisions are published but never redistributed. */
const withheldSourceId = toSafeId<"caseLawSource">(
  "30000000-0000-7000-8000-000000000002",
);

/** The judgment read in three languages. */
const WORK = {
  cs: decisionId(1),
  de: decisionId(2),
  en: decisionId(3),
} as const;
const WORK_VERSIONS = [WORK.cs, WORK.de, WORK.en] as const;
/** A judgment held in two languages, each version citing the work's own. */
const CITER = { cs: decisionId(11), de: decisionId(12) } as const;
/** A judgment held once, citing the German version. */
const LONE_CITER = decisionId(13);
/** A judgment the work cites, held in two languages. */
const CITED = { cs: decisionId(21), en: decisionId(22) } as const;
/** A judgment only the English version cites. */
const CITED_BY_ENGLISH = decisionId(23);

/** A decision that is its work's only version, citing and cited once. */
const SINGLE = decisionId(31);
const SINGLE_PARTNER = decisionId(32);
/** A one-version decision cited by both versions of one judgment. */
const SINGLE_CITED_TWICE = decisionId(33);
const TWO_VERSION_CITER = { cs: decisionId(34), de: decisionId(35) } as const;

/** Two Czech decisions one ECLI-less docket groups, and an English row. */
const DOCKET = {
  first: decisionId(41),
  second: decisionId(42),
  english: decisionId(43),
} as const;
const DOCKET_CITERS = [decisionId(44), decisionId(45), decisionId(46)] as const;

const WORK_GROUP = "ECLI:XX:TEST:2099:1";
const CITER_GROUP = "ECLI:XX:TEST:2099:2";
const CITED_GROUP = "ECLI:XX:TEST:2099:3";
const TWO_VERSION_CITER_GROUP = "ECLI:XX:TEST:2099:4";
/** The docket fallback key: `${sourceId}:${caseNumber}`. */
const DOCKET_GROUP = `${sourceId}:docket-1`;

const UNRESOLVED_TEXT = "C-1/99";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let caseLawDb: CaseLawPublicReadDb;

const decisionRow = ({
  id,
  caseNumber,
  language,
  languageGroupKey,
}: {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  language: string;
  languageGroupKey: string | null;
}): typeof caseLawDecisions.$inferInsert => ({
  id,
  caseNumber,
  country: "CZE",
  court: "Court",
  decisionDate: "2020-01-01",
  language,
  languageGroupKey,
  slug: `fixture-${id.slice(-4)}`,
  sourceId,
});

const edge = ({
  id,
  citing,
  cited,
  text,
  sectionIndex = 0,
}: {
  id: number;
  citing: SafeId<"caseLawDecision">;
  cited: SafeId<"caseLawDecision"> | null;
  text: string;
  sectionIndex?: number;
}): typeof caseLawCitations.$inferInsert => ({
  id: citationId(id),
  citingDecisionId: citing,
  citedDecisionId: cited,
  citationText: text,
  kind: CITATION_KIND.PRECEDENT,
  sectionIndex,
});

// timeout: a fresh PGlite build with every migration outlasts the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client, logger: queryCountLogger });
    const readDb = async <T>(
      fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ) =>
      await withPublicLawReaderRole(
        db,
        async (tx) =>
          // SAFETY: the role transaction has the same Drizzle read surface as
          // the public-law handle; writes remain on the owner database above.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite test transaction stands in for the public read handle
          await fn(tx as unknown as CaseLawPublicReadTransaction),
      );
    // SAFETY: brand-only wrapper; the reads never inspect the marker.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
    caseLawDb = readDb as unknown as CaseLawPublicReadDb;

    await db.insert(caseLawSources).values([
      caseLawSourceRow({ id: sourceId, name: "fixture" }),
      caseLawSourceRow({
        id: withheldSourceId,
        adapterKey: "withheld-fixture",
        name: "withheld fixture",
        descriptor: {
          allowsDerivedAi: false,
          allowsRedistribution: false,
          attribution: null,
          license: "restricted",
        },
      }),
    ]);
    await db.insert(caseLawDecisions).values([
      decisionRow({
        id: WORK.cs,
        caseNumber: "work",
        language: "cs",
        languageGroupKey: WORK_GROUP,
      }),
      decisionRow({
        id: WORK.de,
        caseNumber: "work",
        language: "de",
        languageGroupKey: WORK_GROUP,
      }),
      decisionRow({
        id: WORK.en,
        caseNumber: "work",
        language: "en",
        languageGroupKey: WORK_GROUP,
      }),
      decisionRow({
        id: CITER.cs,
        caseNumber: "citer",
        language: "cs",
        languageGroupKey: CITER_GROUP,
      }),
      decisionRow({
        id: CITER.de,
        caseNumber: "citer",
        language: "de",
        languageGroupKey: CITER_GROUP,
      }),
      decisionRow({
        id: LONE_CITER,
        caseNumber: "lone-citer",
        language: "de",
        languageGroupKey: null,
      }),
      decisionRow({
        id: CITED.cs,
        caseNumber: "cited",
        language: "cs",
        languageGroupKey: CITED_GROUP,
      }),
      decisionRow({
        id: CITED.en,
        caseNumber: "cited",
        language: "en",
        languageGroupKey: CITED_GROUP,
      }),
      decisionRow({
        id: CITED_BY_ENGLISH,
        caseNumber: "cited-by-english",
        language: "en",
        languageGroupKey: null,
      }),
      decisionRow({
        id: SINGLE,
        caseNumber: "single",
        language: "cs",
        languageGroupKey: "ECLI:XX:TEST:2099:5",
      }),
      decisionRow({
        id: SINGLE_PARTNER,
        caseNumber: "single-partner",
        language: "cs",
        languageGroupKey: null,
      }),
      decisionRow({
        id: SINGLE_CITED_TWICE,
        caseNumber: "single-cited-twice",
        language: "cs",
        languageGroupKey: null,
      }),
      decisionRow({
        id: TWO_VERSION_CITER.cs,
        caseNumber: "two-version-citer",
        language: "cs",
        languageGroupKey: TWO_VERSION_CITER_GROUP,
      }),
      decisionRow({
        id: TWO_VERSION_CITER.de,
        caseNumber: "two-version-citer",
        language: "de",
        languageGroupKey: TWO_VERSION_CITER_GROUP,
      }),
      decisionRow({
        id: DOCKET.first,
        caseNumber: "docket-1/a",
        language: "cs",
        languageGroupKey: DOCKET_GROUP,
      }),
      decisionRow({
        id: DOCKET.second,
        caseNumber: "docket-1/b",
        language: "cs",
        languageGroupKey: DOCKET_GROUP,
      }),
      decisionRow({
        id: DOCKET.english,
        caseNumber: "docket-1/c",
        language: "en",
        languageGroupKey: DOCKET_GROUP,
      }),
      ...DOCKET_CITERS.map((id, index) =>
        decisionRow({
          id,
          caseNumber: `docket-citer-${String(index)}`,
          language: "cs",
          languageGroupKey: null,
        }),
      ),
    ]);

    await db.insert(caseLawCitations).values([
      // Into the work: each version of the citer resolved to its language.
      edge({ id: 1, citing: CITER.cs, cited: WORK.cs, text: "C-1/24" }),
      edge({ id: 2, citing: CITER.de, cited: WORK.de, text: "C-1/24" }),
      edge({ id: 3, citing: LONE_CITER, cited: WORK.de, text: "C-1/24" }),
      // Out of the work: the Czech version cites the two-language judgment
      // twice (two mentions stay two) and prints one unresolved reference.
      edge({ id: 10, citing: WORK.cs, cited: CITED.cs, text: "C-2/20" }),
      edge({ id: 11, citing: WORK.cs, cited: null, text: UNRESOLVED_TEXT }),
      edge({
        id: 15,
        citing: WORK.cs,
        cited: CITED.cs,
        text: "C-2/20",
        sectionIndex: 3,
      }),
      // The English version repeats both, and carries one of its own.
      edge({ id: 12, citing: WORK.en, cited: CITED.en, text: "C-2/20" }),
      edge({ id: 13, citing: WORK.en, cited: null, text: UNRESOLVED_TEXT }),
      edge({
        id: 14,
        citing: WORK.en,
        cited: CITED_BY_ENGLISH,
        text: "C-3/21",
      }),
      // A one-version decision.
      edge({ id: 30, citing: SINGLE_PARTNER, cited: SINGLE, text: "single" }),
      edge({ id: 31, citing: SINGLE, cited: SINGLE_PARTNER, text: "partner" }),
      edge({
        id: 32,
        citing: TWO_VERSION_CITER.cs,
        cited: SINGLE_CITED_TWICE,
        text: "twice",
      }),
      edge({
        id: 33,
        citing: TWO_VERSION_CITER.de,
        cited: SINGLE_CITED_TWICE,
        text: "twice",
      }),
      // Distinct decisions of one docket keep their own citations.
      edge({
        id: 40,
        citing: DOCKET_CITERS[0],
        cited: DOCKET.first,
        text: "d",
      }),
      edge({
        id: 41,
        citing: DOCKET_CITERS[1],
        cited: DOCKET.second,
        text: "d",
      }),
      edge({
        id: 42,
        citing: DOCKET_CITERS[2],
        cited: DOCKET.second,
        text: "d",
      }),
    ]);
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const withSubject = async <T>(
  id: SafeId<"caseLawDecision">,
  read: (subject: RedistributableDecisionSubject) => Promise<T>,
): Promise<T> =>
  (await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id },
    read,
  )) ?? panic("expected a redistributable subject");

/** Every page of the graph list, as citation ids and far decisions. */
const listAll = async (
  id: SafeId<"caseLawDecision">,
  direction: CitationDirection,
) => {
  const rows: {
    id: SafeId<"caseLawCitation">;
    related: string | null;
    text: string;
  }[] = [];
  let cursor: string | undefined;
  for (let request = 0; request < 10; request += 1) {
    const pageCursor = cursor;
    const page = await withSubject(
      id,
      async (subject) =>
        await listDecisionCitationsHandler({
          subject,
          query: {
            direction,
            ...(pageCursor === undefined ? {} : { cursor: pageCursor }),
          },
        }),
    );
    if (!("items" in page)) {
      return panic("expected a citation page");
    }
    rows.push(
      ...page.items.map((item) => ({
        id: item.id,
        related: item.decision?.id ?? null,
        text: item.citationText,
      })),
    );
    cursor = page.nextCursor ?? undefined;
    if (cursor === undefined) {
      return rows;
    }
  }
  return panic("the citation list did not terminate");
};

const summaryOf = async (id: SafeId<"caseLawDecision">) =>
  await withSubject(id, async (subject) => {
    const summary = await summarizeDecisionCitationsHandler({
      subject,
      currentYear: 2026,
    });
    const top = await listTopCitingDecisionsHandler({
      subject,
      summary,
      limit: 10,
    });
    const leading = {
      incoming: await listLeadingCitationsHandler({
        subject,
        query: { direction: "incoming" },
      }),
      outgoing: await listLeadingCitationsHandler({
        subject,
        query: { direction: "outgoing" },
      }),
    };
    const total = (direction: CitationDirection) =>
      Object.values(summary[direction]).reduce((sum, count) => sum + count, 0);
    return {
      summary,
      incoming: total("incoming"),
      outgoing: total("outgoing"),
      top: top.items.map((item) => item.id),
      leading: {
        incoming: leading.incoming.items.map((item) => item.decision.id),
        outgoing: leading.outgoing.items.map((item) => item.decision.id),
      },
    };
  });

/** The reader's citation streams, as their item ids. */
const readerStreams = async (id: SafeId<"caseLawDecision">) =>
  await withSubject(id, async (subject) => {
    const options = {
      tx: subject.tx,
      cursor: undefined,
      work: await readDecisionWork(subject.tx, subject.id),
      countries: subject.countries,
    };
    const outgoing = await listOutgoingDecisionCitations(options);
    const incoming = await listIncomingDecisionCitations(options);
    if (!("items" in outgoing) || !("items" in incoming)) {
      return panic("expected reader citation pages");
    }
    return {
      outgoing: outgoing.items.map((item) => item.id),
      incoming: incoming.items.map((item) => item.id),
    };
  });

const sweep = async () => {
  let after: string | null = null;
  for (let turn = 0; turn < 20; turn += 1) {
    const position: string | null = after;
    const batch: Awaited<ReturnType<typeof recomputeCitationAuthorityBatch>> =
      await db.transaction(
        async (tx) =>
          await recomputeCitationAuthorityBatch(tx, {
            after: position,
            limit: 7,
            now: { type: "pinned", at: new Date("2026-06-01T00:00:00Z") },
            courtWeightEntries: [],
          }),
      );
    after = batch.lastId;
    if (batch.scanned < 7) {
      return;
    }
  }
  panic("the sweep did not terminate");
};

const countsOf = async (ids: readonly SafeId<"caseLawDecision">[]) => {
  const rows = await db
    .select({
      id: caseLawDecisions.id,
      count: caseLawDecisions.citationCount,
      authority: caseLawDecisions.citationAuthority,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
};

describe("a judgment held in several languages", () => {
  test("the fixture spreads the edges over different versions", async () => {
    // Read per row, the versions disagree: the fault the reads must not show.
    const perRow = await db
      .select({ cited: caseLawCitations.citedDecisionId })
      .from(caseLawCitations)
      .where(inArray(caseLawCitations.citedDecisionId, [...WORK_VERSIONS]));
    const incomingPerRow = WORK_VERSIONS.map(
      (id) => perRow.filter((row) => row.cited === id).length,
    );
    expect(incomingPerRow).toEqual([1, 2, 0]);
    const work = await withSubject(
      WORK.de,
      async (subject) => await readDecisionWork(subject.tx, subject.id),
    );
    expect(work.manifestationIds).toEqual([...WORK_VERSIONS]);
  });

  test("every version lists the same citations, each once", async () => {
    const expectedIncoming = [
      { id: citationId(1), related: CITER.cs, text: "C-1/24" },
      { id: citationId(3), related: LONE_CITER, text: "C-1/24" },
    ];
    const expectedOutgoing = [
      { id: citationId(10), related: CITED.cs, text: "C-2/20" },
      { id: citationId(11), related: null, text: UNRESOLVED_TEXT },
      { id: citationId(14), related: CITED_BY_ENGLISH, text: "C-3/21" },
      { id: citationId(15), related: CITED.cs, text: "C-2/20" },
    ];
    for (const version of WORK_VERSIONS) {
      expect(await listAll(version, "incoming")).toEqual(expectedIncoming);
      expect(await listAll(version, "outgoing")).toEqual(expectedOutgoing);
      expect(await readerStreams(version)).toEqual({
        incoming: expectedIncoming.map((row) => row.id),
        outgoing: expectedOutgoing.map((row) => row.id),
      });
    }
  });

  test("every version reads the same summary, top citers and leaders", async () => {
    const reads = await Promise.all(WORK_VERSIONS.map(summaryOf));
    const [first, ...rest] = reads;
    expect(first?.incoming).toBe(2);
    expect(first?.outgoing).toBe(4);
    expect(first?.top).toEqual([CITER.cs, LONE_CITER]);
    expect(first?.leading.incoming.toSorted()).toEqual(
      [CITER.cs, LONE_CITER].toSorted(),
    );
    expect(first?.leading.outgoing.toSorted()).toEqual(
      [CITED.cs, CITED_BY_ENGLISH].toSorted(),
    );
    for (const read of rest) {
      expect(read).toEqual(first ?? panic("expected a first read"));
    }
  });

  test("the materialized count is the work's, on every version", async () => {
    await sweep();
    const counts = await countsOf([
      ...WORK_VERSIONS,
      CITED.cs,
      CITED.en,
      CITED_BY_ENGLISH,
    ]);
    for (const version of WORK_VERSIONS) {
      expect(counts.get(version)?.count).toBe(2);
      expect(counts.get(version)?.authority).toBe(
        counts.get(WORK.cs)?.authority ?? panic("expected an authority"),
      );
    }
    // Two mentions in one text are two citations; the other version's copy
    // of them is not a third.
    expect(counts.get(CITED.cs)?.count).toBe(2);
    expect(counts.get(CITED.en)?.count).toBe(2);
    expect(counts.get(CITED_BY_ENGLISH)?.count).toBe(1);
  });
});

test("citation presence uses the two endpoint indexes under the public role", async () => {
  const plan = await withSubject(WORK.de, async ({ tx, id }) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    const statement = decisionWorkQuery(tx, id, "citation-pages").limit(
      DECISION_WORK_MANIFESTATIONS_MAX + 1,
    );
    return planLines(
      await tx.execute(sql`EXPLAIN (ANALYZE, TIMING OFF) ${statement}`),
    ).join("\n");
  });
  for (const endpoint of ["citing", "cited"]) {
    expect(plan).toContain(`case_law_citations_${endpoint}_page_idx`);
    expect(plan).toContain(`Index Cond: (${endpoint}_decision_id =`);
  }
});

test("empty language versions do not add citation ranges or change the reader page", async () => {
  const languages =
    "en de cs fr sk hu pl it es nl pt fi sv da ro bg el et lv lt sl hr mt ga no is uk tr sq sr".split(
      " ",
    );
  for (const size of [3, 30]) {
    const base = size * 100;
    const id = decisionId(base);
    const target = decisionId(base + size);
    // db-await-in-loop: one isolated fixture per group size.
    await db.insert(caseLawDecisions).values([
      decisionRow({
        id: target,
        caseNumber: `target-${size}`,
        language: "en",
        languageGroupKey: null,
      }),
      ...languages.slice(0, size).map((language, index) =>
        decisionRow({
          id: decisionId(base + index),
          caseNumber: `sparse-${size}`,
          language,
          languageGroupKey: `ECLI:XX:TEST:2099:SPARSE${size}`,
        }),
      ),
    ]);
    const citing = decisionId(base + size - 1);
    // db-await-in-loop: only the last version carries references, across two pages.
    await db.insert(caseLawCitations).values(
      Array.from(
        { length: LIMITS.caseLawDecisionCitationPageSize + 1 },
        (_, index) =>
          edge({
            id: base + index,
            citing,
            cited: index === 0 ? target : null,
            text: `${UNRESOLVED_TEXT} ${index}`,
          }),
      ),
    );
    const anchors = await withSubject(id, async ({ tx }) => {
      const work = await readDecisionWork(tx, id, "citation-pages");
      expect(work.manifestationIds).toHaveLength(size);

      const options = { tx, cursor: undefined, work, countries: ["CZE"] };
      const all = {
        ...options,
        work: { subjectId: id, manifestationIds: work.manifestationIds },
      };
      expect(canonicalRuleApplies("outgoing", work)).toBe(false);
      expect(canonicalRuleApplies("outgoing", all.work)).toBe(true);
      expect(canonicalRuleApplies("incoming", work)).toBe(true);
      const first = await listOutgoingDecisionCitations(options);
      expect(first).toEqual(await listOutgoingDecisionCitations(all));
      if (!("items" in first) || first.nextCursor === null) {
        return panic("Expected a second citation page");
      }
      const cursor = first.nextCursor;
      expect(
        await listOutgoingDecisionCitations({ ...options, cursor }),
      ).toEqual(await listOutgoingDecisionCitations({ ...all, cursor }));
      expect(await listIncomingDecisionCitations(options)).toEqual(
        await listIncomingDecisionCitations(all),
      );
      expect(
        await listIncomingDecisionCitations({ ...options, cursor: "invalid" }),
      ).toEqual(
        await listIncomingDecisionCitations({ ...all, cursor: "invalid" }),
      );
      return work.citationAnchors;
    });
    expect(anchors).toEqual({ incoming: [], outgoing: [citing] });
  }
});

test("decision details skip ungrouped membership and empty citation pages", async () => {
  const logged = spyOn(queryCountLogger, "logQuery");
  try {
    for (const id of [
      SINGLE_PARTNER,
      SINGLE,
      ...WORK_VERSIONS,
      CITER.cs,
      CITED.en,
    ]) {
      logged.mockClear();
      const detail = await withSubject(
        id,
        async (subject) => await readDecisionHandler({ subject }),
      );
      const workQueries = logged.mock.calls.filter(([query]) =>
        query.includes("AS decision_work"),
      );
      expect(workQueries).toHaveLength(id === SINGLE_PARTNER ? 0 : 1);
      const pages = logged.mock.calls.filter(([query]) =>
        query.includes("work_citation_window"),
      );
      expect(pages).toHaveLength(id === CITER.cs || id === CITED.en ? 1 : 2);
      if (!("citationsFrom" in detail)) {
        expect.unreachable("Expected decision detail");
      }
      expect(detail.citationsFrom.map((row) => row.id)).toEqual(
        (await listAll(id, "outgoing")).map((row) => row.id),
      );
      expect(detail.citationsTo.map((row) => row.id)).toEqual(
        (await listAll(id, "incoming")).map((row) => row.id),
      );
    }
  } finally {
    logged.mockRestore();
  }
});

describe("decisions that are their work's only version", () => {
  test("a one-version decision reads as before", async () => {
    expect(await listAll(SINGLE, "incoming")).toEqual([
      { id: citationId(30), related: SINGLE_PARTNER, text: "single" },
    ]);
    expect(await listAll(SINGLE, "outgoing")).toEqual([
      { id: citationId(31), related: SINGLE_PARTNER, text: "partner" },
    ]);
    const read = await summaryOf(SINGLE);
    expect(read.incoming).toBe(1);
    expect(read.outgoing).toBe(1);
    expect(read.top).toEqual([SINGLE_PARTNER]);
  });

  test("two versions of one citing judgment cite a one-version decision once", async () => {
    expect(await listAll(SINGLE_CITED_TWICE, "incoming")).toEqual([
      {
        id: citationId(32),
        related: TWO_VERSION_CITER.cs,
        text: "twice",
      },
    ]);
    expect((await summaryOf(SINGLE_CITED_TWICE)).incoming).toBe(1);
    await sweep();
    expect(
      (await countsOf([SINGLE_CITED_TWICE])).get(SINGLE_CITED_TWICE)?.count,
    ).toBe(1);
  });

  test("same-language decisions of one docket keep their own citations", async () => {
    const works = await withSubject(
      DOCKET.english,
      async (subject) =>
        await Promise.all(
          [DOCKET.first, DOCKET.second, DOCKET.english].map(
            async (id) => await readDecisionWork(subject.tx, id),
          ),
        ),
    );
    expect(works.map((work) => work.manifestationIds)).toEqual([
      [DOCKET.first],
      [DOCKET.second],
      [DOCKET.english],
    ]);
    expect((await summaryOf(DOCKET.first)).incoming).toBe(1);
    expect((await summaryOf(DOCKET.second)).incoming).toBe(2);
    expect((await summaryOf(DOCKET.english)).incoming).toBe(0);
    await sweep();
    const counts = await countsOf([
      DOCKET.first,
      DOCKET.second,
      DOCKET.english,
    ]);
    expect(counts.get(DOCKET.first)?.count).toBe(1);
    expect(counts.get(DOCKET.second)?.count).toBe(2);
    expect(counts.get(DOCKET.english)?.count).toBe(0);
  });
});

describe("the language versions a page offers", () => {
  test("are each decision's own work, for every decision of the fixture", async () => {
    const rows = await db
      .select({
        id: caseLawDecisions.id,
        languageGroupKey: caseLawDecisions.languageGroupKey,
      })
      .from(caseLawDecisions);
    const alternates = await readPublicDecisionLanguageAlternatesByGroup({
      caseLawDb,
      languageGroupKeys: [
        ...new Set(
          rows.flatMap(({ languageGroupKey }) =>
            languageGroupKey === null ? [] : [languageGroupKey],
          ),
        ),
      ],
    });
    // The docket's two Czech decisions and its English row are three works,
    // so none offers another as its version.
    expect(rows.map(({ id }) => id)).toEqual(
      expect.arrayContaining(Object.values(DOCKET)),
    );
    // A judgment held in two languages offers both.
    expect(
      alternates
        .alternatesFor({
          id: TWO_VERSION_CITER.cs,
          languageGroupKey: TWO_VERSION_CITER_GROUP,
        })
        .map((alternate) => alternate.id),
    ).toEqual([TWO_VERSION_CITER.cs, TWO_VERSION_CITER.de]);
    for (const { id, languageGroupKey } of rows) {
      const work = await withSubject(
        id,
        async (subject) => await readDecisionWork(subject.tx, id),
      );
      const offered = alternates
        .alternatesFor({ id, languageGroupKey })
        .map((alternate) => alternate.id);
      expect([id, offered.toSorted()]).toEqual([
        id,
        work.manifestationIds.length < 2
          ? []
          : [...work.manifestationIds].toSorted(),
      ]);
    }
  });
});

/**
 * One group of public decisions in the given languages, beside `withheld`
 * rows a source publishes but never redistributes, read three ways: the work
 * the citation reads anchor on, the versions a page of hits offers, and the
 * versions the decision page lists. Each must be the group's work by the
 * rule `decision-work.ts` states, worked out here independently: at most the
 * ceiling of published rows, withheld ones included, each public language
 * nonempty and unique once lower-cased, and at least two such versions to choose
 * from.
 */
const expectOneWorkRule = async (
  languages: readonly string[],
  withheld = 0,
) => {
  const languageGroupKey = `work-rule-${createSafeId<"caseLawDecision">()}`;
  const rows = languages.map((language, index) => {
    const id = createSafeId<"caseLawDecision">();
    return {
      ...decisionRow({
        id,
        caseNumber: `work-rule-${String(index)}`,
        language,
        languageGroupKey,
      }),
      slug: `work-rule-${id}`,
    };
  });
  const ids = rows.map(({ id }) => id ?? panic("A fixture row has an id"));
  const withheldRows = Array.from({ length: withheld }, (_, index) => {
    const id = createSafeId<"caseLawDecision">();
    return {
      ...decisionRow({
        id,
        caseNumber: `work-rule-withheld-${String(index)}`,
        language: "cs",
        languageGroupKey,
      }),
      slug: `work-rule-${id}`,
      sourceId: withheldSourceId,
    };
  });
  const withheldIds = withheldRows.map(
    ({ id }) => id ?? panic("A fixture row has an id"),
  );
  await db.insert(caseLawDecisions).values([...rows, ...withheldRows]);
  try {
    const spelled = languages.map((language) => language.toLowerCase());
    const versions =
      languages.length + withheld > DECISION_WORK_MANIFESTATIONS_MAX
        ? []
        : ids.filter(
            (_, index) =>
              spelled[index]?.trim() !== "" &&
              spelled.filter((language) => language === spelled[index])
                .length === 1,
          );
    const expectedFor = (id: string) =>
      versions.length >= 2 && versions.includes(toSafeId(id))
        ? versions.toSorted()
        : [];
    const page = await readPublicDecisionLanguageAlternatesByGroup({
      caseLawDb,
      languageGroupKeys: [languageGroupKey],
    });
    for (const id of ids) {
      const [work, detail, searchFold] = await withSubject(
        id,
        async (subject) =>
          [
            await readDecisionWork(subject.tx, id),
            await listPublicDecisionLanguageAlternates({
              tx: subject.tx,
              decisionId: id,
              languageGroupKey,
              countries: subject.countries,
            }),
            await subject.tx
              .select({
                key: workGroupKeySql({
                  id: publishedCaseLawDecisions.id,
                  languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
                  language: publishedCaseLawDecisions.language,
                }),
              })
              .from(publishedCaseLawDecisions)
              .where(eq(publishedCaseLawDecisions.id, id))
              .limit(1),
          ] as const,
      );
      const sorted = (offered: readonly { id: string }[]) =>
        offered.map((version) => version.id).toSorted();
      expect({
        id,
        work:
          work.manifestationIds.length < 2
            ? []
            : [...work.manifestationIds].toSorted(),
        page: sorted(page.alternatesFor({ id, languageGroupKey })),
        detail: sorted(detail),
        // Search folds a row into the work it is a version of, else not at all.
        searchFold: searchFold.map(({ key }) => key),
      }).toEqual({
        id,
        work: expectedFor(id),
        page: expectedFor(id),
        detail: expectedFor(id),
        searchFold: [versions.includes(id) ? languageGroupKey : null],
      });
    }
  } finally {
    await db
      .delete(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, [...ids, ...withheldIds]));
  }
};

describe("one rule says which rows of a group are one work", () => {
  test("a decision without a language stands apart from the versions of its group", async () => {
    await expectOneWorkRule(["", "cs", "de"]);
  });

  test("a group past the ceiling offers no versions, though only two of its languages occur once", async () => {
    await expectOneWorkRule([
      ...Array.from(
        { length: DECISION_WORK_MANIFESTATIONS_MAX - 1 },
        () => "cs",
      ),
      "en",
      "de",
    ]);
  });

  test("a group whose withheld rows pass the ceiling offers no versions, though its public languages occur once", async () => {
    await expectOneWorkRule(["cs", "en"], DECISION_WORK_MANIFESTATIONS_MAX - 1);
  });

  test("a group's withheld rows in a public row's language leave it a version", async () => {
    await expectOneWorkRule(["cs", "en"], 2);
  });

  test("the citation reads, a page's versions and a decision's versions agree on every group", async () => {
    await assertProperty(
      "the citation reads, a page's versions and a decision's versions agree on every group",
      fc.asyncProperty(
        // One language repeated up to past the ceiling, in two spellings of
        // one language, beside others that may occur once or twice.
        // The size is drawn on its own, small or around the ceiling: an
        // array's default size would never reach it.
        fc
          .oneof(
            fc.nat({ max: 4 }),
            fc.integer({
              min: DECISION_WORK_MANIFESTATIONS_MAX - 3,
              max: DECISION_WORK_MANIFESTATIONS_MAX + 2,
            }),
          )
          .chain((size) =>
            fc.array(fc.constantFrom("cs", "CS"), {
              minLength: size,
              maxLength: size,
            }),
          ),
        fc.subarray(["sk", "en", "EN", "de"]),
        // Withheld rows, none, a few or enough to cross the ceiling.
        fc.oneof(
          fc.nat({ max: 3 }),
          fc.integer({
            min: DECISION_WORK_MANIFESTATIONS_MAX - 6,
            max: DECISION_WORK_MANIFESTATIONS_MAX,
          }),
        ),
        async (repeated, others, withheld) => {
          const languages = [...repeated, ...others];
          if (languages.length === 0) {
            return;
          }
          await expectOneWorkRule(languages, withheld);
        },
      ),
      { numRuns: 25 },
    );
  });
});
