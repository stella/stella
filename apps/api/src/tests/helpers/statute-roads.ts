import { panic } from "better-result";
import { spyOn } from "bun:test";
import { sql } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";

import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
} from "@stll/api-contract/search";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { projectionDigest } from "@stll/legal-ast/projection-digest";
import type { AdmittedProvisionJurisdiction } from "@stll/legal-atlas/provision-citation-profile";
import { sha256Hex } from "@stll/sha256/bun";
import { encodeCompactUuid } from "@stll/uuid-codec";

import {
  caseLawDecisions,
  caseLawProvisionCitations,
  caseLawSources,
  legislationDocuments,
  legislationFacetCounts,
  legislationFacetRefreshes,
  legislationSearchDocuments,
  legislationSources,
  legislationWorkIdentifiers,
  legislationWorkNames,
  statuteSitemapShards,
} from "@/api/db/schema";
import { readDecisionReaderSource } from "@/api/handlers/case-law/decisions/reader";
import type { ReaderSourceOptions } from "@/api/handlers/case-law/decisions/reader";
import { listDecisionProvisionsHandler } from "@/api/handlers/case-law/provisions/list-for-decision";
import {
  attachDecisionProvisionPreviews,
  readDecisionDate,
} from "@/api/handlers/case-law/provisions/previews-for-decision";
import { buildActiveStatuteSection } from "@/api/handlers/chat/chat-prompt";
import { resolveAnnotationTarget } from "@/api/handlers/legal-reader/annotations/document-blocks";
import * as lawCitations from "@/api/handlers/legal-resolve/law";
import { readStatuteByEliHandler } from "@/api/handlers/legislation/by-eli";
import { readStatuteBySlugHandler } from "@/api/handlers/legislation/by-slug";
import { readLegislationFacetsHandler } from "@/api/handlers/legislation/facets";
import {
  createCorpusStatuteRead,
  readPublicLegislationHandler,
} from "@/api/handlers/legislation/get";
import { listStatutesHandler } from "@/api/handlers/legislation/list";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import { readProvisionPreviewHandler } from "@/api/handlers/legislation/provision-preview";
import { resolveStatutesHandler } from "@/api/handlers/legislation/resolve";
import {
  createCorpusStatuteSearch,
  searchLegislationHandler,
} from "@/api/handlers/legislation/search";
import { readLegislationShelf } from "@/api/handlers/legislation/shelf";
import {
  listStatuteSitemapShardsHandler,
  listStatuteSitemapStatutesHandler,
} from "@/api/handlers/legislation/sitemap";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { prepareSkillCitationBatch } from "@/api/lib/agent-skills/citations";
import {
  readReviewWordings,
  readSkillLawChanges,
} from "@/api/lib/agent-skills/law-history";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import { fitPromptParts } from "@/api/lib/chat/prompt-parts";
import { resolveMatterLinkProvisions } from "@/api/lib/legal-search/legislation-matter-link-provisions";
import { legislationNameMatchKey } from "@/api/lib/legal-search/legislation-work-names";
import { STATUTE_SITEMAP_BODY_FORMAT } from "@/api/lib/legal-search/statute-sitemap-shard-sql";
import type {
  LegislationPublicReadDb,
  LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { actProvisionsReaderFor } from "@/api/lib/library/act-provisions";
import { readCorpusActLinks } from "@/api/lib/library/corpus-act-links";
import { heldLawReaderFor } from "@/api/lib/library/held-laws";
import * as lawReader from "@/api/lib/public-law-read-db";
import {
  PROVISION_LINK_STATUS_COLUMN_GRANTS_BY_RELATION,
  publicLawColumnPairs,
} from "@/api/lib/public-law-relations";
import { encodeCompatId } from "@/api/mcp/compat-ids";
import { LAW_COMPAT_TOOL_SET } from "@/api/mcp/compat-law-tools";
import { DECISION_READER_TOOL_SET } from "@/api/mcp/decision-reader-tools";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  legislationMcpContext,
  SIMPLE_SEARCH_DEPENDENCIES,
} from "@/api/tests/helpers/legislation-mcp-context";
import { EU_SOURCE_DESCRIPTOR } from "@/api/tests/helpers/legislation-test-db";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withPublicLawReaderRole } from "@/api/tests/pglite-test-db";

/**
 * Every road a stored statute leaves the server by, in one list.
 *
 * A road says what its answer holds of the act while the act may be shown, so
 * a test can close the act in any way and see every road fall silent, and a
 * road that reads nothing cannot pass for a closed one. `mcpRoads` and the chat
 * and mark roads answer a model, `memberRoads` a signed-in person; the public
 * addresses answer both over one entry, which the HTTP test holds.
 */
export type StatuteRoad = {
  /** What of the act this road's answer holds while it is open. */
  holds: string;
  read: () => Promise<unknown>;
};

export type RoadDbs = {
  caseLawDb: CaseLawPublicReadDb;
  legislationDb: LegislationReadDb;
  /** The act the roads ask for. */
  act?: RoadAct;
  /** The provision the roads that ask for one ask for. */
  anchor?: string;
};

type RoadAct = {
  country: "EU" | "CZE" | "SVK";
  /** The country as a reader's address spells it. */
  countrySegment: string;
  sourceId: SafeId<"legislationSource">;
  id: SafeId<"legislationDocument">;
  recentId: SafeId<"legislationDocument">;
  eli: string;
  recentEli: string;
  /** The address a citation of the act is written with. */
  citedEli: string;
  /** The number it is cited by. */
  number: string;
  title: string;
  recentTitle: string;
  slug: string;
  recentSlug: string;
  documentType: string;
  anchor: string;
  validFrom: string;
  sitemapDay: string;
  text: string;
  /** A word of the text a search finds it by. */
  term: string;
};

/** The act every road is asked for, and a second work that opened this week. */
export const EU_ACT = {
  country: "EU",
  countrySegment: "eu",
  sourceId: createSafeId<"legislationSource">(),
  id: createSafeId<"legislationDocument">(),
  recentId: createSafeId<"legislationDocument">(),
  eli: "http://publications.europa.eu/resource/cellar/statute-roads",
  recentEli:
    "http://publications.europa.eu/resource/cellar/statute-roads-recent",
  citedEli: "http://data.europa.eu/eli/reg/2016/679/oj",
  number: "2016/679",
  title: "Regulation (EU) 2016/679",
  recentTitle: "Regulation that opened recently",
  slug: "regulation-2016-679",
  recentSlug: "regulation-recent",
  documentType: "regulation",
  anchor: "art_1",
  validFrom: "2016-05-04",
  sitemapDay: "2026-03-04",
  text: "A zebrafish is an animal kept under this Regulation.",
  term: "zebrafish",
} as const satisfies RoadAct;

/**
 * An act of an open country that stands beside it: the same words find both,
 * and the act whose country is closed ranks first.
 */
export const OPEN_ACT = {
  country: "CZE",
  countrySegment: "cze",
  sourceId: createSafeId<"legislationSource">(),
  id: createSafeId<"legislationDocument">(),
  recentId: createSafeId<"legislationDocument">(),
  eli: "https://example.test/eli/cz/sb/2016/70",
  recentEli: "https://example.test/eli/cz/sb/2026/71",
  citedEli: "https://www.e-sbirka.cz/eli/cz/sb/2016/70",
  number: "70/2016 Sb.",
  title: "70/2016 Sb., an open act",
  recentTitle: "71/2026 Sb., an open act that opened recently",
  slug: "70-2016-sb",
  recentSlug: "71-2026-sb",
  documentType: "act",
  anchor: "par_1",
  validFrom: "2016-05-05",
  sitemapDay: "2026-03-05",
  text: "Whoever keeps a zebrafish registers the animal with the office.",
  term: "zebrafish",
} as const satisfies RoadAct;

/** An act of the second open country, for what only one country could show. */
export const SLOVAK_ACT = {
  ...OPEN_ACT,
  country: "SVK",
  countrySegment: "svk",
  sourceId: createSafeId<"legislationSource">(),
  id: createSafeId<"legislationDocument">(),
  recentId: createSafeId<"legislationDocument">(),
  eli: "https://example.test/eli/sk/zz/2016/90",
  recentEli: "https://example.test/eli/sk/zz/2026/91",
  citedEli: "https://www.slov-lex.sk/eli/sk/zz/2016/90",
  number: "90/2016 Z. z.",
  title: "90/2016 Z. z., an open act",
  recentTitle: "91/2026 Z. z., an open act that opened recently",
  slug: "90-2016-zz",
  recentSlug: "91-2026-zz",
  sitemapDay: "2026-03-06",
} as const satisfies RoadAct;

/** What an answer that names other things than the act may not hold of it. */
export const EU_ACT_WORDS = [
  EU_ACT.id,
  EU_ACT.recentId,
  // A statute without a slug of its own is addressed by its short id.
  encodeCompactUuid(EU_ACT.id).unwrap(),
  encodeCompactUuid(EU_ACT.recentId).unwrap(),
  EU_ACT.slug,
  EU_ACT.recentSlug,
  EU_ACT.title,
  EU_ACT.recentTitle,
  EU_ACT.text,
  EU_ACT.sitemapDay,
] as const;

const CITED_ARTICLE = "Article 1 of the cited act";
const CITED_SECTION = "Section 1 of the other act";
const CITING_TEXT = `${CITED_ARTICLE} and ${CITED_SECTION}`;
const CITATION_IDS = {
  EU: createSafeId<"caseLawProvisionCitation">(),
  CZE: createSafeId<"caseLawProvisionCitation">(),
};
const decisionSourceId = createSafeId<"caseLawSource">();
const CITING_DECISION_ID = createSafeId<"caseLawDecision">();

const AST_FRAME = {
  version: 1,
  source: { system: "test", documentId: "", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
} satisfies Omit<DocumentAst, "blocks">;

/** The text both works of an act are stored with. */
export const actAst = ({ anchor, text }: RoadAct) =>
  ({
    ...AST_FRAME,
    blocks: [
      {
        id: "art_1",
        anchorId: anchor,
        type: "heading",
        level: 2,
        inlines: [{ type: "text", text: "Article 1" }],
        plainText: "Article 1",
      },
      {
        id: "001.001",
        anchorId: "001.001",
        type: "paragraph",
        inlines: [{ type: "text", text }],
        plainText: text,
      },
    ],
  }) satisfies DocumentAst;

/** A decision that quotes the first provision of both acts. */
const insertCitingDecision = async (db: PgliteDatabase) => {
  await db.execute(
    sql`INSERT INTO case_law_provision_extraction_scopes (country, language, status, generation) VALUES ('CZE', 'cs', 'active', 1)`,
  );
  await db.execute(
    sql`INSERT INTO case_law_provision_extraction_revisions_registry (revision, jurisdiction, engine_input_digest, profile_digest, projection_revision) VALUES (1, 'CZE', ${"1".repeat(64)}, ${"2".repeat(64)}, 1)`,
  );
  await db.execute(
    sql`INSERT INTO case_law_provision_extraction_revisions (jurisdiction, desired_revision, min_current_revision) VALUES ('CZE', 1, 1)`,
  );
  for (const { relation, column } of publicLawColumnPairs(
    PROVISION_LINK_STATUS_COLUMN_GRANTS_BY_RELATION,
  )) {
    await db.execute(
      // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- the reader's migrated provision link status columns
      sql`GRANT SELECT (${sql.identifier(column)}) ON TABLE ${sql.identifier(relation)} TO stella_public_law_reader`,
    );
  }
  await db.execute(
    sql.raw(
      "GRANT EXECUTE ON FUNCTION case_law_provision_extraction_in_scope(varchar, varchar), case_law_provision_extraction_input_digest(text, date, text, text, boolean) TO stella_public_law_reader",
    ),
  );
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: decisionSourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS,
      descriptor: {
        license: "public-domain",
        attribution: null,
        allowsRedistribution: true,
        allowsDerivedAi: true,
      },
    }),
  );
  const decisionAst = {
    ...AST_FRAME,
    blocks: [
      {
        id: "citing",
        anchorId: "citing",
        type: "paragraph",
        inlines: [{ type: "text", text: CITING_TEXT }],
        plainText: CITING_TEXT,
      },
    ],
  } satisfies DocumentAst;
  await db.insert(caseLawDecisions).values({
    id: CITING_DECISION_ID,
    sourceId: decisionSourceId,
    caseNumber: "40 Cdo 1/2020",
    court: "Court",
    country: "CZE",
    language: "cs",
    decisionDate: "2020-01-01",
    documentAst: decisionAst,
    contentHash: "c".repeat(64),
    corpusMirrorStatus: "settled",
  });
  const citation = {
    decisionId: CITING_DECISION_ID,
    section: 1,
    sentenceText: CITING_TEXT,
    confidence: 1,
    spanRole: "printed",
    printPieceId: "citing",
  } as const;
  const at = (printed: string) => {
    const spanStart = CITING_TEXT.indexOf(printed);
    const spanEnd = spanStart + printed.length;
    return {
      spanStart,
      spanEnd,
      printStart: spanStart,
      printEnd: spanEnd,
      printText: printed,
    };
  };
  await db.insert(caseLawProvisionCitations).values([
    {
      ...citation,
      ...at(CITED_ARTICLE),
      id: CITATION_IDS.EU,
      jurisdiction: "EU",
      workIdentifier: "32016R0679",
      euWorkNumber: 679,
      euWorkYear: 2016,
      workCollection: "EUR-Lex",
      workEli: EU_ACT.eli,
      unit: "article",
      anchor: EU_ACT.anchor,
    },
    {
      ...citation,
      ...at(CITED_SECTION),
      id: CITATION_IDS.CZE,
      jurisdiction: "CZE",
      workIdentifier: "70/2016",
      workNumber: 70,
      workYear: 2016,
      workCollection: "Sb.",
      workEli: OPEN_ACT.eli,
      unit: "section",
      anchor: OPEN_ACT.anchor,
    },
  ]);
  await db.execute(
    sql`UPDATE case_law_provision_extractions SET generation = generation + 1, outcome = 'extracted_with_rows', row_count = 2, rows_digest = ${"b".repeat(64)}, published_projection_digest = decode(${await projectionDigest(decisionAst)}, 'hex'), published_revision = 1, published_jurisdiction = 'CZE', published_input_digest = desired_input_digest, published_at = now(), due_at = NULL WHERE decision_id = ${CITING_DECISION_ID}`,
  );
};

/** Both acts carry it, and a search for it pins the acts that do. */
export const SHARED_NAME = "Act on keeping aquarium animals";

const insertAct = async (db: PgliteDatabase, act: RoadAct) => {
  await db.insert(legislationSources).values({
    id: act.sourceId,
    adapterKey: `statute-roads-${act.countrySegment}`,
    name: `Statute roads ${act.country}`,
    descriptor: EU_SOURCE_DESCRIPTOR,
  });
  const version = {
    id: act.id,
    sourceId: act.sourceId,
    eli: act.eli,
    title: act.title,
    slug: act.slug,
    country: act.country,
    language: "en",
    documentType: act.documentType,
    status: "current",
    expressionKind: "consolidation",
    windowDisposition: "effective",
    versionValidFrom: act.validFrom,
    fulltext: `1. ${act.text}`,
    documentAst: actAst(act),
    sourceUrl: act.citedEli,
  } as const;
  await db.insert(legislationDocuments).values([
    version,
    {
      ...version,
      id: act.recentId,
      eli: act.recentEli,
      title: act.recentTitle,
      slug: act.recentSlug,
      // The shelf lists what opened within days of today.
      versionValidFrom: sql`current_date - 2`,
    },
  ]);
  await db.insert(legislationWorkIdentifiers).values({
    sourceId: act.sourceId,
    eli: act.eli,
    identifier: act.citedEli,
  });
  // The EU act holds the word more often, so a search ranks it first.
  const searchableText =
    act === EU_ACT ? `${act.text} ${act.term} ${act.term}` : act.text;
  await db.insert(legislationSearchDocuments).values({
    documentId: act.id,
    searchableText,
    language: "en",
    regconfig: "simple",
    tsv: sql`to_tsvector('simple', ${searchableText})`,
  });
  await db.insert(legislationWorkNames).values({
    documentId: act.id,
    country: act.country,
    officialTitle: SHARED_NAME,
    matchKey: legislationNameMatchKey(SHARED_NAME),
  });
  await db.insert(statuteSitemapShards).values({
    bucket: "all",
    country: act.country,
    lastmod: act.sitemapDay,
    total: 2,
    // The finished list an hourly refresh leaves, and serves from.
    body: JSON.stringify([
      { country: act.country, slug: act.slug, lastmod: act.sitemapDay },
    ]),
    bodyFormat: STATUTE_SITEMAP_BODY_FORMAT,
    renderedAt: sql`now()`,
  });
  await db.insert(legislationFacetCounts).values({
    country: act.country,
    sourceId: act.sourceId,
    documentType: act.documentType,
    works: 2,
  });
};

/**
 * Stores the acts, the counts an hourly refresh leaves of them, and a decision
 * that cites both. Without an act the database is one that never held it.
 */
export const insertRoadActs = async (
  db: PgliteDatabase,
  acts: readonly RoadAct[] = [EU_ACT, OPEN_ACT],
) => {
  for (const act of acts) {
    // db-await-in-loop: two rows of a fixture, in order
    await insertAct(db, act);
  }
  await db
    .insert(legislationFacetRefreshes)
    .values({ refreshedAt: new Date() });
  await insertCitingDecision(db);
};

/**
 * Gives the process's own public reader the test database, for the entries
 * that take no database: what their caller cannot hand them they open here.
 */
export const servePublicLawFrom = (current: () => PgliteDatabase) =>
  spyOn(lawReader, "publicLawReadDb").mockImplementation(
    asTestRaw<typeof lawReader.publicLawReadDb>(
      async (read: Parameters<typeof lawReader.publicLawReadDb>[0]) =>
        await withPublicLawReaderRole(
          current(),
          async (tx) => await read(asTestRaw<Parameters<typeof read>[0]>(tx)),
        ),
    ),
  );

/** The public case-law reader over the test database, in its own role. */
export const roadCaseLawDb = (db: PgliteDatabase): CaseLawPublicReadDb => {
  const readCases = async <T>(
    read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
    );
  return Object.assign(readCases, caseLawPublicReadDb);
};

const mcpContext = ({ caseLawDb, legislationDb }: RoadDbs) => {
  const context = legislationMcpContext(legislationDb);
  return asTestRaw<AuthorizedMcpRequestContext>({
    ...context,
    scopedDb: async () => undefined,
    testDependencies: {
      ...context.testDependencies,
      searchDecisionsHandler: async () => ({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        hits: [],
        nextCursor: null,
      }),
      readDecisionReaderSource: async (options: ReaderSourceOptions) =>
        await readDecisionReaderSource({
          ...options,
          caseLawDb,
          legislationDb,
        }),
    },
  });
};

/** Search and everything that answers from it: open to an admitted country only. */
const searchRoads = ({ act = EU_ACT, caseLawDb, legislationDb }: RoadDbs) =>
  ({
    search: {
      holds: act.eli,
      read: async () =>
        await searchLegislationHandler(
          { query: act.term, jurisdiction: act.country, limit: 10 },
          legislationDb,
          "unobserved",
          SIMPLE_SEARCH_DEPENDENCIES,
        ),
    },
    /** No country named: every open one is searched. */
    searchAnyCountry: {
      holds: act.eli,
      read: async () =>
        await searchLegislationHandler(
          { query: act.term, limit: 10 },
          legislationDb,
          "unobserved",
          SIMPLE_SEARCH_DEPENDENCIES,
        ),
    },
    searchByName: {
      holds: act.eli,
      read: async () =>
        await searchLegislationHandler(
          { query: SHARED_NAME, limit: 10 },
          legislationDb,
          "unobserved",
          SIMPLE_SEARCH_DEPENDENCIES,
        ),
    },
    list: {
      holds: act.title,
      read: async () =>
        await listStatutesHandler({ country: act.country }, legislationDb),
    },
    facets: {
      holds: `"${act.documentType}"`,
      read: async () =>
        await readLegislationFacetsHandler(
          { country: act.country },
          legislationDb,
        ),
    },
    shelf: {
      holds: act.recentTitle,
      // The handler remembers its answer for minutes, so its read is asked.
      read: async () =>
        await readLegislationShelf({ country: act.country, legislationDb }),
    },
    citationResolver: {
      holds: act.title,
      read: async () =>
        await resolveStatutesHandler(
          {
            works: [EU_ACT, OPEN_ACT].map(({ country, eli }) => ({
              country,
              eli,
              asOf: "2020-01-01",
            })),
          },
          legislationDb,
        ),
    },
    chat: {
      holds: act.text,
      read: async () => {
        const sections = await buildActiveStatuteSection({
          activeStatute: { documentId: act.id },
          legislationDb: asTestRaw<LegislationPublicReadDb>(legislationDb),
          organizationId: undefined,
          safeDb: asTestRaw({}),
          userId: undefined,
        });
        return fitPromptParts({
          maxChars: 20_000,
          parts: sections.unwrap(),
          separator: "\n",
        });
      },
    },
    // What an agent reads and writes marks by; a person's page keeps its own.
    agentAnnotations: {
      holds: act.text,
      read: async () => {
        const access = await resolveAnnotationTarget(
          { targetId: act.id, targetType: "statute" },
          {
            caseLawDb,
            legislationDb: asTestRaw<LegislationPublicReadDb>(legislationDb),
          },
        );
        return access.status === "available"
          ? await access.readTextPieces()
          : access;
      },
    },
  }) as const satisfies Record<string, StatuteRoad>;

/** Every public MCP tool that answers with a statute, by its registered name. */
const mcpRoads = ({
  act = EU_ACT,
  anchor = act.anchor,
  caseLawDb,
  legislationDb,
}: RoadDbs) =>
  ({
    search_legislation: {
      holds: act.eli,
      read: async () =>
        await mcpToolHandler(
          LEGISLATION_TOOL_SET,
          "search_legislation",
        )({
          args: { country: act.country, query: act.term },
          context: mcpContext({ caseLawDb, legislationDb }),
        }),
    },
    read_statute: {
      holds: act.text,
      read: async () =>
        await mcpToolHandler(
          LEGISLATION_TOOL_SET,
          "read_statute",
        )({
          args: { eli: act.eli },
          context: mcpContext({ caseLawDb, legislationDb }),
        }),
    },
    read_statute_provisions: {
      holds: act.text,
      read: async () =>
        await mcpToolHandler(
          LEGISLATION_TOOL_SET,
          "read_statute_provisions",
        )({
          args: { items: [{ eli: act.eli, anchor }] },
          context: mcpContext({ caseLawDb, legislationDb }),
        }),
    },
    read_provision_history: {
      holds: act.text,
      read: async () =>
        await mcpToolHandler(
          LEGISLATION_TOOL_SET,
          "read_provision_history",
        )({
          args: { eli: act.eli, anchor },
          context: mcpContext({ caseLawDb, legislationDb }),
        }),
    },
    search: {
      holds: act.eli,
      read: async () =>
        await mcpToolHandler(
          LAW_COMPAT_TOOL_SET,
          "search",
        )({
          args: { query: act.term },
          context: mcpContext({ caseLawDb, legislationDb }),
        }),
    },
    fetch: {
      holds: act.text,
      read: async () =>
        await mcpToolHandler(
          LAW_COMPAT_TOOL_SET,
          "fetch",
        )({
          args: { id: encodeCompatId({ kind: "statute", eli: act.eli }) },
          context: mcpContext({ caseLawDb, legislationDb }),
        }),
    },
    preview_cited_provision: {
      holds: act.text,
      read: async () =>
        await mcpToolHandler(
          DECISION_READER_TOOL_SET,
          "preview_cited_provision",
        )({
          args: {
            provision: { document_id: act.id, anchor },
          },
          context: mcpContext({ caseLawDb, legislationDb }),
        }),
    },
    read_case_law_decision_blocks: {
      holds: act.id,
      // The statutes a decision cites come on the last of its pages.
      read: async () => {
        const pages: unknown[] = [];
        let cursor: string | undefined;
        do {
          // db-await-in-loop: each page's cursor comes from the page before it
          const page = await mcpToolHandler(
            DECISION_READER_TOOL_SET,
            "read_case_law_decision_blocks",
          )({
            args: {
              decision_id: CITING_DECISION_ID,
              ...(cursor === undefined ? {} : { cursor }),
            },
            context: mcpContext({ caseLawDb, legislationDb }),
          });
          pages.push(page);
          cursor = /"nextCursor":"([^"]+)"/u.exec(JSON.stringify(page))?.[1];
        } while (cursor !== undefined);
        return pages;
      },
    },
  }) as const satisfies Record<string, StatuteRoad>;

/** The act's own pages: open once the pages are. */
const pageRoads = ({
  act = EU_ACT,
  anchor = act.anchor,
  caseLawDb,
  legislationDb,
}: RoadDbs) =>
  ({
    byId: {
      holds: act.text,
      read: async () =>
        await readPublicLegislationHandler(act.id, legislationDb, "pages"),
    },
    bySlug: {
      holds: act.text,
      read: async () =>
        await readStatuteBySlugHandler({
          legislationDb,
          params: { slug: act.slug },
          query: { country: act.countrySegment, window: "whole" },
        }),
    },
    byEli: {
      holds: act.text,
      read: async () =>
        await readStatuteByEliHandler({ eli: act.eli }, legislationDb),
    },
    /** An address the act is also known by. */
    byOtherAddress: {
      holds: act.text,
      read: async () =>
        await readStatuteByEliHandler({ eli: act.citedEli }, legislationDb),
    },
    /** The page that compares two versions reads the list and both of them. */
    comparison: {
      holds: act.text,
      read: async () =>
        await Promise.all([
          listStatuteVersionsHandler({
            documentId: act.id,
            query: {},
            legislationDb,
            surface: "pages",
          }),
          ...[act.id, act.recentId].map(
            async (id) =>
              await readPublicLegislationHandler(id, legislationDb, "pages"),
          ),
        ]),
    },
    versions: {
      holds: act.title,
      read: async () =>
        await listStatuteVersionsHandler({
          documentId: act.id,
          query: {},
          legislationDb,
          surface: "pages",
        }),
    },
    provisionHistory: {
      holds: act.text,
      read: async () =>
        await readProvisionHistoryHandler({
          documentId: act.id,
          anchor,
          query: {},
          legislationDb,
          surface: "pages",
        }),
    },
    provisionPreview: {
      holds: act.text,
      read: async () =>
        await readProvisionPreviewHandler({
          asOf: null,
          citedAnchor: undefined,
          documentId: act.id,
          anchor,
          legislationDb,
        }),
    },
    /** A decision's page shows a person the article it cites. */
    citedProvisionsOfDecision: {
      holds: act.text,
      read: async () => {
        const cited = await withRedistributableSubject(
          caseLawDb,
          "pages",
          { kind: "id", id: CITING_DECISION_ID },
          async (subject) => ({
            page: await listDecisionProvisionsHandler({ subject, query: {} }),
            decisionDate: await readDecisionDate(subject),
          }),
        );
        if (cited === null || !("items" in cited.page)) {
          return panic("The citing decision lists no provisions");
        }
        return await attachDecisionProvisionPreviews({
          page: cited.page,
          decisionDate: cited.decisionDate,
          legislationDb,
          surface: "pages",
        });
      },
    },
    sitemapIndex: {
      holds: act.sitemapDay,
      read: async () => await listStatuteSitemapShardsHandler(legislationDb),
    },
    sitemap: {
      holds: act.slug,
      read: async () =>
        await listStatuteSitemapStatutesHandler(
          { country: act.country, bucket: "all" },
          legislationDb,
          {
            admitLiveRead: async (read) => await read(),
          },
        ),
    },
  }) as const satisfies Record<string, StatuteRoad>;

/**
 * What names the act and leads to its page: open once the page is. A matter's
 * document, a library book and its report carry these, and a model may read
 * them, so they hold nothing of the act's own wording.
 */
const linkRoads = ({ act = EU_ACT, caseLawDb, legislationDb }: RoadDbs) =>
  ({
    citedActLink: {
      holds: act.id,
      read: async () => [
        ...(
          await readCorpusActLinks(
            [EU_ACT, OPEN_ACT].map(({ citedEli }) => ({
              eli: citedEli,
              citedOn: "2020-01-01",
            })),
            legislationDb,
          )
        ).values(),
      ],
    },
    libraryReaderAddress: {
      holds: act.eli,
      read: async () => {
        const held = await heldLawReaderFor(
          legislationDb,
          caseLawDb,
        )([
          {
            type: "reader_act",
            route: { country: act.countrySegment, slug: act.slug },
          },
        ]);
        return [...held.unwrap().values()];
      },
    },
  }) as const satisfies Record<string, StatuteRoad>;

/** What a signed-in person, or a job on their behalf, reads of the act. */
const memberRoads = ({
  act = EU_ACT,
  anchor = act.anchor,
  legislationDb,
}: RoadDbs) =>
  ({
    /** The signed-in entries read through the public reader, as it stands. */
    memberRead: {
      holds: act.text,
      read: async () => {
        const entry = createCorpusStatuteRead(
          async (id, _db, surface, options) =>
            await readPublicLegislationHandler(
              id,
              legislationDb,
              surface,
              options,
            ),
        );
        return await entry.handler(
          createTestHandlerContext<Parameters<typeof entry.handler>[0]>({
            audit: NO_AUDIT,
            safeDb: NO_DB,
            scopedDb: NO_DB,
            params: { documentId: act.id },
            request: new Request("http://localhost/v1/legislation/corpus/act"),
            route: "/v1/legislation/corpus/:documentId",
          }),
        );
      },
    },
    memberSearch: {
      holds: act.eli,
      read: async () => {
        const entry = createCorpusStatuteSearch(
          async (body, _db, observer) =>
            await searchLegislationHandler(
              body,
              legislationDb,
              observer,
              SIMPLE_SEARCH_DEPENDENCIES,
            ),
        );
        return await entry.handler(
          createTestHandlerContext<Parameters<typeof entry.handler>[0]>({
            audit: NO_AUDIT,
            safeDb: NO_DB,
            scopedDb: NO_DB,
            body: { query: act.term, limit: 10 },
            request: new Request(
              "http://localhost/v1/legislation/corpus/search",
              {
                method: "POST",
              },
            ),
            route: "/v1/legislation/corpus/search",
          }),
        );
      },
    },
    matterLink: {
      holds: act.id,
      read: async () =>
        await resolveMatterLinkProvisions({
          items: [
            {
              statuteId: act.eli,
              provisionId: anchor,
              version: act.validFrom,
              jurisdiction: act.country,
            },
          ],
          legislationDb,
        }),
    },
    libraryProvisions: {
      holds: `"${act.anchor}"`,
      read: async () => {
        const provisions = (
          await actProvisionsReaderFor(legislationDb)({
            eli: act.eli,
            // No citation grammar reads EU acts yet, so the type leaves the
            // EU out; the read itself is asked all the same.
            jurisdiction: asTestRaw<AdmittedProvisionJurisdiction>(act.country),
            citedOn: "2020-01-01",
          })
        ).unwrap();
        return provisions.type === "provisions"
          ? { ...provisions, asked: provisions.absenceOf(anchor) }
          : provisions;
      },
    },
    skillReview: {
      holds: act.text,
      read: async () =>
        await readReviewWordings(
          [{ documentId: act.id, anchor }],
          legislationDb,
        ),
    },
    skillCitation: {
      holds: act.id,
      read: async () => {
        // No citation grammar reads EU acts yet, so the citation is given; the
        // save of a skill does the rest as it is. The body is read before the
        // first await, so no other road meets the stand-in.
        const located = spyOn(
          lawCitations,
          "locateLawCitations",
        ).mockReturnValue([
          {
            start: 0,
            target: {
              // The same type leaves the EU out.
              country: asTestRaw<AdmittedProvisionJurisdiction>(act.country),
              asOf: "2026-01-01",
              eli: act.citedEli,
              anchor,
              provision: anchor,
            },
          },
        ]);
        const prepared = prepareSkillCitationBatch(["cited"], legislationDb);
        located.mockRestore();
        return await prepared;
      },
    },
    skillLawWatch: {
      holds: act.text,
      read: async () =>
        (
          await readSkillLawChanges(
            {
              documentId: act.id,
              anchor,
              kind: "undated",
              appliedVersion: null,
              snapshotText: "Other words.",
              snapshotHash: sha256Hex("Other words."),
            },
            legislationDb,
          )
        ).unwrap(),
    },
  }) as const satisfies Record<string, StatuteRoad>;

export type StatuteRoadName =
  | keyof ReturnType<typeof searchRoads>
  | `MCP ${keyof ReturnType<typeof mcpRoads>}`
  | keyof ReturnType<typeof pageRoads>
  | keyof ReturnType<typeof linkRoads>
  | keyof ReturnType<typeof memberRoads>;

/** Every road by one name; each group stays apart for the surface it serves. */
export const statuteRoads = (dbs: RoadDbs) => ({
  ...searchRoads(dbs),
  ...Object.fromEntries(
    Object.entries(mcpRoads(dbs)).map(([name, road]) => [`MCP ${name}`, road]),
  ),
  ...pageRoads(dbs),
  ...linkRoads(dbs),
  ...memberRoads(dbs),
});
