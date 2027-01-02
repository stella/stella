import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";

import type { PublicCountryCapability } from "@stll/api-contract/public-country-capability";
import type { Block } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import type { TextGapKind } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import {
  legislationAmendments,
  legislationAmendmentSnapshots,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { admitLawRead } from "@/api/handlers/legal-resolve/admission";
import { resolveLawCitation } from "@/api/handlers/legal-resolve/law";
import { readLegislationFacets } from "@/api/handlers/legislation/facets";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import { buildListStatutesQuery } from "@/api/handlers/legislation/list";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { publicLegislationRoute } from "@/api/handlers/legislation/public-routes";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { statuteSitemapShardQuery } from "@/api/handlers/legislation/sitemap";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import { createSafeId } from "@/api/lib/branded-types";
import { readNamedLegislationWorks } from "@/api/lib/legal-search/legislation-work-names";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { LEGAL_RESOLVE_TOOL_SET } from "@/api/mcp/legal-resolve-tools";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { withEuLegislation } from "@/api/tests/helpers/eu-legislation-capability";
import { SIMPLE_SEARCH_DEPENDENCIES } from "@/api/tests/helpers/legislation-mcp-context";
import {
  createLegislationTestDb,
  EU_SOURCE_DESCRIPTOR,
} from "@/api/tests/helpers/legislation-test-db";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import {
  actAst,
  EU_ACT,
  EU_ACT_WORDS,
  insertRoadActs,
  OPEN_ACT,
  roadCaseLawDb,
  SHARED_NAME,
  type StatuteRoadName,
  statuteRoads,
} from "@/api/tests/helpers/statute-roads";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * A stored act its country does not open leaves the server by no road: each
 * answers what it would answer had the act never been stored. Every road is
 * asked while the act is open too, where the same answer has to hold it, and
 * for an act of an open country that stands beside it.
 */

type LegislationTestDb = Awaited<ReturnType<typeof createLegislationTestDb>>;
let stored: LegislationTestDb;
let db: PgliteDatabase;
let legislationDb: LegislationReadDb;
/** A database that holds the open act alone. */
let withoutAct: LegislationTestDb;

// timeout: two embedded databases push the whole schema.
beforeAll(async () => {
  stored = await createLegislationTestDb();
  ({ db, legislationDb } = stored);
  await insertRoadActs(db);
  withoutAct = await createLegislationTestDb();
  await insertRoadActs(withoutAct.db, [OPEN_ACT]);
}, 120_000);

afterAll(async () => {
  await stored.client.close();
  await withoutAct.client.close();
});

const roadsTo = (act: typeof EU_ACT | typeof OPEN_ACT, opened = stored) =>
  statuteRoads({
    act,
    caseLawDb: roadCaseLawDb(opened.db),
    legislationDb: opened.legislationDb,
  });
type Roads = ReturnType<typeof roadsTo>;

/** What each road answers, by the road's name. */
const answersOf = async (roads: Roads) => {
  const answers: Record<string, string> = {};
  for (const [name, { read }] of Object.entries(roads)) {
    answers[name] = JSON.stringify(await read(), (_key, value: unknown) =>
      value instanceof Map || value instanceof Set ? [...value] : value,
    );
  }
  return answers;
};

/** The roads whose answer does not hold the act they ask for. */
const roadsWithoutTheirEvidence = async (roads: Roads) => {
  const answers = await answersOf(roads);
  return Object.entries(roads).flatMap(([name, { holds }]) =>
    answers[name]?.includes(holds) ? [] : [name],
  );
};

/** What every road answers of an act nobody stored. */
const neverStored = async () => {
  const roads = roadsTo(EU_ACT, withoutAct);
  const answers = await answersOf(roads);
  for (const [name, { holds }] of Object.entries(roads)) {
    expect(answers[name], name).not.toContain(holds);
  }
  return answers;
};

const expectClosed = async () => {
  expect(await answersOf(roadsTo(EU_ACT))).toEqual(await neverStored());
  expect(await roadsWithoutTheirEvidence(roadsTo(OPEN_ACT))).toEqual([]);
};

const setSource = async (permission: "granted" | "revoked") => {
  await db
    .update(legislationSources)
    .set({
      descriptor: {
        ...EU_SOURCE_DESCRIPTOR,
        allowsRedistribution: permission === "granted",
        allowsDerivedAi: permission === "granted",
      },
    })
    .where(eq(legislationSources.id, EU_ACT.sourceId));
};

/** Roads that answer from a stored list until its next hourly refresh. */
const STORED_LISTS: ReadonlySet<string> = new Set(["sitemap", "sitemapIndex"]);
const readLive = (answers: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(answers).filter(([name]) => !STORED_LISTS.has(name)),
  );

/** Marks that stand at their own place in the text. */
const BESIDE = ["picture", "table", "missing-in-source"] as const;

/** Roads that name the kind of text an open act lacks. */
const ROADS_NAMING_GAPS: readonly string[] = [
  "MCP fetch",
  "MCP preview_cited_provision",
  "MCP read_provision_history",
  "MCP read_statute",
  "MCP read_statute_provisions",
  "agentAnnotations",
  "byEli",
  "byId",
  "byOtherAddress",
  "bySlug",
  "citedProvisionsOfDecision",
  "comparison",
  "libraryProvisions",
  "memberRead",
  "provisionHistory",
  "provisionPreview",
];

describe("an EU act in the database", () => {
  // The lists as they ship, with nothing set: first and last, so a helper that
  // leaves a list changed is seen too.
  test("is shown by no road as the lists ship", async () => {
    await expectClosed();
  });

  test("is served by every road while its country is admitted", async () => {
    await withEuLegislation("admitted", async () => {
      expect(await roadsWithoutTheirEvidence(roadsTo(EU_ACT))).toEqual([]);
      expect(await roadsWithoutTheirEvidence(roadsTo(OPEN_ACT))).toEqual([]);
    });
  });

  test.each(["pending_public", "withdrawn"] as const)(
    "is shown by no road while its country is %s",
    async (capability) => {
      await withEuLegislation(capability, expectClosed);
    },
  );

  test("is shown by no road while its source permits no reading", async () => {
    await setSource("revoked");
    try {
      await withEuLegislation("admitted", async () => {
        const answers = await answersOf(roadsTo(EU_ACT));
        // The country decides whether a stored list is served, not yet the
        // source.
        for (const name of STORED_LISTS) {
          expect(answers[name]).toContain(EU_ACT.sitemapDay);
        }
        expect(readLive(answers)).toEqual(readLive(await neverStored()));
        expect(await roadsWithoutTheirEvidence(roadsTo(OPEN_ACT))).toEqual([]);
      });
    } finally {
      await setSource("granted");
    }
    await withEuLegislation("admitted", async () => {
      expect(await roadsWithoutTheirEvidence(roadsTo(EU_ACT))).toEqual([]);
    });
  });

  // What a text lacks is told beside it, so a closed act may not show in that
  // either: neither as a gap nor as a text said to be whole.
  test.each([
    { lacks: "words in some places", before: [], roads: ROADS_NAMING_GAPS },
    {
      lacks: "most of its text",
      before: ["most-of-act"],
      // A library is told by a code that the text cannot tell.
      roads: ROADS_NAMING_GAPS.filter((name) => name !== "libraryProvisions"),
    },
  ] as const)("is shown by no road when it lacks $lacks", async (text) => {
    const acts = inArray(legislationDocuments.id, [EU_ACT.id, EU_ACT.recentId]);
    const whole = {
      documentAst: actAst(EU_ACT),
      fulltext: `1. ${EU_ACT.text}`,
    };
    const marked = (kind: TextGapKind): Block => ({
      id: kind,
      anchorId: kind,
      type: "paragraph",
      inlines: [textGapInline({ kind })],
      plainText: OBJECT_SIGN,
    });
    const blocks: Block[] = [
      ...text.before.map(marked),
      ...whole.documentAst.blocks,
      ...BESIDE.map(marked),
    ];
    await db
      .update(legislationDocuments)
      .set({
        documentAst: { ...whole.documentAst, blocks },
        fulltext: blocks.map(({ plainText }) => plainText).join("\n"),
      })
      .where(acts);
    try {
      const open = await withEuLegislation(
        "admitted",
        async () => await answersOf(roadsTo(EU_ACT)),
      );
      for (const kind of [...text.before, ...BESIDE]) {
        expect(
          Object.keys(open)
            .filter((name) => open[name]?.includes(`"${kind}"`))
            .toSorted(),
          kind,
        ).toEqual([...text.roads]);
      }

      await expectClosed();
      for (const capability of ["pending_public", "withdrawn"] as const) {
        await withEuLegislation(capability, expectClosed);
      }
      await setSource("revoked");
      await withEuLegislation("admitted", async () => {
        expect(readLive(await answersOf(roadsTo(EU_ACT)))).toEqual(
          readLive(await neverStored()),
        );
      });
    } finally {
      await setSource("granted");
      await db.update(legislationDocuments).set(whole).where(acts);
    }
  });

  test("takes no place on a page of one result while it is closed", async () => {
    const firstFor = async (capability: PublicCountryCapability) =>
      await withEuLegislation(capability, async () => {
        const page = await searchLegislationHandler(
          { query: EU_ACT.term, limit: 1 },
          legislationDb,
          "unobserved",
          SIMPLE_SEARCH_DEPENDENCIES,
        );
        return "items" in page ? page.items.map(({ eli }) => eli) : page;
      });
    expect(await firstFor("admitted")).toEqual([EU_ACT.eli]);
    expect(await firstFor("pending_public")).toEqual([OPEN_ACT.eli]);
  });
});

/** Public MCP tools no stored statute reaches, and what keeps it out. */
const MCP_TOOLS_WITHOUT_STATUTES = {
  case_law_coverage: "counts decisions",
  list_case_law_courts: "lists courts",
  open_case_law_decision: "reads the decision's own blocks",
  preview_case_law_results: "lists decisions",
  read_case_law_citations: "lists decisions",
  read_case_law_decision: "reads the decision's own text",
  read_guidance: "reads guidance documents",
  resolve_case_law_decision: "resolves decisions",
  resolve_law_citation: "refuses a country that is not admitted, tested below",
  search_boe_legislation: "asks the publisher's own service",
  search_case_law: "lists decisions",
  search_guidance: "lists guidance documents",
  verify_quote: "checks a quotation against a decision",
} as const satisfies Record<string, string>;

/** The road that asks each public address; a new address has to name one. */
const ROAD_OF_ADDRESS = {
  "/law/statutes": "list",
  "/law/statutes/search": "search",
  "/law/statutes/shelf": "shelf",
  "/law/statutes/facets": "facets",
  "/law/statutes/by-eli": "byEli",
  "/law/statutes/resolve": "citationResolver",
  "/law/statutes/by-slug/:slug": "bySlug",
  "/law/statutes/:documentId": "byId",
  "/law/statutes/:documentId/versions": "versions",
  "/law/statutes/:documentId/provisions/:anchor/preview": "provisionPreview",
  "/law/statutes/:documentId/provisions/:anchor/history": "provisionHistory",
  "/law/sitemap/shards": "sitemapIndex",
  "/law/sitemap/statutes/shard": "sitemap",
} as const satisfies Record<string, StatuteRoadName>;

describe("a read behind a road asks again", () => {
  // Each road refuses the country before it reads, so its read is asked here.
  const READS: Record<string, () => Promise<unknown>> = {
    list: async () =>
      await legislationDb(
        async (tx) =>
          await buildListStatutesQuery(tx, {
            country: EU_ACT.country,
            query: {},
            limit: 10,
            cursor: null,
            asOf: sql`current_date`,
          }),
      ),
    namedWorks: async () =>
      await legislationDb(
        async (tx) =>
          await readNamedLegislationWorks(tx, {
            query: SHARED_NAME,
            country: EU_ACT.country,
          }),
      ),
    facets: async () =>
      (await readLegislationFacets(legislationDb, EU_ACT.country)).unwrap()
        .documentType,
    provisionVersions: async () =>
      await readLegislationProvisionVersions({
        documentIds: [EU_ACT.id],
        legislationDb,
        surface: "search",
      }),
    /** What answers while no finished list is stored. */
    sitemap: async () =>
      await legislationDb(
        async (tx) =>
          await statuteSitemapShardQuery({
            query: { country: EU_ACT.countrySegment },
            tx,
          }),
      ),
  };

  test.each(Object.entries(READS))("%s", async (_name, read) => {
    expect(await withEuLegislation("admitted", read)).not.toEqual([]);
    expect(await withEuLegislation("pending_public", read)).toEqual([]);
  });
});

describe("an answer that only says an act is held", () => {
  const citedProvisions = async (capability: PublicCountryCapability) =>
    await withEuLegislation(
      capability,
      async () => await roadsTo(EU_ACT).libraryProvisions.read(),
    );

  test("a closed act is not held, an open one names its articles", async () => {
    expect(await citedProvisions("admitted")).toMatchObject({
      type: "provisions",
    });
    expect(await citedProvisions("pending_public")).toEqual({
      type: "not_held",
    });
  });

  test.each([EU_ACT.title, EU_ACT.recentTitle, "2016/679"])(
    "a closed act named %p is refused with its country",
    async (citation) => {
      expect(
        await withEuLegislation(
          "pending_public",
          async () =>
            await resolveLawCitation({
              admission: admitLawRead({
                organizationId: mintAuthProviderId<"organization">(),
                publicLawEnabled: () => true,
              }).unwrap(),
              country: "EU",
              input: { citation, section: "1" },
            }),
        ),
      ).toEqual({ status: "country_unavailable" });
    },
  );

  // A skill's text is read for Czech and Slovak citations alone, so an EU act
  // it names is neither resolved nor stored with the skill.
  test.each(["admitted", "pending_public"] as const)(
    "a skill that names an EU act stores nothing of it while it is %s",
    async (capability) => {
      const body = `Check Article 1 of ${EU_ACT.title}, ${EU_ACT.citedEli}.`;
      const prepared = await withEuLegislation(
        capability,
        async () => await prepareSkillCitations(body, legislationDb),
      );
      expect(prepared.rows).toEqual([]);
    },
  );
});

describe("an open law that a closed act amends", () => {
  const PRINTED_TITLE = "Title the Czech publisher prints for the EU act";
  const czech = {
    sourceId: createSafeId<"legislationSource">(),
    eli: "https://example.test/eli/cz/sb/2020/1",
    // An address is looked up in the law's own language.
    language: "en",
  };
  const NO_LINK = '"amendingHref":null';
  const czechId = createSafeId<"legislationDocument">();

  test("prints what its own publisher prints, and links only to an open act", async () => {
    await db.insert(legislationSources).values({
      id: czech.sourceId,
      adapterKey: "cz-statute-roads",
      name: "Czech law",
    });
    await db.insert(legislationDocuments).values({
      ...czech,
      id: czechId,
      title: "An open Czech law",
      slug: "1-2020-sb",
      country: "CZE",
      documentType: "act",
      status: "current",
      versionValidFrom: "2020-01-01",
      fulltext: "Section 1. Text of the open law.",
    });
    await db.insert(legislationAmendmentSnapshots).values({
      ...czech,
      targetEli: czech.eli,
      observedAt: new Date("2026-01-01T00:00:00Z"),
      coverage: { type: "complete" },
      channelSnapshots: [],
    });
    await db.insert(legislationAmendments).values({
      sourceId: czech.sourceId,
      language: czech.language,
      targetEli: czech.eli,
      publisherId: "change-1",
      amendingEli: EU_ACT.eli,
      amendingTitle: PRINTED_TITLE,
      affectedAnchor: "par_1",
      changeKind: "changed",
      effectiveType: "date",
      effectiveDate: "2999-01-01",
    });
    const readLaw = async (capability: PublicCountryCapability) =>
      JSON.stringify(
        await withEuLegislation(
          capability,
          async () =>
            await readPublicLegislationHandler(czechId, legislationDb, "pages"),
        ),
      );

    const open = await readLaw("admitted");
    expect(open).toContain(PRINTED_TITLE);
    expect(open).toContain(EU_ACT.slug);
    expect(open).not.toContain(NO_LINK);

    const closed = await readLaw("pending_public");
    expect(closed).toContain(PRINTED_TITLE);
    expect(closed).toContain(NO_LINK);
    // Its publisher names the act's address as the one that changes the law.
    for (const word of EU_ACT_WORDS) {
      expect(closed).not.toContain(word);
    }
  });
});

describe("the list of roads", () => {
  test("names one for every public address of a statute", () => {
    expect(publicLegislationRoute.map(({ path }) => path).toSorted()).toEqual(
      Object.keys(ROAD_OF_ADDRESS).toSorted(),
    );
  });

  test("names one for every public MCP tool, or what keeps statutes out", () => {
    const publicReads = [
      ...listStaticMcpToolDefinitions("default"),
      ...listStaticMcpToolDefinitions("law"),
    ]
      .filter(
        ({ access, readClass }) => access === "read" && readClass !== "tenant",
      )
      .map(({ name }) => name);
    expect([...new Set(publicReads)].toSorted()).toEqual(
      [
        ...Object.keys(roadsTo(EU_ACT)).flatMap((name) =>
          name.startsWith("MCP ") ? [name.slice("MCP ".length)] : [],
        ),
        ...Object.keys(MCP_TOOLS_WITHOUT_STATUTES),
      ].toSorted(),
    );
  });

  test("resolve_law_citation refuses a country that is not open", async () => {
    const answer = await withEuLegislation(
      "pending_public",
      async () =>
        await mcpToolHandler(
          LEGAL_RESOLVE_TOOL_SET,
          "resolve_law_citation",
        )({
          args: {
            country: "EU",
            source: { type: "citation", citation: "2016/679" },
            section: "1",
          },
          context: asTestRaw<AuthorizedMcpRequestContext>({
            testDependencies: {
              admitLawRead: () =>
                admitLawRead({
                  organizationId: mintAuthProviderId<"organization">(),
                  publicLawEnabled: () => true,
                }),
            },
          }),
        }),
    );
    expect(answer).toMatchObject({ data: { status: "country_unavailable" } });
  });
});

test("no road shows the act once a test that opened its country is over", async () => {
  await withEuLegislation("admitted", async () => await Promise.resolve());
  await expectClosed();
});
