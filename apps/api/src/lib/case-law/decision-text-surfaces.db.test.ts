import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DEFAULT_SEARCH_EXCERPT } from "@stll/api-contract/search";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { createTestClock } from "@stll/test-kit";

import { databaseRelations } from "@/api/db/database-relations";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawSearchDocuments,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { resolveAnalysisInput } from "@/api/handlers/case-law/analysis/analysis-input";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  readDecisionTextGroup,
  readPassageSourcePointers,
} from "@/api/handlers/case-law/decisions/citation-passages";
import { readDecisionHandler } from "@/api/handlers/case-law/decisions/get";
import { readLatestDecisionsByCourt } from "@/api/handlers/case-law/decisions/latest";
import {
  caseLawSearchPlan,
  readCaseLawSearchHits,
} from "@/api/handlers/case-law/decisions/search";
import { readDecisionSummary } from "@/api/handlers/case-law/decisions/summary/get";
import { listDecisionProvisionsHandler } from "@/api/handlers/case-law/provisions/list-for-decision";
import { withdrawCaseLawDecisionDocument } from "@/api/handlers/case-law/withdraw-document";
import { buildActiveDecisionSection } from "@/api/handlers/chat/chat-prompt";
import type { IncomingActiveDecision } from "@/api/handlers/chat/chat-schema";
import { resolveAnnotationTarget } from "@/api/handlers/legal-reader/annotations/document-blocks";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { loadDecisionBlocks } from "@/api/lib/case-law/court-paragraph-numbers";
import { publicDecisionRowColumns } from "@/api/lib/case-law/decision-row-columns";
import { readMatterLinkDecisions } from "@/api/lib/case-law/matter-link-decisions";
import { readProvisionCitingSentences } from "@/api/lib/case-law/provision-filter";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import {
  readCaseLawPassagePointersTx,
  readCorpusPassages,
} from "@/api/lib/legal-search/corpus-passage-reader";
import { DEFAULT_SEARCH_SORT } from "@/api/lib/legal-search/corpus-search-order";
import { deleteCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import {
  packedAddresses,
  selectCorpusTombstones,
} from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { loadDocumentContext } from "@/api/lib/legal-search/document-context";
import { createFtsConfigCache } from "@/api/lib/legal-search/fts-config";
import { buildCaseLawDecisionPreviewQuery } from "@/api/lib/search/preview";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import type { ProbedDecisionTextSurfaceKey } from "./decision-text-surfaces";

/**
 * Every fenced surface in `DECISION_TEXT_SURFACES`, asked for a decision
 * whose text is shown and then for one whose text was taken back. While the
 * text is shown each probe returns the passage (or the publisher's headnote,
 * which is read from it), so a probe that reads nothing cannot pass; once it
 * is taken back, none returns either.
 */

const PASSAGE = "Synthetic holding about a countersigned delivery note.";
const HEADNOTE = "Synthetic headnote about delivery notes.";
const TERM = "countersigned";
const COURT = "Synthetic regional court";
const WORK = "89/2012 Sb.";
const ANCHOR = "par1";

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
    : await selectCorpusTombstones(asTestRaw(db), packed);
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

/** One probe for every fenced surface in `DECISION_TEXT_SURFACES` that names no other test. */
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
    }),
  "citation-passages": async (id) => {
    const pointers = await readPublic(
      async (tx) => await readPassageSourcePointers(tx, [id], ["CZE"]),
    );
    return [
      ...(
        await readDecisionTextGroup({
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
      scopedDb: asTestRaw(
        async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
          await readPublic(read),
      ),
    }),
  "court-paragraph-numbers": async (id) => [
    ...(await loadDecisionBlocks({ caseLawDb, decisionIds: [id] })).entries(),
  ],
  "document-context": async (id) => await loadDocumentContext(id, caseLawDb),
  "annotation-target": async (id) => {
    const access = await resolveAnnotationTarget(
      { targetId: id, targetType: "decision" },
      { caseLawDb },
    );
    return access.status === "available"
      ? { status: access.status, blocks: await access.readBlocks() }
      : access;
  },
  "chat-open-decision": async (id) =>
    await buildActiveDecisionSection({
      activeDecision: asTestRaw<IncomingActiveDecision>({ decisionId: id }),
      caseLawDb,
      organizationId: undefined,
      safeDb: noSafeDb,
      userId: undefined,
    }),
  "provisions-of-decision": async (id) =>
    await inSubject(
      id,
      "pages",
      async (subject) =>
        await listDecisionProvisionsHandler({ subject, query: {} }),
    ),
  "provision-citing-decisions": async (id) => [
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
  "search-results": async () => {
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
  },
  "search-preview": async (id) =>
    await readPublic(
      async (tx) => await tx.execute(buildCaseLawDecisionPreviewQuery(id)),
    ),
  "corpus-passages": async (id) => {
    const pointers = await readCaseLawPassagePointersTx(asTestRaw(db), [id]);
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

/** What a probe returns while the text is shown, as JSON. */
const shownOutput = (output: unknown) => JSON.stringify(output) ?? "";

const takenBackStates = {
  /** A withdrawal that stopped right after recording itself, or any later stop once its tombstones were compacted. */
  recorded: async (id: SafeId<"caseLawDecision">) => {
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: new Date(clock.now()) })
      .where(eq(caseLawDecisions.id, id));
  },
  /** A withdrawal whose object delete failed: the row keeps every copy. */
  stopped: async (id: SafeId<"caseLawDecision">) => {
    const outcome = await withdrawCaseLawDecisionDocument({
      decisionId: id,
      reason: "Fixture document state changed",
      scopedDb: asTestRaw(
        async <T>(run: (tx: unknown) => Promise<T>) =>
          await db.transaction(async (tx) => await run(tx)),
      ),
      deleteCorpus: async (keys, options) =>
        await deleteCorpusDocument(keys, {
          ...options,
          deleteObject: async () => {
            throw new Error("synthetic object store unavailable");
          },
        }),
    });
    expect(outcome.isOk() && outcome.value.type).toBe("corpus-objects-remain");
  },
} as const;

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
}, 120_000);

afterAll(async () => {
  await client.close();
});

describe("decision text surfaces once the text is taken back", () => {
  test.each(Object.entries(takenBackStates))(
    "no surface serves the text after a %s withdrawal",
    async (_state, takeBack) => {
      const id = await seedDecision();
      const shown: string[] = [];
      for (const [key, probe] of Object.entries(PROBES)) {
        const output = shownOutput(await probe(id));
        if (!output.includes(PASSAGE) && !output.includes(HEADNOTE)) {
          shown.push(
            `${key} reads nothing while the text is shown: ${output.slice(0, 400)}`,
          );
        }
      }
      expect(shown).toEqual([]);

      await takeBack(id);

      const served: string[] = [];
      for (const [key, probe] of Object.entries(PROBES)) {
        const output = shownOutput(await probe(id));
        if (output.includes(PASSAGE) || output.includes(HEADNOTE)) {
          served.push(key);
        }
      }
      expect(served).toEqual([]);
      // The search copy stays until its projection is rebuilt (search-copies).
      await db
        .delete(caseLawSearchDocuments)
        .where(eq(caseLawSearchDocuments.decisionId, id));
    },
  );
});
