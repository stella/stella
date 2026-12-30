import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createSha256 } from "@stll/sha256/node";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCitationArrivals,
  caseLawCitationKeyReopens,
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  relations,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { CITATION_ARRIVAL_DRAIN_OWNER } from "@/api/handlers/case-law/citation-arrivals";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  caseLawDecisionSlugLadder,
} from "@/api/handlers/case-law/decisions/slug";
import type { CaseLawDecisionSlugAllocationAttempt } from "@/api/handlers/case-law/decisions/slug";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  SETTLED_DECISION_CHUNK_MAX,
  writeSettledDecisions,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type {
  SettledDecisionProof,
  SettledDecisionRow,
  WriteSettledDecisionsResult,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { resolveCitationBatch } from "@/api/lib/case-law/citation-resolution";
import type { CitationResolutionCursor } from "@/api/lib/case-law/citation-resolution";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { CITATION_ARRIVAL_SETTLE_CAP } from "@/api/lib/case-law/citation-resolution-transitions";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { setCorpusIndexRouteModeTx } from "@/api/lib/legal-search/corpus-index-projected-generations";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import { stageNewCorpusPayloads } from "@/api/lib/legal-search/corpus-pack-batch";
import type {
  CorpusPackStageEntry,
  StagedCorpusWrite,
} from "@/api/lib/legal-search/corpus-pack-batch";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { drainTestCitationKeyReopens } from "@/api/tests/helpers/citation-key-reopen";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What the settled writer has to prove: a chunk of new decisions lands in
 * one commit settled, pointing into the packs their stage transferred, with
 * no reservation left; a row it cannot write is declined with nothing of it
 * written and no reservation left active; and one row or a whole chunk
 * writes the same rows.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-0000000004a0",
);
const DECISION_IDS = [1, 2, 3, 4].map((index) =>
  toSafeId<"caseLawDecision">(`0198e331-e578-7000-8000-0000000004a${index}`),
);
const decisionAt = (index: number): SafeId<"caseLawDecision"> =>
  DECISION_IDS.at(index) ?? panic(`No test decision ${index}`);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = transactionScopedDb(db);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(caseLawCitationKeyReopens).where(sql`true`);
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "settled-writer",
    name: "Settled writer",
  });
});

const textOf = (index: number) => `Rozsudek ${index}: žaloba se zamítá.`;

const entryFor = (
  decisionId: SafeId<"caseLawDecision">,
  index: number,
): CorpusPackStageEntry => ({
  decisionId,
  jurisdiction: "CZE",
  payload: {
    text: textOf(index),
    sections: [{ index: 0, type: "ruling", title: null, text: textOf(index) }],
    ast: null,
  },
});

/** Stage these decisions' payloads as the loader does: reserve, then transfer. */
const stage = async (
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<Map<SafeId<"caseLawDecision">, StagedCorpusWrite>> =>
  await stageNewCorpusPayloads({
    scopedDb,
    putPacks: async () => await Promise.resolve(Result.ok(undefined)),
    entries: decisionIds.map((decisionId, index) =>
      entryFor(decisionId, index),
    ),
  });

const caseNumberOf = (index: number) => `4 As ${index}/2008`;

/** The court every test decision is from. */
const COURT = "Nejvyšší správní soud";

/** The publisher document a test decision was read from. */
const documentOf = (decisionId: SafeId<"caseLawDecision">) =>
  `document-${decisionId}`;

/** A test decision's slug at one attempt, as every insert allocates it. */
const slugOf = (
  decisionId: SafeId<"caseLawDecision">,
  caseNumber: string,
  attempt: CaseLawDecisionSlugAllocationAttempt,
) =>
  caseLawDecisionSlugLadder({
    sourceId: SOURCE_ID,
    caseNumber,
    identity: { type: "document", sourceDocumentId: documentOf(decisionId) },
  })(attempt);

const settledRow = (
  decisionId: SafeId<"caseLawDecision">,
  index: number,
  corpus: SettledDecisionRow["corpus"],
  caseNumber = caseNumberOf(index),
): SettledDecisionRow => ({
  row: {
    id: decisionId,
    sourceId: SOURCE_ID,
    sourceDocumentId: documentOf(decisionId),
    caseNumber,
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
  },
  payload: {
    fulltext: textOf(index),
    sections: [{ index: 0, type: "ruling", title: null, text: textOf(index) }],
    documentAst: null,
  },
  corpus,
  proof: null,
});

/** A decision with no document, which only the row holds. */
const inlineRow = (
  decisionId: SafeId<"caseLawDecision">,
  index: number,
  caseNumber = caseNumberOf(index),
): SettledDecisionRow => ({
  ...settledRow(decisionId, index, { type: "inline" }, caseNumber),
  payload: { fulltext: null, sections: null, documentAst: null },
});

const stagedRows = (
  staged: Map<SafeId<"caseLawDecision">, StagedCorpusWrite>,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): SettledDecisionRow[] =>
  decisionIds.map((decisionId, index) => {
    const write = staged.get(decisionId);
    if (write === undefined) {
      throw new Error(`The stage reserved nothing for ${decisionId}`);
    }
    return settledRow(decisionId, index, { type: "staged", staged: write });
  });

const write = async (
  rows: readonly SettledDecisionRow[],
  mode: CorpusStorageMode,
  dependents: (
    tx: Transaction,
    inserted: readonly SafeId<"caseLawDecision">[],
  ) => Promise<void> = async () => await Promise.resolve(),
): Promise<WriteSettledDecisionsResult> =>
  await runExclusiveCitationGraphTransaction(
    scopedDb,
    async (tx) =>
      await writeSettledDecisions({
        tx,
        sourceId: SOURCE_ID,
        // As the caller takes it, before the insert.
        projectionLock: await lockActiveCorpusProjectionSourceByIdTx(tx, {
          family: "case_law",
          sourceId: SOURCE_ID,
        }),
        rows,
        mode,
        dependents,
      }),
  );

/**
 * Every kind of generation a chunk can meet: a whole one serving, a second
 * whole one beside it (a rollback or a rebuild), and a partial one that
 * records only Czech decisions.
 */
const registerGenerations = async () => {
  await db.insert(corpusIndexGenerations).values(
    (
      [
        ["case_law_v11", "serving"],
        ["case_law_v7", "building"],
        ["case_law_v9", "building"],
      ] as const
    ).map(([generation, status]) => ({
      family: "case_law" as const,
      generation,
      cluster: "q09" as const,
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS[generation],
      ),
      status,
    })),
  );
};

/** Each decision's desired states, by generation. */
const statesOf = async (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      generation: corpusIndexProjectionStates.generation,
      desiredAction: corpusIndexProjectionStates.desiredAction,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
    })
    .from(corpusIndexProjectionStates)
    .where(inArray(corpusIndexProjectionStates.entityId, [...decisionIds]))
    .orderBy(
      corpusIndexProjectionStates.entityId,
      corpusIndexProjectionStates.generation,
    );

const LANGUAGE_OF = { CZE: "cs", POL: "pl", USA: "en" } as const;

/** `count` new decisions in `country`, staged as the loader stages them. */
const stagedChunk = async (
  count: number,
  country: keyof typeof LANGUAGE_OF,
): Promise<SettledDecisionRow[]> => {
  const ids = Array.from({ length: count }, () =>
    toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
  );
  const staged = await stageNewCorpusPayloads({
    scopedDb,
    putPacks: async () => await Promise.resolve(Result.ok(undefined)),
    entries: ids.map((decisionId, index) => ({
      ...entryFor(decisionId, index),
      jurisdiction: country,
    })),
  });
  return stagedRows(staged, ids).map((settled, index) => ({
    ...settled,
    row: {
      ...settled.row,
      caseNumber: `${country} ${String(index)}/2026 ${settled.row.id}`,
      country,
      language: LANGUAGE_OF[country],
      // A US decision names its court by its identifier as well.
      ...(country === "USA"
        ? { court: "Supreme Court of the United States", courtId: "scotus" }
        : {}),
    },
  }));
};

const storedRows = async (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  await db
    .select({
      id: caseLawDecisions.id,
      slug: caseLawDecisions.slug,
      status: caseLawDecisions.corpusMirrorStatus,
      textKey: caseLawDecisions.textS3Key,
      sectionsKey: caseLawDecisions.normalizedS3Key,
      astKey: caseLawDecisions.astS3Key,
      contentHash: caseLawDecisions.contentHash,
      fulltext: caseLawDecisions.fulltext,
      sections: caseLawDecisions.sections,
      fulltextBytes: caseLawDecisions.fulltextBytes,
      projectionEpoch: caseLawDecisions.projectionEpoch,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [...decisionIds]))
    .orderBy(caseLawDecisions.id);

const PROOF = {
  parsedSourceHash: "a".repeat(64),
  parsedSourceHashVersion: 1,
  parsedSourceRawS3Key: "case-law/raw/settled-writer.json",
  sharedTextRuleEpoch: null,
  sharedTextRuleVersions: null,
  sharedTextRuleEvidence: null,
} as const satisfies SettledDecisionProof;

const NO_PROOF = {
  parsedSourceHash: null,
  parsedSourceHashVersion: null,
  parsedSourceRawS3Key: null,
  sharedTextRuleEpoch: null,
  sharedTextRuleVersions: null,
  sharedTextRuleEvidence: null,
} as const satisfies SettledDecisionProof;

const proofsOf = async (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  await db
    .select({
      id: caseLawDecisions.id,
      parsedSourceHash: caseLawDecisions.parsedSourceHash,
      parsedSourceHashVersion: caseLawDecisions.parsedSourceHashVersion,
      parsedSourceRawS3Key: caseLawDecisions.parsedSourceRawS3Key,
      sharedTextRuleEpoch: caseLawDecisions.sharedTextRuleEpoch,
      sharedTextRuleVersions: caseLawDecisions.sharedTextRuleVersions,
      sharedTextRuleEvidence: caseLawDecisions.sharedTextRuleEvidence,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [...decisionIds]))
    .orderBy(caseLawDecisions.id);

const intentsOf = async (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  await db
    .select({
      decisionId: caseLawCorpusUploadIntents.decisionId,
      status: caseLawCorpusUploadIntents.status,
      leaseExpiresAt: caseLawCorpusUploadIntents.leaseExpiresAt,
      nextCleanupAt: caseLawCorpusUploadIntents.nextCleanupAt,
    })
    .from(caseLawCorpusUploadIntents)
    .where(inArray(caseLawCorpusUploadIntents.decisionId, [...decisionIds]));

const packRefsOf = async (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  await db
    .select({
      decisionId: caseLawCorpusPackRefs.decisionId,
      kind: caseLawCorpusPackRefs.kind,
      location: caseLawCorpusPackRefs.location,
    })
    .from(caseLawCorpusPackRefs)
    .where(inArray(caseLawCorpusPackRefs.decisionId, [...decisionIds]))
    .orderBy(caseLawCorpusPackRefs.decisionId, caseLawCorpusPackRefs.kind);

test("a chunk of new decisions lands settled in one commit, pointing into its pack, with no reservation left", async () => {
  const ids = DECISION_IDS.slice(0, 3);
  const staged = await stage(ids);
  const [first, ...rest] = stagedRows(staged, ids);
  // One row carries a parse proof and the rest none: one multi-row insert.
  const proven = {
    ...(first ?? panic("No first row")),
    proof: PROOF,
  };
  // Handed over in another order than the ids: the answer keeps it.
  const input = [...rest.toReversed(), proven];
  const result = await write(input, "canonical");

  expect(result).toEqual({
    inserted: input.map(({ row }) => row.id),
    declined: [],
  });
  expect(await proofsOf(ids)).toEqual(
    ids.map((id) => ({
      id,
      ...(id === proven.row.id ? PROOF : NO_PROOF),
    })),
  );
  const rows = await storedRows(ids);
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    const written = staged.get(row.id)?.written;
    expect(row).toMatchObject({
      status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      textKey: written?.textKey,
      sectionsKey: written?.sectionsKey,
      astKey: written?.astKey,
      contentHash: written?.contentHash,
      // Canonical: object storage holds the payload, the row does not.
      fulltext: null,
      sections: null,
      projectionEpoch: 0n,
    });
    expect(row.fulltextBytes).toBe(staged.get(row.id)?.fulltextBytes ?? -1);
  }
  const refs = await packRefsOf(ids);
  // Every location is distinct: a pack member per kind per decision.
  const byLocation = (left: string, right: string) => (left < right ? -1 : 1);
  expect(refs.map(({ location }) => location).toSorted(byLocation)).toEqual(
    rows
      .flatMap((row) => [row.astKey, row.sectionsKey, row.textKey])
      .flatMap((key) => (key === null ? [] : [key]))
      .toSorted(byLocation),
  );
  expect(await intentsOf(ids)).toEqual([]);
});

test("one row at a time or the whole chunk writes the same rows", async () => {
  const ids = DECISION_IDS.slice(0, 3);
  const columns = async () => {
    const rows = await storedRows(ids);
    return {
      rows,
      refs: await packRefsOf(ids),
      intents: await intentsOf(ids),
    };
  };
  for (const mode of ["dual-write", "canonical"] as const) {
    await db.delete(caseLawCorpusPackRefs).where(sql`true`);
    await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
    await db.delete(caseLawDecisions).where(sql`true`);
    const chunkStaged = await stage(ids);
    await write(stagedRows(chunkStaged, ids), mode);
    const chunk = await columns();

    await db.delete(caseLawCorpusPackRefs).where(sql`true`);
    await db.delete(caseLawDecisions).where(sql`true`);
    const oneStaged = await stage(ids);
    for (const row of stagedRows(oneStaged, ids)) {
      await write([row], mode);
    }
    // The same payloads address the same pack members whichever way the
    // rows were written.
    expect(await columns()).toEqual(chunk);
    // Dual-write keeps the payload in the row as well; canonical drops it.
    expect(chunk.rows.map(({ fulltext }) => fulltext)).toEqual(
      mode === "dual-write" ? [0, 1, 2].map(textOf) : [null, null, null],
    );
  }
});

/**
 * A citing decision whose citations name each new decision's docket, with
 * the given statuses per decision: unmatched where the walk found no
 * decision before this one existed, pending where it has not come round.
 */
const citingCorpus = async (
  decisionIds: readonly SafeId<"caseLawDecision">[],
  statuses: readonly (
    | typeof CITATION_RESOLUTION_STATUS.UNMATCHED
    | typeof CITATION_RESOLUTION_STATUS.PENDING
  )[],
) => {
  const citing = toSafeId<"caseLawDecision">(
    "0198e331-e578-7000-8000-0000000004b0",
  );
  await db.insert(caseLawDecisions).values({
    id: citing,
    sourceId: SOURCE_ID,
    caseNumber: "9 As 9/2024",
    court: COURT,
    country: "CZE",
    language: "cs",
    decisionDate: "2024-01-01",
    slug: "rozsudek-citing",
  });
  const citations = decisionIds.flatMap((_, index) =>
    statuses.map((resolutionStatus, variant) => ({
      id: toSafeId<"caseLawCitation">(
        `0198e331-e578-7000-8000-${(0x4c_00_00 + index * statuses.length + variant).toString(16).padStart(12, "0")}`,
      ),
      citingDecisionId: citing,
      citationText: caseNumberOf(index),
      citationKey: citationFixtureKeyOf(docketKeyOf(index)),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedIdentifierValue: docketKeyOf(index),
      resolutionStatus,
    })),
  );
  await db.insert(caseLawCitations).values(citations);
  return citations.map(({ id }) => id);
};

/** The key a test decision's docket is stored and cited under. */
const docketKeyOf = (index: number) => `4as/${String(index)}/2008`;

/** A test decision's date: before the citing one, so a citation may name it. */
const decisionDateOf = (index: number) => `2008-05-${String(10 + index)}`;

/** Each new decision's docket as its identifier, as the loader writes it. */
const docketIdentifiers = async (
  tx: Transaction,
  inserted: readonly SafeId<"caseLawDecision">[],
) => {
  const index = new Map(DECISION_IDS.map((id, at) => [id, at]));
  await tx.insert(caseLawDecisionIdentifiers).values(
    inserted.map((decisionId) => {
      const at =
        index.get(decisionId) ?? panic(`Unknown test decision ${decisionId}`);
      return {
        decisionId,
        type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        value: caseNumberOf(at),
        normalizedValue: docketKeyOf(at),
      };
    }),
  );
};

/** A chunk row for a test decision, its document kept in the row. */
const datedRow = (index: number): SettledDecisionRow => {
  const settled = settledRow(decisionAt(index), index, { type: "inline" });
  return {
    ...settled,
    row: { ...settled.row, decisionDate: decisionDateOf(index) },
  };
};

/** The same decision as its source publishes it, for the pipeline. */
const observationOf = (index: number): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: caseNumberOf(index),
    sourceDocumentId: documentOf(decisionAt(index)),
    court: COURT,
    country: "CZE",
    language: "cs",
    decisionDate: decisionDateOf(index),
    decisionType: "judgment",
    fulltext: textOf(index),
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: createSha256()
      .update(`settled-parity\u0000${String(index)}`)
      .digest("hex"),
    documentAst: EMPTY_AST,
  });

/** A decision's document stays in its row; no pack is transferred. */
const INLINE_CORPUS = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("an inline decision must not transfer packs");
    },
  },
} satisfies CaseLawCorpusDependencies;

/**
 * Write each decision as a page of the pipeline writes newly observed ones:
 * one row at a time through the decision row writer and its own resolution
 * write, the queued arrivals left for the page to drain once after.
 */
const writeOneRowAtATime = async (count: number) => {
  for (const index of Array.from({ length: count }, (_, at) => at)) {
    const outcome = (
      await processDecision(
        {
          input: observationOf(index),
          sourceId: SOURCE_ID,
          scopedDb,
          observedAt: new Date(Date.UTC(2026, 10, 2, 9, 0, index)),
          observationOrder: BigInt(index + 1),
          corpus: INLINE_CORPUS,
          citationArrivals: CITATION_ARRIVAL_DRAIN_OWNER.PAGE,
        },
        async () => await Promise.resolve(sourceContractForAdapter("cz-ns")),
      )
    ).unwrap();
    expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    await drainTestCitationKeyReopens(db);
  }
};

/**
 * What the citation graph holds after a write, named by docket so the
 * pipeline's own decision ids compare: links and queued arrivals.
 */
const graphAfter = async (
  citationIds: readonly SafeId<"caseLawCitation">[],
) => {
  const docketOf = new Map(
    (
      await db
        .select({
          id: caseLawDecisions.id,
          caseNumber: caseLawDecisions.caseNumber,
        })
        .from(caseLawDecisions)
    ).map(({ id, caseNumber }) => [id, caseNumber]),
  );
  const docket = (decisionId: SafeId<"caseLawDecision">) =>
    docketOf.get(decisionId) ?? panic(`No row for decision ${decisionId}`);
  const citations = await db
    .select({
      id: caseLawCitations.id,
      status: caseLawCitations.resolutionStatus,
      cited: caseLawCitations.citedDecisionId,
    })
    .from(caseLawCitations)
    .where(inArray(caseLawCitations.id, [...citationIds]))
    .orderBy(caseLawCitations.id);
  return {
    citations: citations.map(({ id, status, cited }) => ({
      id,
      status,
      cited: cited === null ? null : docket(cited),
    })),
    arrivals: await db
      .select({
        docket: caseLawDecisions.caseNumber,
        identifierType: caseLawCitationArrivals.identifierType,
        matchKey: caseLawCitationArrivals.matchKey,
      })
      .from(caseLawCitationArrivals)
      .leftJoin(
        caseLawDecisions,
        eq(caseLawDecisions.id, caseLawCitationArrivals.decisionId),
      )
      .orderBy(
        caseLawDecisions.caseNumber,
        caseLawCitationArrivals.identifierType,
        caseLawCitationArrivals.matchKey,
      ),
  };
};

/** Clear the graph and the decisions, then cite the test decisions again. */
const freshCitingCorpus = async (
  count: number,
  statuses: Parameters<typeof citingCorpus>[1],
) => {
  await db.delete(caseLawCitationArrivals).where(sql`true`);
  await db.delete(caseLawCitationKeyReopens).where(sql`true`);
  await db.delete(caseLawCitations).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  return await citingCorpus(DECISION_IDS.slice(0, count), statuses);
};

/** Run the standing walk from the start to its end. */
const walkToEnd = async () => {
  let after: CitationResolutionCursor | null = null;
  do {
    const batch = await resolveCitationBatch(scopedDb, { limit: 50, after });
    ({ cursor: after } = batch);
  } while (after !== null);
};

test("a chunk answers the citations its decisions can answer as the pipeline's one-row writes of the same decisions do", async () => {
  const count = 3;
  const statuses = [
    CITATION_RESOLUTION_STATUS.UNMATCHED,
    CITATION_RESOLUTION_STATUS.PENDING,
  ] as const;
  const rows = Array.from({ length: count }, (_, index) => datedRow(index));
  // The citations name each decision by the key its row is stored under.
  expect(rows.map(({ row }) => decisionDocketColumns(row).citationKey)).toEqual(
    rows.map((_, index) => docketKeyOf(index)),
  );

  const citationIds = await freshCitingCorpus(count, statuses);
  const before = await graphAfter(citationIds);
  await write(rows, "off", docketIdentifiers);
  expect((await graphAfter(citationIds)).citations).toEqual(before.citations);
  expect((await drainTestCitationKeyReopens(db)).reopened).toBe(count);
  const chunk = await graphAfter(citationIds);

  await freshCitingCorpus(count, statuses);
  await writeOneRowAtATime(count);
  expect(await graphAfter(citationIds)).toEqual(chunk);

  // The key scan finds each unmatched citation. Settlement answers those
  // citations while the already pending ones remain for the walk.
  expect(
    chunk.citations.map(({ status, cited }) => ({ status, cited })),
  ).toEqual(
    rows.flatMap((_, index) => [
      {
        status: CITATION_RESOLUTION_STATUS.RESOLVED,
        cited: caseNumberOf(index),
      },
      { status: CITATION_RESOLUTION_STATUS.PENDING, cited: null },
    ]),
  );
  // And each decision's docket is queued as an arrival under it.
  expect(chunk.arrivals).toEqual(
    rows.map((_, index) => ({
      docket: caseNumberOf(index),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      matchKey: expect.any(String),
    })),
  );
});

test("a chunk updates zero hot-key citations in its transaction and its key pages answer each one once", async () => {
  const count = 3;
  // Each decision alone stays under the cap; the chunk together exceeds it.
  const perDecision = Math.ceil((CITATION_ARRIVAL_SETTLE_CAP + 10) / count);
  const statuses = Array.from(
    { length: perDecision },
    () => CITATION_RESOLUTION_STATUS.UNMATCHED,
  );
  const rows = Array.from({ length: count }, (_, index) => datedRow(index));
  const statusCounts = (graph: Awaited<ReturnType<typeof graphAfter>>) =>
    Object.groupBy(graph.citations, ({ status }) => status);

  const citationIds = await freshCitingCorpus(count, statuses);
  expect(citationIds.length).toBeGreaterThan(CITATION_ARRIVAL_SETTLE_CAP);
  const before = await graphAfter(citationIds);
  await client.exec(`
    CREATE TEMP TABLE key_reopen_updates (
      affected int CONSTRAINT decision_write_does_not_update_key_citations CHECK (affected = 0)
    );
    GRANT INSERT ON key_reopen_updates TO stella_ingestion;
    CREATE FUNCTION pg_temp.track_key_reopens() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO key_reopen_updates SELECT count(*) FROM changed;
      RETURN NULL;
    END $$;
    CREATE TRIGGER track_key_reopens AFTER UPDATE ON case_law_citations
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
      EXECUTE FUNCTION pg_temp.track_key_reopens();
  `);
  const affected = async () =>
    (
      await client.query<{ affected: number }>(
        "SELECT affected FROM key_reopen_updates",
      )
    ).rows.reduce((sum, row) => sum + row.affected, 0);
  try {
    await write(rows, "off", docketIdentifiers);
    expect(await affected()).toBe(0);
    expect((await graphAfter(citationIds)).citations).toEqual(before.citations);
    await client.exec(
      "ALTER TABLE key_reopen_updates DROP CONSTRAINT decision_write_does_not_update_key_citations",
    );
    const reopened = await drainTestCitationKeyReopens(db);
    expect(reopened.citationIds.toSorted()).toEqual(citationIds.toSorted());
    // Each is reopened once and decided once, in the same page.
    expect(await affected()).toBe(citationIds.length * 2);
    // The pages leave the walk nothing to write, whatever a write's own cap.
    await walkToEnd();
    expect(await affected()).toBe(citationIds.length * 2);
  } finally {
    await client.exec(
      "DROP TRIGGER track_key_reopens ON case_law_citations; DROP FUNCTION pg_temp.track_key_reopens(); DROP TABLE key_reopen_updates",
    );
  }
  expect(
    statusCounts(await graphAfter(citationIds))[
      CITATION_RESOLUTION_STATUS.RESOLVED
    ],
  ).toHaveLength(citationIds.length);
  await walkToEnd();
  const chunk = await graphAfter(citationIds);

  await freshCitingCorpus(count, statuses);
  await writeOneRowAtATime(count);
  // Settlement after each one-row write stays under the cap.
  expect(
    statusCounts(await graphAfter(citationIds))[
      CITATION_RESOLUTION_STATUS.RESOLVED
    ],
  ).toHaveLength(citationIds.length);
  await walkToEnd();
  expect(await graphAfter(citationIds)).toEqual(chunk);

  await freshCitingCorpus(count, statuses);
  await write(rows, "off", docketIdentifiers);
  expect(
    (await drainTestCitationKeyReopens(db)).citationIds.toSorted(),
  ).toEqual(citationIds.toSorted());
  await walkToEnd();
  expect(await graphAfter(citationIds)).toEqual(chunk);

  expect(
    chunk.citations.map(({ status, cited }) => ({ status, cited })),
  ).toEqual(
    rows.flatMap((_, index) =>
      statuses.map(() => ({
        status: CITATION_RESOLUTION_STATUS.RESOLVED,
        cited: caseNumberOf(index),
      })),
    ),
  );
});

test("a decision written inline that another writer staged leaves no reservation active beside its row", async () => {
  const id = decisionAt(0);
  // Another writer staged the decision and is still transferring.
  await stage([id]);
  const result = await write([inlineRow(id, 0)], "canonical");

  expect(result).toEqual({ inserted: [id], declined: [] });
  expect(await intentsOf([id])).toMatchObject([
    { decisionId: id, status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP },
  ]);
});

test("a row whose slug is taken lands under the next slug of its ladder, as do a chunk's own rows sharing one", async () => {
  const ids = DECISION_IDS.slice(0, 3);
  const [taken, sharedFirst, sharedSecond] = ids.toSorted();
  if (
    taken === undefined ||
    sharedFirst === undefined ||
    sharedSecond === undefined
  ) {
    throw new Error("Three decisions are needed");
  }
  // Another decision holds the first row's base slug.
  await db.insert(caseLawDecisions).values({
    id: decisionAt(3),
    sourceId: SOURCE_ID,
    caseNumber: "9 As 9/2009",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    slug: slugOf(taken, caseNumberOf(0), 0),
  });

  // The other two share one case number, so one base slug.
  const shared = caseNumberOf(1);
  const result = await write(
    [
      inlineRow(taken, 0),
      inlineRow(sharedFirst, 1, shared),
      inlineRow(sharedSecond, 2, shared),
    ],
    "canonical",
  );

  expect(result).toEqual({
    inserted: [taken, sharedFirst, sharedSecond],
    declined: [],
  });
  expect((await storedRows(ids)).map(({ id, slug }) => ({ id, slug }))).toEqual(
    [
      { id: taken, slug: slugOf(taken, caseNumberOf(0), 1) },
      // The earlier in id order takes the base slug; the other its next one.
      { id: sharedFirst, slug: slugOf(sharedFirst, shared, 0) },
      { id: sharedSecond, slug: slugOf(sharedSecond, shared, 1) },
    ],
  );
});

test("a row whose every slug is taken is declined as such, beside rows that land", async () => {
  const [crowded, other] = [decisionAt(0), decisionAt(1)];
  await db.insert(caseLawDecisions).values(
    CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map((attempt) => ({
      id: toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
      sourceId: SOURCE_ID,
      caseNumber: `9 As ${attempt}/2009`,
      court: "Nejvyšší správní soud",
      country: "CZE",
      language: "cs",
      slug: slugOf(crowded, caseNumberOf(0), attempt),
    })),
  );

  const result = await write(
    [inlineRow(crowded, 0), inlineRow(other, 1)],
    "canonical",
  );

  expect(result).toEqual({
    inserted: [other],
    declined: [{ decisionId: crowded, reason: "slugs-exhausted" }],
  });
});

test("a chunk skips slugs other decisions gave up, and a row whose every slug was given up is declined as exhausted", async () => {
  const [skipping, crowded] = [decisionAt(0), decisionAt(1)];
  const holders = [
    slugOf(skipping, caseNumberOf(0), 0),
    ...CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map((attempt) =>
      slugOf(crowded, caseNumberOf(1), attempt),
    ),
  ].map((slug, index) => ({
    id: toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
    caseNumber: `9 As ${index}/2009`,
    slug,
  }));
  await db.insert(caseLawDecisions).values(
    holders.map(({ id, caseNumber, slug }) => ({
      id,
      sourceId: SOURCE_ID,
      caseNumber,
      court: "Nejvyšší správní soud",
      country: "CZE",
      language: "cs",
      slug,
    })),
  );
  // Each holder moves on: its old slug is retired, held by no row.
  await db
    .update(caseLawDecisions)
    .set({ slug: sql`${caseLawDecisions.slug} || '-moved'` })
    .where(
      inArray(
        caseLawDecisions.id,
        holders.map(({ id }) => id),
      ),
    );

  const result = await write(
    [inlineRow(skipping, 0), inlineRow(crowded, 1)],
    "canonical",
  );

  // Skipped before the insert, so the trigger never refuses the chunk.
  expect(result).toEqual({
    inserted: [skipping],
    declined: [{ decisionId: crowded, reason: "slugs-exhausted" }],
  });
  expect((await storedRows([skipping])).map(({ slug }) => slug)).toEqual([
    slugOf(skipping, caseNumberOf(0), 1),
  ]);
});

test("a slug a chunk row takes at the same attempt counts as taken, so a row left without slugs is declined as exhausted", async () => {
  const [first, second] = [decisionAt(0), decisionAt(1)].toSorted();
  if (first === undefined || second === undefined) {
    throw new Error("Two decisions are needed");
  }
  // Both share one base slug: the earlier in id order takes it at the
  // first attempt, the attempt at which the other asks for it too.
  const shared = caseNumberOf(0);
  expect(slugOf(second, shared, 0)).toBe(slugOf(first, shared, 0));
  await db.insert(caseLawDecisions).values(
    CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.filter(
      (attempt) => attempt > 0,
    ).map((attempt) => ({
      id: toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
      sourceId: SOURCE_ID,
      caseNumber: `9 As ${attempt}/2009`,
      court: "Nejvyšší správní soud",
      country: "CZE",
      language: "cs",
      slug: slugOf(second, shared, attempt),
    })),
  );

  const result = await write(
    [inlineRow(first, 0, shared), inlineRow(second, 1, shared)],
    "canonical",
  );

  expect(result).toEqual({
    inserted: [first],
    declined: [{ decisionId: second, reason: "slugs-exhausted" }],
  });
});

test("a row whose publisher document another decision holds is declined as identity-held", async () => {
  const [held, other] = [decisionAt(0), decisionAt(1)];
  await db.insert(caseLawDecisions).values({
    id: decisionAt(3),
    sourceId: SOURCE_ID,
    sourceDocumentId: documentOf(held),
    caseNumber: "9 As 9/2009",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    slug: "rozsudek-stored",
  });

  const result = await write(
    [inlineRow(held, 0), inlineRow(other, 1)],
    "canonical",
  );

  expect(result).toEqual({
    inserted: [other],
    declined: [{ decisionId: held, reason: "identity-held" }],
  });
  expect(await storedRows([held])).toEqual([]);
});

test("a held row whose free base slug a chunk row takes at a later attempt stays identity-held", async () => {
  const [held, later] = [decisionAt(0), decisionAt(1)];
  // `later` finds its base slug taken and lands under its next one, which
  // is `held`'s base slug: free when `held` asked for it.
  const laterSlug = slugOf(later, caseNumberOf(1), 1);
  const heldCaseNumber = laterSlug;
  expect(slugOf(held, heldCaseNumber, 0)).toBe(laterSlug);
  const stored = (slug: string, sourceDocumentId?: string) => ({
    id: toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
    sourceId: SOURCE_ID,
    ...(sourceDocumentId === undefined ? {} : { sourceDocumentId }),
    caseNumber: "9 As 9/2009",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    slug,
  });
  await db
    .insert(caseLawDecisions)
    .values([
      stored("rozsudek-stored", documentOf(held)),
      stored(slugOf(later, caseNumberOf(1), 0)),
      ...CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.filter(
        (attempt) => attempt > 0,
      ).map((attempt) => stored(slugOf(held, heldCaseNumber, attempt))),
    ]);

  const result = await write(
    [inlineRow(held, 0, heldCaseNumber), inlineRow(later, 1)],
    "canonical",
  );

  expect(result).toEqual({
    inserted: [later],
    declined: [{ decisionId: held, reason: "identity-held" }],
  });
  expect((await storedRows([later])).map(({ slug }) => slug)).toEqual([
    laterSlug,
  ]);
});

test("a chunk naming one publisher document twice is refused before it writes anything", async () => {
  const [first, second] = [decisionAt(0), decisionAt(1)];
  const twin = inlineRow(second, 1);
  const rows = [
    inlineRow(first, 0),
    { ...twin, row: { ...twin.row, sourceDocumentId: documentOf(first) } },
  ];
  expect(String(await rejectionOf(write(rows, "canonical")))).toContain(
    "A settled decision chunk names a publisher document twice",
  );
  expect(await storedRows([first, second])).toEqual([]);
});

test("an inline row for a decision that already has a row leaves that row's reservation active", async () => {
  const [existingId, insertedId] = [decisionAt(0), decisionAt(1)];
  // The decision's row is in and its new payload is still transferring.
  await stage([existingId]);
  await db.insert(caseLawDecisions).values({
    id: existingId,
    sourceId: SOURCE_ID,
    caseNumber: "9 As 9/2009",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    slug: "rozsudek-stored",
  });

  const result = await write(
    [inlineRow(existingId, 0), inlineRow(insertedId, 1)],
    "canonical",
  );

  expect(result).toEqual({
    inserted: [insertedId],
    declined: [{ decisionId: existingId, reason: "row-exists" }],
  });
  expect(await storedRows([existingId])).toMatchObject([
    { id: existingId, slug: "rozsudek-stored" },
  ]);
  expect(await intentsOf([existingId])).toMatchObject([
    {
      decisionId: existingId,
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
    },
  ]);
});

test("a staged write naming other addresses than its reservation is refused", async () => {
  const ids = DECISION_IDS.slice(0, 2);
  const staged = await stage(ids);
  const [first, second] = stagedRows(staged, ids);
  const firstStaged =
    first?.corpus.type === "staged" ? first.corpus.staged : null;
  const secondStaged =
    second?.corpus.type === "staged" ? second.corpus.staged : null;
  // The first decision's reservation, with the second decision's addresses.
  const mismatched = {
    ...(first ?? panic("No first row")),
    corpus: {
      type: "staged" as const,
      staged: {
        ...(firstStaged ?? panic("No staged write")),
        written: (secondStaged ?? panic("No staged write")).written,
      },
    },
  };
  expect(String(await rejectionOf(write([mismatched], "canonical")))).toContain(
    "A staged claim names other addresses than its reservation",
  );
  expect(await storedRows(ids)).toEqual([]);
});

test("two rows naming one reservation are refused before anything is written", async () => {
  const ids = DECISION_IDS.slice(0, 2);
  const staged = await stage(ids);
  const [owner, other] = stagedRows(staged, ids);
  const borrowed = {
    ...(other ?? panic("No second row")),
    corpus: (owner ?? panic("No first row")).corpus,
  };
  expect(
    String(
      await rejectionOf(write([owner ?? borrowed, borrowed], "canonical")),
    ),
  ).toContain("Two staged claims name one reservation");
  expect(await storedRows(ids)).toEqual([]);
});

test("a row whose reservation cleanup took first is declined and nothing of it is written", async () => {
  const ids = DECISION_IDS.slice(0, 2);
  const staged = await stage(ids);
  const lapsed = decisionAt(1);
  await db
    .update(caseLawCorpusUploadIntents)
    .set({
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
      nextCleanupAt: sql`now()`,
    })
    .where(eq(caseLawCorpusUploadIntents.decisionId, lapsed));

  const result = await write(stagedRows(staged, ids), "canonical");

  expect(result).toEqual({
    inserted: [decisionAt(0)],
    declined: [{ decisionId: lapsed, reason: "reservation-lapsed" }],
  });
  expect((await storedRows(ids)).map(({ id }) => id)).toEqual([decisionAt(0)]);
  expect(await packRefsOf([lapsed])).toEqual([]);
  // Cleanup still owns its share of the pack.
  expect(await intentsOf(ids)).toMatchObject([
    {
      decisionId: lapsed,
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    },
  ]);
});

test("a row meeting a unique key already held is declined and its reservation goes to cleanup at lease end", async () => {
  const ids = DECISION_IDS.slice(0, 2);
  const staged = await stage(ids);
  // Another writer inserted the second decision's row since the stage.
  await db.insert(caseLawDecisions).values({
    id: decisionAt(1),
    sourceId: SOURCE_ID,
    caseNumber: "9 As 9/2009",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    slug: "rozsudek-stored",
  });

  const result = await write(stagedRows(staged, ids), "canonical");

  expect(result).toEqual({
    inserted: [decisionAt(0)],
    declined: [{ decisionId: decisionAt(1), reason: "row-exists" }],
  });
  expect(
    (await storedRows(ids)).map(({ id, slug, textKey }) => ({
      id,
      slug,
      settled: textKey !== null,
    })),
  ).toEqual([
    {
      id: decisionAt(0),
      slug: slugOf(decisionAt(0), caseNumberOf(0), 0),
      settled: true,
    },
    { id: decisionAt(1), slug: "rozsudek-stored", settled: false },
  ]);
  expect(await packRefsOf([decisionAt(1)])).toEqual([]);
  const [released, ...rest] = await intentsOf(ids);
  expect(rest).toEqual([]);
  expect(released).toMatchObject({
    decisionId: decisionAt(1),
    status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
  });
  // Its transfer could still land until the lease ends.
  expect(released?.nextCleanupAt).toEqual(released?.leaseExpiresAt ?? null);
});

test("a decision with no document lands settled from its row alone", async () => {
  const id = decisionAt(0);
  const result = await write([inlineRow(id, 0)], "canonical");

  expect(result).toEqual({ inserted: [id], declined: [] });
  expect(await storedRows([id])).toMatchObject([
    {
      status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      textKey: null,
      sectionsKey: null,
      astKey: null,
      contentHash: null,
      fulltext: null,
      fulltextBytes: null,
    },
  ]);
  expect(await packRefsOf([id])).toEqual([]);
});

test("a document is written inline only where its mode keeps documents in the row", async () => {
  const id = decisionAt(0);
  const withDocument = settledRow(id, 0, { type: "inline" });
  for (const mode of ["dual-write", "canonical"] as const) {
    expect(String(await rejectionOf(write([withDocument], mode)))).toContain(
      "A settled decision chunk writes a document inline",
    );
  }
  expect(await storedRows([id])).toEqual([]);

  expect(await write([withDocument], "off")).toEqual({
    inserted: [id],
    declined: [],
  });
  expect(await storedRows([id])).toMatchObject([
    {
      status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      textKey: null,
      fulltext: textOf(0),
      fulltextBytes: Buffer.byteLength(textOf(0), "utf-8"),
    },
  ]);
});

test("a chunk over one statement's parameter bound is refused before it writes anything", async () => {
  const rows = Array.from({ length: SETTLED_DECISION_CHUNK_MAX + 1 }, (_, i) =>
    inlineRow(toSafeId<"caseLawDecision">(Bun.randomUUIDv7()), i),
  );
  expect(String(await rejectionOf(write(rows, "canonical")))).toContain(
    `exceeds ${SETTLED_DECISION_CHUNK_MAX}`,
  );
  expect(await storedRows(rows.slice(0, 3).map(({ row }) => row.id))).toEqual(
    [],
  );
});

test("a chunk naming a decision twice is refused before it writes anything", async () => {
  const id = decisionAt(0);
  const row = inlineRow(id, 0);
  expect(String(await rejectionOf(write([row, row], "canonical")))).toContain(
    "A settled decision chunk names a decision twice",
  );
  expect(await storedRows([id])).toEqual([]);
});

test("a chunk naming another source's decision is refused before it writes anything", async () => {
  const settled = inlineRow(decisionAt(0), 0);
  const row = {
    ...settled,
    row: {
      ...settled.row,
      sourceId: toSafeId<"caseLawSource">(Bun.randomUUIDv7()),
    },
  };
  expect(String(await rejectionOf(write([row], "canonical")))).toContain(
    "A settled decision chunk names a decision of another source",
  );
  expect(await storedRows([row.row.id])).toEqual([]);
});

test("under its source's projection lock a chunk commits each row with a state in every active generation that routes it", async () => {
  await registerGenerations();
  // Past one projection batch, so the rows are synchronized in two.
  const czech = await stagedChunk(40, "CZE");
  const [polish] = await stagedChunk(1, "POL");
  const chunk = [...czech, polish ?? panic("No Polish row")];
  const ids = chunk.map(({ row }) => row.id);

  // The commit itself is checked: a projectable row with no state in a
  // generation that routes it fails it (`corpus-projection-seeding-guard`).
  const result = await write(chunk, "canonical");

  expect(result.inserted).toEqual(ids);
  expect(
    new Set(
      (await storedRows(ids)).map(({ projectionEpoch }) => projectionEpoch),
    ),
  ).toEqual(new Set([1n]));
  const states = await statesOf(ids);
  // Both whole generations hold every row; the partial one only Czech ones.
  const generationsOf = (id: SafeId<"caseLawDecision">) =>
    states
      .filter(({ entityId }) => entityId === id)
      .map(({ generation }) => generation);
  for (const { row } of czech) {
    expect(generationsOf(row.id)).toEqual([
      "case_law_v11",
      "case_law_v7",
      "case_law_v9",
    ]);
  }
  expect(generationsOf(polish?.row.id ?? panic("No Polish row"))).toEqual([
    "case_law_v11",
    "case_law_v7",
  ]);
  expect(
    new Set(
      states.map(
        ({ desiredAction, desiredEpoch }) => `${desiredAction}@${desiredEpoch}`,
      ),
    ),
  ).toEqual(new Set(["upsert@1"]));
});

/** Each decision's full desired state, content fingerprint included. */
const fullStatesOf = async (
  decisionIds: readonly SafeId<"caseLawDecision">[],
) =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      generation: corpusIndexProjectionStates.generation,
      desiredAction: corpusIndexProjectionStates.desiredAction,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
    })
    .from(corpusIndexProjectionStates)
    .where(inArray(corpusIndexProjectionStates.entityId, [...decisionIds]))
    .orderBy(
      corpusIndexProjectionStates.entityId,
      corpusIndexProjectionStates.generation,
    );

test("the desired states a chunk commits already read what its dependents wrote", async () => {
  await registerGenerations();
  const chunk = await stagedChunk(3, "CZE");
  const ids = chunk.map(({ row }) => row.id);

  const handed: SafeId<"caseLawDecision">[] = [];
  await write(chunk, "canonical", async (tx, inserted) => {
    handed.push(...inserted);
    await tx.insert(caseLawDecisionIdentifiers).values(
      inserted.map((decisionId, index) => ({
        decisionId,
        type: DECISION_IDENTIFIER_TYPES.ECLI,
        value: `ECLI:CZ:NSS:2026:${String(index)}.AS.1.2026.1`,
        normalizedValue: `ecli:cz:nss:2026:${String(index)}.as.1.2026.1`,
      })),
    );
  });
  // The callback saw every new row, in id order, and its writes committed.
  expect(handed).toEqual(ids.toSorted());
  expect(
    await db
      .select({ decisionId: caseLawDecisionIdentifiers.decisionId })
      .from(caseLawDecisionIdentifiers)
      .where(inArray(caseLawDecisionIdentifiers.decisionId, ids)),
  ).toHaveLength(ids.length);
  const committed = await fullStatesOf(ids);
  expect(committed).toHaveLength(ids.length * 3);

  // Deriving the states again from the committed rows changes none of them.
  await runExclusiveCitationGraphTransaction(scopedDb, async (tx) => {
    const lock =
      (await lockActiveCorpusProjectionSourceByIdTx(tx, {
        family: "case_law",
        sourceId: SOURCE_ID,
      })) ?? panic("No active projection source");
    await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock,
      sourceId: SOURCE_ID,
      decisionIds: ids,
    });
  });
  expect(await fullStatesOf(ids)).toEqual(committed);
});

test("under its source's projection lock a declined row gets no state and the row it met keeps its own", async () => {
  const [first, second] = await stagedChunk(2, "CZE");
  if (first === undefined || second === undefined) {
    throw new Error("Two staged rows are needed");
  }
  // The second decision's row is already in, projected at its own epoch
  // before any generation was active.
  await db.insert(caseLawDecisions).values({
    id: second.row.id,
    sourceId: SOURCE_ID,
    caseNumber: "9 As 9/2009",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    slug: "rozsudek-stored",
    projectionEpoch: 7n,
  });
  await registerGenerations();

  const result = await write([first, second], "canonical");

  expect(result.declined).toEqual([
    { decisionId: second.row.id, reason: "row-exists" },
  ]);
  expect(await statesOf([second.row.id])).toEqual([]);
  expect(await storedRows([second.row.id])).toMatchObject([
    { projectionEpoch: 7n },
  ]);
  expect((await statesOf([first.row.id])).length).toBe(3);
});

/**
 * What a US load meets: the serving whole generation, whose USA route is
 * erase-only (set through its one owner, as the operator sets it), and the
 * partial generation the load is built into.
 */
const registerUsLoadGenerations = async () => {
  await db.insert(corpusIndexGenerations).values(
    (
      [
        ["case_law_v11", "serving"],
        ["case_law_v13", "building"],
      ] as const
    ).map(([generation, status]) => ({
      family: "case_law" as const,
      generation,
      cluster: "q09" as const,
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS[generation],
      ),
      status,
    })),
  );
  const set = await db.transaction(
    async (tx) =>
      await setCorpusIndexRouteModeTx(testTransaction(tx), {
        family: "case_law",
        generation: "case_law_v11",
        jurisdiction: "USA",
        mode: "erase-only",
        actor: "operator:test",
        reason: "a US load builds into the partial generation",
      }),
  );
  expect(set.isOk() ? set.value : set.error.message).toEqual({
    before: "upsert",
    after: "erase-only",
    changed: true,
  });
};

/** One `generation@action@epoch` per desired state of the decision. */
const routedStatesOf = (
  states: Awaited<ReturnType<typeof statesOf>>,
  decisionId: SafeId<"caseLawDecision">,
) =>
  states
    .filter(({ entityId }) => entityId === decisionId)
    .map(
      ({ generation, desiredAction, desiredEpoch }) =>
        `${generation}@${desiredAction}@${desiredEpoch}`,
    );

test("a US chunk commits no state into a generation whose USA route is erase-only and an upsert per row into the one that upserts USA", async () => {
  await registerUsLoadGenerations();
  // Past one projection batch, so the rows are synchronized in two.
  const chunk = await stagedChunk(40, "USA");
  const ids = chunk.map(({ row }) => row.id);

  // The commit is checked by the seeding guard: a settled US row with no
  // state in v11 commits only because v11's USA route is erase-only.
  const result = await write(chunk, "canonical");

  expect(result).toEqual({ inserted: ids, declined: [] });
  const states = await statesOf(ids);
  expect(
    states.filter(
      ({ generation, desiredAction }) =>
        generation === "case_law_v11" && desiredAction !== "erase",
    ),
  ).toEqual([]);
  for (const id of ids) {
    expect(routedStatesOf(states, id)).toEqual(["case_law_v13@upsert@1"]);
  }

  // The guard is live in this database and still expects v11 to hold every
  // jurisdiction it upserts: a settled Czech decision with no state in it
  // fails its commit.
  const committed = await db
    .transaction(async (tx) => {
      await tx.insert(caseLawDecisions).values({
        id: toSafeId<"caseLawDecision">(Bun.randomUUIDv7()),
        sourceId: SOURCE_ID,
        caseNumber: "9 As 9/2009",
        court: "Nejvyšší správní soud",
        country: "CZE",
        language: "cs",
        slug: "rozsudek-unprojected",
      });
    })
    .then(() => "committed")
    .catch(String);
  expect(committed).toContain(
    "committed with no desired state in active generation case_law_v11",
  );
});

test("an erase-only USA route leaves a chunk's Czech row its upsert in the same whole generation", async () => {
  await registerUsLoadGenerations();
  const us = await stagedChunk(3, "USA");
  const [czech] = await stagedChunk(1, "CZE");
  const czechRow = czech ?? panic("No Czech row");
  const chunk = [...us, czechRow];
  const ids = chunk.map(({ row }) => row.id);

  const result = await write(chunk, "canonical");

  expect(result).toEqual({ inserted: ids, declined: [] });
  const states = await statesOf(ids);
  // The mode is per jurisdiction: v11 still upserts the Czech row, and v13,
  // which records only US decisions, holds none of it.
  expect(routedStatesOf(states, czechRow.row.id)).toEqual([
    "case_law_v11@upsert@1",
  ]);
  for (const { row } of us) {
    expect(routedStatesOf(states, row.id)).toEqual(["case_law_v13@upsert@1"]);
  }
});
