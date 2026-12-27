import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { parseCaseLawReadingLanguages } from "@stll/api-contract/case-law-reading-languages";
import { DEFAULT_SEARCH_EXCERPT } from "@stll/api-contract/search";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { createTestClock } from "@stll/test-kit";

import { databaseRelations } from "@/api/db/database-relations";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCourtWeights,
  caseLawDecisionAliases,
  caseLawDecisions,
  type caseLawResearchAnswers,
  caseLawSearchDocuments,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { resolveAnalysisInput } from "@/api/handlers/case-law/analysis/analysis-input";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  readDecisionTextPage,
  readPassageSourcePointers,
} from "@/api/handlers/case-law/decisions/citation-passages";
import { readDecisionHandler } from "@/api/handlers/case-law/decisions/get";
import { readGatedDecisionWithDocument } from "@/api/handlers/case-law/decisions/get-deferred-document";
import {
  createLatestDecisionsShelves,
  readLatestDecisionsByCourt,
} from "@/api/handlers/case-law/decisions/latest";
import { lookupDecisionsByIdentity } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import {
  CASE_LAW_ANSWER_PARTS_NOT_DUE,
  caseLawSearchPlan,
  createCaseLawSearchAnswers,
  isCacheableCaseLawSearch,
  readCaseLawSearchHits,
  searchCorpusIndexDecisions,
} from "@/api/handlers/case-law/decisions/search";
import { readDecisionSummary } from "@/api/handlers/case-law/decisions/summary/get";
import {
  citingDecisionConditions,
  citingDecisionsPageQuery,
  citingJurisdictionScope,
  listCitingDecisionsBodySchema,
} from "@/api/handlers/case-law/provisions/citing-decisions";
import { listDecisionProvisionsHandler } from "@/api/handlers/case-law/provisions/list-for-decision";
import { readResearchAnswers } from "@/api/handlers/case-law/research/answers-lookup";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import type { DocumentRemoval } from "@/api/handlers/case-law/withdraw-document";
import { buildActiveDecisionSection } from "@/api/handlers/chat/chat-prompt";
import type { IncomingActiveDecision } from "@/api/handlers/chat/chat-schema";
import { resolveAnnotationTarget } from "@/api/handlers/legal-reader/annotations/document-blocks";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { loadDecisionBlocks } from "@/api/lib/case-law/court-paragraph-numbers";
import { publicDecisionRowColumns } from "@/api/lib/case-law/decision-row-columns";
import { readDecisionTextStates } from "@/api/lib/case-law/decision-text-availability";
import { readMatterLinkDecisions } from "@/api/lib/case-law/matter-link-decisions";
import { readProvisionCitingSentences } from "@/api/lib/case-law/provision-filter";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import {
  readResearchDecision,
  resolveDecisionText,
} from "@/api/lib/case-law/research-answer-runner";
import { buildAnswerJustification } from "@/api/lib/case-law/research-answers";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { executedRows } from "@/api/lib/db/executed-rows";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexReadTarget } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusIndexProviderHits,
  rankCorpusIndexProviderCandidates,
} from "@/api/lib/legal-search/corpus-index-provider";
import {
  readCaseLawPassagePointersTx,
  readCorpusPassages,
} from "@/api/lib/legal-search/corpus-passage-reader";
import { DEFAULT_SEARCH_SORT } from "@/api/lib/legal-search/corpus-search-order";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import {
  packedAddresses,
  selectCorpusTombstones,
} from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { createFtsConfigCache } from "@/api/lib/legal-search/fts-config";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import {
  providerSearchPlan,
  readProviderSearchHits,
} from "@/api/lib/legal-search/pg-fts-legal-provider";
import { HIGHLIGHT_START, HIGHLIGHT_STOP } from "@/api/lib/search/highlight";
import {
  buildCaseLawDecisionPreviewQuery,
  readSearchPreview,
} from "@/api/lib/search/preview";
import { isRecord } from "@/api/lib/type-guards";
import { STELLA_TOOL_SET } from "@/api/mcp/stella-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { installFakeCorpusEngine } from "@/api/tests/helpers/fake-corpus-engine";
import { heldProjection } from "@/api/tests/helpers/held-corpus-projection";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { wholeSections } from "@/api/tests/helpers/whole-prompt";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import {
  DECISION_TEXT_BOUNDED_DELAYS,
  DECISION_TEXT_STATES,
} from "./decision-text-surfaces";
import type {
  ProbedDecisionTextSurfaceKey,
  TakenBackDecisionTextState,
} from "./decision-text-surfaces";

/**
 * Every fenced surface in `DECISION_TEXT_SURFACES`, asked for a decision in
 * each state of `DECISION_TEXT_STATES`, against the result written there.
 * While the text is shown each probe returns the passage (or the publisher's
 * headnote), so a probe that reads nothing cannot pass.
 */

const PASSAGE = "Synthetic holding about a countersigned delivery note.";
/**
 * The passage's words, which a served passage holds however it is cut (a
 * search headline drops the final stop) and no query or answer echoes.
 */
const PASSAGE_WORDS = "holding about a countersigned delivery note";
const HEADNOTE = "Synthetic headnote about delivery notes.";
const TERM = "countersigned";
const COURT = "Synthetic regional court";
const WORK = "89/2012 Sb.";
const ANCHOR = "par1";

/** The generation the engine probes read, and the copy each decision holds there. */
const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v7;
const INDEX_ID = corpusIndexId(MANIFEST.generation, "CZE");
const heldRevisions = new Map<string, SafeId<"corpusIndexProjectionIntent">>();
let fakeEngine: ReturnType<typeof installFakeCorpusEngine> | undefined;
/** The decision the engine answers for while a probe asks about it. */
const engineAnswers: { decisionId: string | null } = { decisionId: null };
/** A word the engine is asked for that the passage does not hold, so the excerpt is returned unmarked. */
const ENGINE_QUERY = "receipt";

const clock = createTestClock();
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle<typeof databaseRelations>>;
const sourceId = createSafeId<"caseLawSource">();

const readPublic = async <T>(
  read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
) =>
  await withPublicLawReaderRole(
    db,
    async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
  );
const caseLawDb = Object.assign(readPublic, caseLawPublicReadDb);

const readTombstones: CorpusTombstoneReader = async (locations) => {
  const packed = packedAddresses(locations);
  return packed.length === 0
    ? new Set()
    : await transactionScopedDb(db)(
        async (tx) => await selectCorpusTombstones(tx, packed),
      );
};

const astOf = (decisionId: string): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId: decisionId, webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: "Synthetic 1",
    court: COURT,
    ecli: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: ANCHOR,
      anchorId: ANCHOR,
      type: "paragraph",
      inlines: [{ type: "text", text: PASSAGE }],
      plainText: PASSAGE,
    },
  ],
});

/** A synthetic ECLI, one per fixture decision. */
const ecliOf = (id: string) => `ECLI:CZ:SYNTH:2026:${id}`;

const seedDecision = async () => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: `surface-${id}`,
    court: COURT,
    country: "CZE",
    language: "cs",
    decisionDate: "2026-01-02",
    ecli: ecliOf(id),
    fulltext: PASSAGE,
    documentAst: astOf(id),
    sections: [{ index: 0, text: PASSAGE, type: "argumentation", title: null }],
    contentHash: `synthetic-hash-${id}`,
    textS3Key: `synthetic-object/${id}/text`,
    astS3Key: `synthetic-object/${id}/ast`,
    metadata: { legalSentence: HEADNOTE },
  });
  await db.insert(caseLawSearchDocuments).values({
    decisionId: id,
    searchableText: PASSAGE,
    language: "cs",
    regconfig: "simple",
    tsv: sql`to_tsvector('simple', ${PASSAGE})`,
  });
  await db.execute(sql`INSERT INTO case_law_provision_citations
    (id, decision_id, jurisdiction, work_identifier, work_number, work_year,
     work_collection, unit, section, anchor, span_start, span_end, sentence_text,
     confidence)
    VALUES (${createSafeId<"caseLawProvisionCitation">()}, ${id}, 'CZE',
      ${WORK}, 89, 2012, 'Sb.', 'section', 1, ${ANCHOR}, 0, 5, ${PASSAGE}, 1)`);
  const projection = heldProjection({
    entityId: id,
    generation: MANIFEST.generation,
    indexId: INDEX_ID,
    intentId: createSafeId<"corpusIndexProjectionIntent">(),
  });
  await db.insert(corpusIndexProjectionIntents).values(projection.intent);
  await db.insert(corpusIndexProjectionStates).values(projection.state);
  heldRevisions.set(id, projection.intent.id);
  return id;
};

type Probe = (id: SafeId<"caseLawDecision">) => Promise<unknown>;

const inSubject = async <T>(
  id: SafeId<"caseLawDecision">,
  surface: "pages" | "search",
  read: Parameters<typeof withRedistributableSubject<T>>[3],
) =>
  await withRedistributableSubject(
    caseLawDb,
    surface,
    { kind: "id", id },
    read,
  );

const noSafeDb = asTestRaw<SafeDb>(async () =>
  panic("The open decision's section reads no tenant data without a reader"),
);

/** The Postgres full-text search for the passage's term. */
/**
 * The full-text provider's page of hits for the term, each headline without
 * the markers around the matched term, so the passage reads whole.
 */
const ftsProviderSearch = async () => {
  const configs = await createFtsConfigCache(async () => [
    { language: "cs", regconfig: "simple", useUnaccent: false },
  ]).loadFtsSearchConfigs();
  const hits = await readPublic(
    async (tx) =>
      await readProviderSearchHits(
        tx,
        providerSearchPlan({
          configs,
          courtWeights: courtWeightMapFromSeed(),
          parsedCursor: null,
          query: { jurisdiction: "CZE", limit: 10, query: TERM },
        }),
      ),
  );
  return executedRows(hits).map((hit) =>
    isRecord(hit) && typeof hit["headline"] === "string"
      ? {
          ...hit,
          headline: hit["headline"]
            .replaceAll(HIGHLIGHT_START, "")
            .replaceAll(HIGHLIGHT_STOP, ""),
        }
      : hit,
  );
};

/** The provision's citing decisions, as the listing's page query reads them. */
const citingDecisionsPage = async () => {
  const scope =
    citingJurisdictionScope("CZE") ?? panic("Czech case law is not listed");
  const conditions =
    citingDecisionConditions(
      v.parse(listCitingDecisionsBodySchema, {
        jurisdiction: "CZE",
        work: WORK,
        anchor: ANCHOR,
      }),
      scope,
    ) ?? panic("The provision names no work");
  return await readPublic(
    async (tx) =>
      await citingDecisionsPageQuery({
        tx,
        conditions,
        cursor: null,
        sort: "newest",
        limit: 10,
      }),
  );
};

const ftsSearch = async () => {
  const configs = await createFtsConfigCache(async () => [
    { language: "cs", regconfig: "simple", useUnaccent: false },
  ]).loadFtsSearchConfigs();
  return await readPublic(
    async (tx) =>
      await readCaseLawSearchHits(
        tx,
        caseLawSearchPlan({
          body: { country: "CZE", query: TERM },
          configs,
          courtWeights: courtWeightMapFromSeed(),
          excerpt: DEFAULT_SEARCH_EXCERPT,
          limit: 10,
          parsedCursor: null,
          queryUsed: TERM,
          sort: DEFAULT_SEARCH_SORT,
        }),
      ),
  );
};

/** The engine's page for the decision: one hit, its excerpt the passage. */
const engineHit = () => {
  const id =
    engineAnswers.decisionId ?? panic("No decision asked of the engine");
  return {
    document_id: id,
    projection_revision:
      heldRevisions.get(id) ?? panic("The decision holds no copy"),
    anchor_id: ANCHOR,
  };
};

const askEngine = async <T>(id: string, ask: () => Promise<T>) => {
  engineAnswers.decisionId = id;
  try {
    return await ask();
  } finally {
    engineAnswers.decisionId = null;
  }
};

const engineSearch = async (id: SafeId<"caseLawDecision">) => {
  const resolution = corpusIndexReadTarget({
    manifest: MANIFEST,
    jurisdiction: "CZE",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    return panic("The Czech corpus group is not ready");
  }
  return await askEngine(
    id,
    async () =>
      await searchCorpusIndexDecisions({
        body: { country: "CZE", query: ENGINE_QUERY, strict: true, limit: 1 },
        caseLawDb,
        observer: "unobserved",
        dependencies: {
          configuredVariant: "off",
          loadCourtWeights: async () =>
            await Promise.resolve(courtWeightMapFromSeed()),
          readSourceRegistry: async () =>
            await Promise.resolve(
              Result.ok({ excludedSourceIds: [], nameById: new Map() }),
            ),
          readServingTarget: async () =>
            await Promise.resolve(
              Result.ok({
                ...resolution.target,
                manifest: MANIFEST,
                serving: {
                  family: "case_law",
                  generation: MANIFEST.generation,
                  cluster: MANIFEST.cluster,
                },
              }),
            ),
        },
      }),
  );
};

/** The shared provider's hits for an engine page naming the decision. */
const providerSearch = async (id: SafeId<"caseLawDecision">) => {
  const ranked = await rankCorpusIndexProviderCandidates({
    caseLawDb,
    generation: MANIFEST.generation,
    candidates: [{ id, score: 1 }],
    excludedGroups: new Set(),
  });
  return corpusIndexProviderHits({
    anchorIdById: new Map([[id, ANCHOR]]),
    displayById: ranked.context.displayById,
    pageRanked: ranked.ranked,
    passageCountById: new Map(),
    snippetById: new Map([[id, PASSAGE]]),
  });
};

// The tenant's research state, beside the decision the probes read.
const PROBE_ORGANIZATION = toSafeId<"organization">("org_surface_probe");
const PROBE_RESEARCH_COLUMN = toSafeId<"caseLawResearchColumn">(
  "00000000-0000-4000-8000-00000000c01a",
);
const RESEARCH_QUESTIONS = [{ question: "Was the receipt submitted?" }];
/** Enough for the whole synthetic decision, so no passage is retrieved. */
const RESEARCH_BUDGET_CHARS = 1_000_000;
const ANSWER_STORED_AT = new Date("2026-01-01T00:00:00.000Z");

/** The revision each decision's answer was read at: its first probe, while shown. */
const answeredRevisions = new Map<string, string>();

const answeredRevision = async (id: SafeId<"caseLawDecision">) => {
  const known = answeredRevisions.get(id);
  if (known !== undefined) {
    return known;
  }
  const states = await readPublic(
    async (tx) => await readDecisionTextStates(tx, [id]),
  );
  const revision =
    states.get(id)?.revision ?? panic("The decision has no text revision");
  answeredRevisions.set(id, revision);
  return revision;
};

/** The organization's answer for the decision, read from its text at `revision`. */
const storedAnswerDb = (id: SafeId<"caseLawDecision">, revision: string) =>
  asTestRaw<SafeDb>(
    async () =>
      await Promise.resolve(
        Result.ok([
          {
            columnId: PROBE_RESEARCH_COLUMN,
            organizationId: PROBE_ORGANIZATION,
            decisionId: id,
            state: "answered",
            claimId: null,
            answer: { version: 1, type: "text", value: PASSAGE },
            run: {
              version: 2,
              revision,
              model: "fixture-model",
              completedAt: ANSWER_STORED_AT.toISOString(),
              retrieved: false,
              rationale: "The passage states it.",
              justification: buildAnswerJustification(
                ["p-1"],
                new Map([["p-1", PASSAGE]]),
                new Map(),
              ),
            },
            failureReason: null,
            createdAt: ANSWER_STORED_AT,
            updatedAt: ANSWER_STORED_AT,
          } satisfies typeof caseLawResearchAnswers.$inferSelect,
        ]),
      ),
  );

/** One probe for every fenced surface in `DECISION_TEXT_SURFACES`. */
const PROBES = {
  "decision-read": async (id) =>
    await inSubject(
      id,
      "pages",
      async (subject) =>
        await readDecisionHandler({
          subject,
          readCourtWeights: async () => await Promise.resolve(new Map()),
        }),
    ),
  "decision-summary": async (id) =>
    await inSubject(id, "pages", readDecisionSummary),
  "decision-row-columns": async (id) =>
    await readPublic(
      async (tx) =>
        await tx
          .select(publicDecisionRowColumns())
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, id)),
    ),
  "matter-link-decisions": async (id) =>
    await readMatterLinkDecisions(caseLawDb, [id]),
  "latest-decisions": async () =>
    await readLatestDecisionsByCourt({
      caseLawDb,
      country: "CZE",
      courts: [{ court: COURT, tierLabel: "supreme" }],
      readingLanguages: [],
    }),
  "citation-passages": async (id) => {
    const pointers = await readPublic(
      async (tx) => await readPassageSourcePointers(tx, [id], ["CZE"]),
    );
    return [
      ...(
        await readDecisionTextPage({
          caseLawDb,
          pointers,
          countries: ["CZE"],
          evidenceDecisionIds: new Set([id]),
          readTombstones,
        })
      ).entries(),
    ];
  },
  "analysis-input": async (id) =>
    await resolveAnalysisInput({
      decisionId: id,
      // The public reader role, as every other surface here reads.
      scopedDb: async (run) =>
        await withPublicLawReaderRole(
          db,
          async (tx) => await run(testTransaction(tx)),
        ),
    }),
  "court-paragraph-numbers": async (id) => [
    ...(await loadDecisionBlocks({ caseLawDb, decisionIds: [id] })).entries(),
  ],
  "annotation-target": async (id) => {
    const access = await resolveAnnotationTarget(
      { targetId: id, targetType: "decision" },
      { caseLawDb },
    );
    return access.status === "available"
      ? { status: access.status, blocks: await access.readBlocks() }
      : access;
  },
  "chat-open-decision": async (id) => {
    const section = await buildActiveDecisionSection({
      activeDecision: asTestRaw<IncomingActiveDecision>({ decisionId: id }),
      caseLawDb,
      organizationId: undefined,
      safeDb: noSafeDb,
      userId: undefined,
    });
    return section.map(({ parts, passageNumbers }) => ({
      passageNumbers,
      prompt: wholeSections(parts),
    }));
  },
  "provisions-of-decision": async (id) =>
    await inSubject(
      id,
      "pages",
      async (subject) =>
        await listDecisionProvisionsHandler({ subject, query: {} }),
    ),
  "provision-citing-decisions": async (id) => ({
    // The page a reader lists, through the registered page query itself.
    page: await citingDecisionsPage(),
    // The sentences the page then reads for its decisions.
    sentences: [
      ...(
        await readPublic(
          async (tx) =>
            await readProvisionCitingSentences(
              tx,
              {
                jurisdiction: "CZE",
                provision: {
                  work: WORK,
                  anchor: ANCHOR,
                  subsection: undefined,
                  letter: undefined,
                  point: undefined,
                },
              },
              [id],
            ),
        )
      ).entries(),
    ],
  }),
  "lookup-by-identity": async (id) =>
    await lookupDecisionsByIdentity({
      caseLawDb,
      country: "CZE",
      locator: { kind: "ecli", value: ecliOf(id) },
      readingLanguages: [],
    }),
  "search-results": async (id) => ({
    fts: await ftsSearch(),
    "fts-provider": await ftsProviderSearch(),
    engine: await engineSearch(id),
    provider: await providerSearch(id),
  }),
  "research-answers": async (id) => {
    const decision =
      (await readPublic(async (tx) => await readResearchDecision(tx, id))) ??
      panic("The research row did not read");
    const stored = await readResearchAnswers({
      safeDb: storedAnswerDb(id, await answeredRevision(id)),
      readCopies: async (options) =>
        await readWithdrawnCopyProjection({
          ...options,
          caseLawDb,
          snapshot: "fresh",
        }),
      readTextStates: async (ids) =>
        await readPublic(async (tx) => await readDecisionTextStates(tx, ids)),
      organizationId: PROBE_ORGANIZATION,
      decisionIds: [id],
    });
    return {
      // What a run reads to answer: the inline copy stands for the stored
      // objects, whose own read is probed under corpus-passages.
      runner: await resolveDecisionText(
        { ...decision, astS3Key: null, textS3Key: null },
        RESEARCH_QUESTIONS,
        caseLawDb,
        RESEARCH_BUDGET_CHARS,
      ),
      // What a reader is served of an answer stored while the text was shown.
      lookup: Result.isOk(stored)
        ? stored.value
        : panic("The stored answers did not read"),
    };
  },
  "search-preview": async (id) => ({
    // The primary preview, read from the search copy on the scoped handle
    // the preview runs on; then the fallback read from the row.
    primary: (
      await readSearchPreview(
        {
          query: "",
          resultId: id,
          type: "case-law",
          // The case-law preview reads no tenant data.
          organizationId: toSafeId<"organization">("org_surface_probe"),
          userId: toSafeId<"user">("user_surface_probe"),
          accessibleWorkspaceIds: [],
        },
        executeRowsScopedDb(transactionScopedDb(db)),
        {
          provider: "pg-fts",
          readDecision: async (statement) =>
            await readPublic(async (tx) =>
              executedRows(await tx.execute(statement)).filter(isRecord),
            ),
        },
      )
    ).unwrap(),
    fallback: await readPublic(
      async (tx) => await tx.execute(buildCaseLawDecisionPreviewQuery(id)),
    ),
  }),
  "corpus-passages": async (id) => {
    const pointers = await transactionScopedDb(db)(
      async (tx) => await readCaseLawPassagePointersTx(tx, [id]),
    );
    return await readCorpusPassages({
      requests: [{ documentId: id, anchorId: ANCHOR }],
      pointers,
      source: {
        readText: async () => await Promise.resolve(PASSAGE),
        readAst: async () => await Promise.resolve(astOf(id)),
      },
      readTombstones,
    });
  },
} satisfies Record<ProbedDecisionTextSurfaceKey, Probe>;

/**
 * The paths a surface serves through more than one read, each probed on its
 * own: a part that read nothing would otherwise pass beside one that did.
 */
const PROBE_PARTS = {
  "provision-citing-decisions": ["page", "sentences"],
  "search-results": ["fts", "fts-provider", "engine", "provider"],
  "search-preview": ["primary", "fallback"],
  "research-answers": ["runner", "lookup"],
} as const satisfies Record<
  Extract<
    ProbedDecisionTextSurfaceKey,
    | "provision-citing-decisions"
    | "search-results"
    | "search-preview"
    | "research-answers"
  >,
  readonly string[]
>;

const isPartedProbe = (key: string): key is keyof typeof PROBE_PARTS =>
  Object.hasOwn(PROBE_PARTS, key);

/** Each probe's output, or each part's for a parted probe, by its name. */
const probeOutputs = async (id: SafeId<"caseLawDecision">) => {
  const outputs: [string, unknown][] = [];
  for (const [key, probe] of Object.entries(PROBES)) {
    const output: unknown = await probe(id);
    if (!isPartedProbe(key)) {
      outputs.push([key, output]);
      continue;
    }
    for (const part of PROBE_PARTS[key]) {
      outputs.push([
        `${key}/${part}`,
        isRecord(output) ? output[part] : panic(`${key} returned no parts`),
      ]);
    }
  }
  return outputs;
};

/**
 * Whether the decision read reports its document pending: the reader and the
 * MCP reads turn that into a fetch from the publisher.
 */
const decisionReadPending = async (id: SafeId<"caseLawDecision">) => {
  const read: unknown = await PROBES["decision-read"](id);
  return isRecord(read) ? read["documentPending"] : panic("No decision read");
};

/** What a probe returns while the text is shown, as JSON. */
const shownOutput = (output: unknown) => JSON.stringify(output ?? null);

const scopedTestDb: ScopedDb = async (run) =>
  await transactionScopedDb(db)(run);

/** Remove the document as `removal` says, with the object store up or down. */
const removeDocument = async (
  id: SafeId<"caseLawDecision">,
  removal: DocumentRemoval,
  /** The fixture's keys are no corpus keys, so nothing may delete them. */
  objects: "removable" | "not-removable",
) => {
  if (objects === "removable") {
    const { textKey, astKey } = corpusKeys({
      documentId: id,
      jurisdiction: "CZE",
      contentHash: "c".repeat(64),
    });
    await db
      .update(caseLawDecisions)
      .set({ textS3Key: textKey, astS3Key: astKey })
      .where(eq(caseLawDecisions.id, id));
  }
  return await withdrawCaseLawDecisionDocument({
    decisionId: id,
    removal,
    reason: "Fixture document state changed",
    scopedDb: scopedTestDb,
    sendDeletes: async () => await Promise.resolve([]),
  });
};

const expectOutcome = (
  outcome: Awaited<ReturnType<typeof removeDocument>>,
  type: "withdrawn" | "corpus-objects-remain",
) => {
  expect(outcome.isOk() && outcome.value.type).toBe(type);
};

/** Put the decision in each state the registry lists (`DECISION_TEXT_STATES`). */
const TAKEN_BACK = {
  "withdrawal-recorded": async (id) => {
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: new Date(clock.now()) })
      .where(eq(caseLawDecisions.id, id));
  },
  "withdrawal-stopped": async (id) => {
    expectOutcome(
      await removeDocument(
        id,
        DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
        "not-removable",
      ),
      "corpus-objects-remain",
    );
  },
  "withdrawal-completed": async (id) => {
    expectOutcome(
      await removeDocument(id, DOCUMENT_REMOVAL.SUPPLEMENT_ERASED, "removable"),
      "withdrawn",
    );
  },
  // Before the row is emptied (an object it names may not go), then after.
  "parse-yielded-no-document": async (id, beforeEmptied) => {
    expectOutcome(
      await removeDocument(
        id,
        DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT,
        "not-removable",
      ),
      "corpus-objects-remain",
    );
    await beforeEmptied();
    expectOutcome(
      await removeDocument(
        id,
        DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT,
        "removable",
      ),
      "withdrawn",
    );
  },
} satisfies Record<
  TakenBackDecisionTextState,
  (
    id: SafeId<"caseLawDecision">,
    beforeEmptied: () => Promise<void>,
  ) => Promise<void>
>;

/** The probes whose output still holds the passage or the headnote. */
const servingProbes = async (id: SafeId<"caseLawDecision">) => {
  const serving: string[] = [];
  for (const [key, raw] of await probeOutputs(id)) {
    const output = shownOutput(raw);
    const parts = [
      ...(output.includes(PASSAGE_WORDS) ? ["text"] : []),
      ...(output.includes(HEADNOTE) ? ["headnote"] : []),
    ];
    if (parts.length > 0) {
      serving.push(`${key}: ${parts.join(", ")}`);
    }
  }
  return serving;
};

const ALL_PROBES = Object.keys(PROBES).flatMap((key) =>
  isPartedProbe(key) ? PROBE_PARTS[key].map((part) => `${key}/${part}`) : [key],
);

/** The probes that serve the publisher's headnote, which sits in the row's metadata. */
const PUBLISHER_METADATA_PROBES = [
  "decision-read",
  "decision-summary",
  "decision-row-columns",
  "matter-link-decisions",
  "latest-decisions",
  "lookup-by-identity",
] as const satisfies readonly ProbedDecisionTextSurfaceKey[];

/** The probes that serve sentences cut from the document (provision citations). */
const EXTRACTED_SENTENCE_PROBES = [
  "provisions-of-decision",
  "provision-citing-decisions/page",
  "provision-citing-decisions/sentences",
] as const;

/** A document written onto the row again, as a replay that finds one writes it. */
const restoreDocument = async (id: SafeId<"caseLawDecision">) => {
  await db
    .update(caseLawDecisions)
    .set({
      fulltext: PASSAGE,
      documentAst: astOf(id),
      sections: [
        { index: 0, text: PASSAGE, type: "argumentation", title: null },
      ],
      contentHash: `synthetic-hash-${id}`,
    })
    .where(eq(caseLawDecisions.id, id));
};
const probeKeys = (serving: readonly string[] | null) =>
  serving?.map((entry) => entry.split(":")[0]) ?? null;

// timeout: constructing the embedded database and its role policies is bounded setup, not a request wait.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: databaseRelations });
  // The headline configuration: migrations create it, the schema push does not.
  await db.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: ADAPTER_KEYS.CZ_NS }));
  await optOutOfCorpusProjectionSeedingGuard(client, {
    reason:
      "Reader conformance suite: each decision is held as an applied copy in one generation so the engine paths can hydrate it; no desired writer runs here.",
  });
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: MANIFEST.generation,
    cluster: MANIFEST.cluster,
    manifestDigest: corpusIndexManifestDigest(MANIFEST),
    status: "building",
  });
  // The shelf lists the courts the weights rank: the synthetic court is one.
  await db.insert(caseLawCourtWeights).values({
    country: "CZE",
    courtPattern: COURT,
    tier: 3,
    tierLabel: "supreme",
    weight: 8,
  });
  resetPublicCaseLawConfigForTesting(caseLawDb);
  const engine = getCorpusIndexClient(MANIFEST.cluster);
  fakeEngine = installFakeCorpusEngine(engine, {
    scoredSearch: async () =>
      await Promise.resolve(
        Result.ok({ numHits: 1, hits: [{ fields: engineHit(), score: 1 }] }),
      ),
    search: async () =>
      await Promise.resolve(
        Result.ok({
          numHits: 1,
          hits: [engineHit()],
          snippets: [{ text: [PASSAGE] }],
        }),
      ),
    aggregate: async () =>
      await Promise.resolve(Result.ok({ total: { value: 1 } })),
  });
}, 120_000);

afterAll(async () => {
  fakeEngine?.restore();
  await client.close();
});

// The listings show every decision there is, so a test leaves none behind.
afterEach(async () => {
  await db
    .delete(caseLawSearchDocuments)
    .where(
      inArray(
        caseLawSearchDocuments.decisionId,
        db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId)),
      ),
    );
  await db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
});

describe("decision text surfaces in every state", () => {
  test("a linked copy serves no text before withdrawal clears it", async () => {
    const copy = await seedDecision();
    expect(probeKeys(await servingProbes(copy))).toEqual(ALL_PROBES);
    const tool = mcpToolHandler(STELLA_TOOL_SET, "read_case_law_decision");
    const answer = async () => {
      const result = await tool({
        args: { decision_ids: [copy], include: [] },
        context: asTestRaw<AuthorizedMcpRequestContext>({
          testDependencies: {
            readsSharedPublicLawCorpus: () => false,
            readGatedDecisionWithDocument: async (
              options: Parameters<typeof readGatedDecisionWithDocument>[0],
            ) => await readGatedDecisionWithDocument({ ...options, caseLawDb }),
          },
        }),
      });
      expect("status" in result && result.status).toBe("success");
      return JSON.stringify(result);
    };
    expect(await answer()).toContain(PASSAGE_WORDS);
    const canonical = await seedDecision();
    await db.insert(caseLawDecisionAliases).values({
      retiredDecisionId: copy,
      canonicalDecisionId: canonical,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
    await TAKEN_BACK["withdrawal-recorded"](canonical);
    const serving = await servingProbes(copy);
    expect(await answer()).not.toContain(PASSAGE_WORDS);
    await db
      .delete(caseLawDecisionAliases)
      .where(eq(caseLawDecisionAliases.retiredDecisionId, copy));
    expect(serving).toEqual([]);
  });

  test.each(
    DECISION_TEXT_STATES.filter(
      (
        state,
      ): state is Extract<typeof state, { key: TakenBackDecisionTextState }> =>
        state.key !== "shown",
    ).map((state) => [state.key, state] as const),
  )("%s serves what the registry decided", async (key, state) => {
    const id = await seedDecision();
    // The baseline (`shown`): every probe reads the text.
    expect(probeKeys(await servingProbes(id))).toEqual(ALL_PROBES);

    const seen: { beforeEmptied: string[] | null } = { beforeEmptied: null };
    await TAKEN_BACK[key](id, async () => {
      seen.beforeEmptied = await servingProbes(id);
    });
    const after = await servingProbes(id);

    switch (state.serves) {
      case "identity":
        expect(after).toEqual([]);
        // Nor does the read ask for the document to be fetched again.
        expect(await decisionReadPending(id)).toBe(false);
        break;
      case "text-until-emptied-then-identity-and-publisher-metadata": {
        expect(probeKeys(seen.beforeEmptied)).toEqual(ALL_PROBES);
        expect(after).toEqual(
          PUBLISHER_METADATA_PROBES.map((probe) => `${probe}: headnote`),
        );
        // The sentences come back with a document.
        await restoreDocument(id);
        const restored = await servingProbes(id);
        for (const probe of EXTRACTED_SENTENCE_PROBES) {
          expect(restored).toContain(`${probe}: text`);
        }
        break;
      }
      default:
        state satisfies never;
    }
  });
});

/** The part of an answer about one decision: the record that names its id. */
const entryFor = (output: unknown, id: string): unknown => {
  if (Array.isArray(output)) {
    for (const item of output) {
      const found = entryFor(item, id);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (!isRecord(output)) {
    return undefined;
  }
  if (Object.values(output).includes(id)) {
    return output;
  }
  return entryFor(Object.values(output), id);
};

/** Each bounded delay's cache, built on the probe's clock, as one read. */
const BOUNDED_READS = {
  "latest-decisions-shelf": (now) => {
    const shelves = createLatestDecisionsShelves(now);
    return async () => {
      const shelf = await shelves({
        caseLawDb,
        country: "CZE",
        excludedSourceIds: [],
        readingLanguages: parseCaseLawReadingLanguages(undefined),
      });
      return Result.isOk(shelf) ? shelf.value : panic("The shelf did not read");
    };
  },
  "search-answers": (now) => {
    const answers = createCaseLawSearchAnswers(now);
    return async (id) =>
      await answers.search({
        key: `bounded-delay-${id}`,
        // This search asks for no counts and no facets.
        cacheable: (answer) =>
          isCacheableCaseLawSearch(answer, CASE_LAW_ANSWER_PARTS_NOT_DUE),
        run: async () => await engineSearch(id),
      });
  },
} satisfies Record<
  (typeof DECISION_TEXT_BOUNDED_DELAYS)[number]["key"],
  (now: () => number) => (id: SafeId<"caseLawDecision">) => Promise<unknown>
>;

describe("bounded delays", () => {
  test.each(
    DECISION_TEXT_BOUNDED_DELAYS.map((delay) => [delay.key, delay] as const),
  )(
    "%s serves a withdrawn decision no longer than its bound",
    async (key, delay) => {
      const id = await seedDecision();
      const at = { ms: clock.now() };
      const read = BOUNDED_READS[key](() => at.ms);
      const serves = async () => {
        const entry = shownOutput(entryFor(await read(id), id));
        return entry.includes(PASSAGE_WORDS) || entry.includes(HEADNOTE);
      };
      expect(await serves()).toBe(true);

      await TAKEN_BACK["withdrawal-recorded"](id);
      // Kept until the bound, and not a moment after it.
      at.ms += delay.boundMs - 1;
      expect(await serves()).toBe(true);
      at.ms += 1;
      expect(await serves()).toBe(false);
    },
  );
});
