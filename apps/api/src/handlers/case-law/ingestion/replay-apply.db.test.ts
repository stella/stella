import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import {
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_ABSENCE_SCHEMA_VERSION,
  DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY,
  TEXT_ABSENCE_REASONS,
} from "@stll/api-contract/case-law-text-field";
import { DECISION_DOCUMENT_ROLE } from "@stll/api-contract/decision-document-role";
import { EU_ECJ_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/eu-ecj.metadata-urls";
import { PL_KIO_DOCUMENT_REJECTION } from "@stll/case-law-adapters/pl-kio-response-budget";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
  STORED_RAW_REPLAY_STATUS,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SourceAdapter,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { approveMetadataUrls } from "@stll/case-law-ingestion-core/metadata-urls";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { READ_OUTCOME_METADATA_KEY } from "@stll/case-law-ingestion-core/read-outcome";
import { RTF_RESIDUE_RULE_ID } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { assertProperty } from "@stll/property-testing";
import { createSha256 } from "@stll/sha256/node";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCitations,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawIndexJobs,
  caseLawSources,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  relations,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { euEcjAdapter } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  assemblePlKioDecision as uncheckedAssemblePlKioDecision,
  plKioAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/pl-kio";
import {
  assembleSkCourtsDecision,
  skCourtsAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/sk-courts";
import { CASE_LAW_CITATION_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import { caseLawCanonicalPayload } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_REJECTION_POLICY,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
  replayRowResult,
  UNVISITED_NAMED_REASON,
} from "@/api/handlers/case-law/ingestion/replay";
import type {
  ReplayCaseLawSourceOptions,
  ReplayRejectionPolicy,
  ReplayRowReport,
  ReplayRowResult,
} from "@/api/handlers/case-law/ingestion/replay";
import { replayFailure } from "@/api/handlers/case-law/ingestion/replay-failure";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  presentTextField,
  splitStoredDecisionTextMetadata,
  storeDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { readCaseLawVisibilityRevisionTx } from "@/api/lib/case-law/visibility-revision";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { CorpusPackError } from "@/api/lib/legal-search/corpus-pack";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-storage";
import { writeCaseLawWithdrawalTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import { HELD_DECISION_MATCH_BASIS } from "@/api/lib/legal-search/held-decision-attachment-values";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import {
  openRawSourceWriteWindow,
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { captureSkDocumentRaw } from "@/api/lib/legal-search/sk-document-raw";
import { S3ObjectBudgetError } from "@/api/lib/s3";
import { storeIngestedProjection } from "@/api/tests/helpers/case-law-ingested-row";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { memorySkDocumentRawStorage } from "@/api/tests/helpers/sk-document-raw-storage";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const assemblePlKioDecision = guardParser(uncheckedAssemblePlKioDecision);

// A writing replay, through the same `processDecision` a crawl feeds.
//
// Two properties are asserted here that the module cannot state on its own:
// the pipeline really does write the re-parsed payload, and a second run over
// an unchanged payload reaches a fixed point instead of rewriting the row
// again.
//
// The raw-payload upload runs against an in-process object store, so the
// object itself is the assertion. Its key matters: the pipeline writes that
// key onto the row, so an upload keyed on anything other than the payload's
// own hash would move the row's pointer at the object it names.

let fake: FakeS3;

beforeEach(() => {
  decisionUpdates.length = 0;
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

const decisionUpdates: string[] = [];
const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
    logger: {
      logQuery: (query) => {
        if (/^update "case_law_decisions"/iu.test(query)) {
          decisionUpdates.push(query);
        }
      },
    },
  });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const scopedDb: ScopedDb = async (callback) =>
  await transactionScopedDb(db)(callback);

const STORED_PAYLOAD =
  "<html><body>the payload the ingest stored</body></html>";
const STORED_KEY_PLACEHOLDER = "case-law/raw/legacy/placeholder";
/**
 * Carries a citation the extractor recognises, so the assertions can show
 * that going through the pipeline re-derives the citation graph from the
 * re-parsed text rather than leaving the old rows in place.
 */
const NEW_PARSER_TEXT =
  "What the new parser draws out of the stored payload, citing C-283/81.";

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);

afterAll(async () => {
  await client.close();
});

const stubAdapter = (
  reparse: NonNullable<SourceAdapter["reparseStoredRaw"]>,
): SourceAdapter => ({
  key: ADAPTER_KEYS.EU_ECJ,
  documentStage: "inline",
  observeDocumentStage: async ({ fetchPage }) => await fetchPage(),
  sourceFields: { status: "declared", fields: {}, listSourceFields: () => [] },
  sourceSurfaces: { surfaces: {} },
  name: "replay apply stub",
  country: "EU",
  language: "en",
  minRequestIntervalMs: 0,
  fetchPage: async () => {
    throw new Error("a replay must never fetch from the publisher");
  },
  getTotalCount: async () => {
    throw new Error("a replay must never fetch from the publisher");
  },
  reconciliation: {
    heldRequiresDetail: false,
    revisionOf: (payload) => payload,
    firstSlice: "1970-01-01",
    sliceOf: () => "1970-01-01",
    nextSlice: () => null,
    previousSlice: () => null,
    tipWindowDays: 1,
    listSlicePage: async () => {
      throw new Error("a replay must never list the publisher");
    },
    buildDecision: async () => {
      throw new Error("a replay must never build from publisher data");
    },
  },
  reparseStoredRaw: reparse,
});

/** Stands in for a parser that draws different text out of the payload. */
const textChangingAdapter = stubAdapter((stored) => ({
  type: "parsed",
  result: plainTextIngestionResult({
    caseNumber: stored.caseNumber,
    court: stored.court,
    country: "EU",
    language: stored.language,
    ...splitStoredDecisionTextMetadata(stored.metadata),
    rawHash: "hash-from-the-new-parser",
    parserVersion: 5,
    fulltext: NEW_PARSER_TEXT,
    documentAst: EMPTY_AST,
  }),
}));

test("only a proved older spelling rewrites an attached docket", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const collectionId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values([
    { id: sourceId, adapterKey: ADAPTER_KEYS.CZ_UOHS, name: "ÚOHS" },
    { id: collectionId, adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA, name: "Sbírka" },
  ]);
  const id = createSafeId<"caseLawDecision">();
  const identity = {
    court: "Úřad pro ochranu hospodářské soutěže",
    country: "CZE",
    language: "cs",
    sourceDocumentId: "12345",
  } as const;
  const prior = "S0123&#x2F;2021";
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    ...identity,
    caseNumber: prior,
    sourceRawS3Key: STORED_KEY_PLACEHOLDER,
    sourceRawContentType: "text/html",
    sourceHash: "prior",
    metadata: {},
  });
  await db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: collectionId,
    sourceDocumentId: "9586",
    hostDecisionId: id,
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    sourceHash: "0".repeat(64),
    observedAt: new Date("2021-06-10"),
    observationOrder: 1n,
    sourceRawS3Key: "case-law/raw/collection/9586",
  });
  const read = async () =>
    await db.select().from(caseLawDecisions).where(eq(caseLawDecisions.id, id));
  const attachment = async () =>
    await db
      .select()
      .from(caseLawHeldDecisionAttachments)
      .where(eq(caseLawHeldDecisionAttachments.sourceId, collectionId));
  const before = await read();
  const held = await attachment();
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (!sourceLease) {
    panic("Expected a free source lease");
  }
  const result = plainTextIngestionResult({
    ...identity,
    caseNumber: "S0123/2021",
    rawHash: "changed",
    parserVersion: 5,
    fulltext: NEW_PARSER_TEXT,
    documentAst: EMPTY_AST,
    ...splitStoredDecisionTextMetadata({}),
  });
  const run = async (proof: { legacyCaseNumber?: string }) => {
    const rows: ReplayRowReport[] = [];
    await replayCaseLawSource({
      adapter: stubAdapter(() => ({ type: "parsed", result, ...proof })),
      scopedDb,
      sourceId,
      sourceLease,
      fieldPreview: false,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      bound: { type: "all" },
      pageSize: 10,
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      recordRow: async (row) => {
        rows.push(row);
        await Promise.resolve();
      },
    });
    return rows;
  };
  try {
    expect(await run({})).toMatchObject([
      {
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: "identity-mismatch",
        detail: expect.stringContaining("attached record"),
      },
    ]);
    expect(await read()).toEqual(before);
    expect(await attachment()).toEqual(held);
    expect(await run({ legacyCaseNumber: prior })).toMatchObject([
      { outcome: REPLAY_ROW_OUTCOME.APPLIED },
    ]);
    expect(await read()).toMatchObject([
      { id, caseNumber: result.caseNumber, fulltext: NEW_PARSER_TEXT },
    ]);
    expect(await attachment()).toEqual(held);
  } finally {
    await sourceLease.release();
  }
});

test("a writing replay goes through the pipeline, and replaying again converges", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-apply-${sourceId}`,
    name: "replay apply fixture",
  });
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "C-9/26",
    court: "Court of Justice",
    country: "EU",
    language: "en",
    sourceRawS3Key: STORED_KEY_PLACEHOLDER,
    sourceRawContentType: "application/xhtml+xml",
    sourceHash: "hash-before-the-parser-changed",
    metadata: { celex: "62026CJ0009" },
  });

  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }

  const adapter = textChangingAdapter;
  const replay = async () =>
    await replayCaseLawSource({
      fieldPreview: false,
      adapter,
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      sourceLease,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });

  const first = await replay();
  if (first.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(first.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);

  // The payload the replay read landed under its own content hash, in the
  // decision's own prefix, byte for byte, and under the media type the row
  // recorded. A re-parse that returned no payload would otherwise clear the
  // row's pointer to it.
  const hasher = createSha256();
  hasher.update(STORED_PAYLOAD);
  const contentAddressedKey = `case-law/raw/${sourceId}/documents/${id}/payloads/${hasher.digest("hex")}`;
  const stored = fake.objects.get(
    `${envBase.S3_BUCKET}/${contentAddressedKey}`,
  );
  expect(new TextDecoder().decode(stored?.bytes)).toBe(STORED_PAYLOAD);
  // The charset parameter is the client's; the media type is the row's, and
  // it is what a later read of this object reports.
  expect(stored?.contentType).toMatch(/^application\/xhtml\+xml\b/u);
  expect(fake.objects.size).toBe(1);

  // The pipeline's own write: payload, source hash, the raw-payload pointer
  // and the observation watermark.
  const [applied] = await db
    .select({
      fulltext: caseLawDecisions.fulltext,
      sourceHash: caseLawDecisions.sourceHash,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
      observationOrder: caseLawDecisions.sourceObservationOrder,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  expect(applied).toEqual({
    fulltext: NEW_PARSER_TEXT,
    sourceHash: "hash-from-the-new-parser",
    sourceRawS3Key: contentAddressedKey,
    observationOrder: 1n,
  });

  await db
    .update(caseLawDecisions)
    .set({ parserVersion: 1 })
    .where(eq(caseLawDecisions.id, id));
  const [beforeUnchanged] = await db
    .select({
      contentHash: caseLawDecisions.contentHash,
      projectionEpoch: caseLawDecisions.projectionEpoch,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  if (beforeUnchanged === undefined) {
    panic("Expected the replayed decision to remain stored");
  }
  const desiredBeforeUnchanged = await db
    .select()
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, id));

  // Equal output still establishes the target parser's exact input proof.
  const second = await replay();
  if (second.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);

  const [converged] = await db
    .select({
      contentHash: caseLawDecisions.contentHash,
      fulltext: caseLawDecisions.fulltext,
      parserVersion: caseLawDecisions.parserVersion,
      parsedSourceHash: caseLawDecisions.parsedSourceHash,
      parsedSourceHashVersion: caseLawDecisions.parsedSourceHashVersion,
      parsedSourceRawS3Key: caseLawDecisions.parsedSourceRawS3Key,
      projectionEpoch: caseLawDecisions.projectionEpoch,
      sourceHash: caseLawDecisions.sourceHash,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
      observationOrder: caseLawDecisions.sourceObservationOrder,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  expect(converged).toEqual({
    contentHash: beforeUnchanged.contentHash,
    fulltext: NEW_PARSER_TEXT,
    parserVersion: 5,
    parsedSourceHash: "hash-from-the-new-parser",
    parsedSourceHashVersion: 0,
    parsedSourceRawS3Key: contentAddressedKey,
    projectionEpoch: beforeUnchanged.projectionEpoch,
    sourceHash: "hash-from-the-new-parser",
    sourceRawS3Key: contentAddressedKey,
    observationOrder: 2n,
  });
  const beforeThird = await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  const updatesBeforeThird = decisionUpdates.length;
  const third = await replay();
  if (third.type !== "ran") {
    panic("Expected the proved replay to run");
  }
  expect(third.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
  expect(decisionUpdates.slice(updatesBeforeThird)).toEqual([]);
  expect(
    await db.select().from(caseLawDecisions).where(eq(caseLawDecisions.id, id)),
  ).toEqual(beforeThird);
  expect(
    await db
      .select()
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, id)),
  ).toEqual(desiredBeforeUnchanged);
  // A converged replay re-reads the payload but has nothing to store: the
  // key the row already records names an object with these exact bytes.
  expect(fake.requests.filter(({ method }) => method === "PUT")).toHaveLength(
    1,
  );

  // Citation extraction ran on the re-parsed text: the reason a replay goes
  // through the pipeline instead of writing the payload columns itself.
  const citations = await db
    .select({ citationText: caseLawCitations.citationText })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.citingDecisionId, id));
  expect(citations.map(({ citationText }) => citationText)).toEqual([
    "C-283/81",
  ]);

  // A matching stored hash does not settle a row whose mirror still awaits
  // repair: only the write pipeline repairs it.
  await db
    .update(caseLawDecisions)
    .set({
      parserVersion: 1,
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
    })
    .where(eq(caseLawDecisions.id, id));
  const pending = await replay();
  if (pending.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(pending.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(0);
  expect(pending.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);

  await sourceLease.release();
});

// A parser that restructures a document without changing its words is the
// ordinary shape of a parser improvement, and it moves neither the source
// hash (the publisher's bytes are the stored ones) nor the flattened text.
// A replay keyed on the source hash alone would call this "unchanged" and
// apply none of it — which would leave the tool unable to perform the
// migration it exists for.
const RESTRUCTURED_TEXT = "Alpha. Beta.";

const astWithBlocks = (blocks: DocumentAst["blocks"]): DocumentAst => ({
  version: 1,
  source: {
    system: ADAPTER_KEYS.EU_ECJ,
    documentId: "restructure",
    webUrl: "https://example.test/web",
    printUrl: "",
  },
  metadata: {
    caseNumber: "C-10/26",
    ecli: null,
    court: "Court of Justice",
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks,
});

const paragraph = (id: string, text: string) => ({
  id,
  anchorId: id,
  type: "paragraph" as const,
  inlines: [{ type: "text" as const, text }],
  plainText: text,
});

/** One paragraph carrying both sentences. */
const FLAT_AST = astWithBlocks([paragraph("b1", RESTRUCTURED_TEXT)]);
/** The same words, split the way an improved parser would split them. */
const STRUCTURED_AST = astWithBlocks([
  paragraph("b1", "Alpha."),
  paragraph("b2", "Beta."),
]);

const STORED_SECTIONS: DecisionSection[] = [
  { index: 0, type: "unknown", title: null, text: RESTRUCTURED_TEXT },
];

test("a restructure the flattened text does not show is still applied", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-restructure-${sourceId}`,
    name: "replay restructure fixture",
  });
  const id = createSafeId<"caseLawDecision">();
  const storedMetadata = { celex: "62026CJ0010" };
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "C-10/26",
    court: "Court of Justice",
    country: "EU",
    language: "en",
    fulltext: RESTRUCTURED_TEXT,
    sections: STORED_SECTIONS,
    documentAst: FLAT_AST,
    parserVersion: 3,
    sourceRawS3Key: STORED_KEY_PLACEHOLDER,
    sourceRawContentType: "application/xhtml+xml",
    sourceHash: "hash-that-does-not-move",
    metadata: storedMetadata,
  });

  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }

  // Everything the source hash covers is identical to what is stored: same
  // hash, same metadata, same flattened text, same sections, same parser
  // version. Only the structure moved.
  const restructuringAdapter = stubAdapter((stored) => ({
    type: "parsed",
    result: plainTextIngestionResult({
      caseNumber: stored.caseNumber,
      court: stored.court,
      country: "EU",
      language: stored.language,
      ...splitStoredDecisionTextMetadata(stored.metadata),
      rawHash: "hash-that-does-not-move",
      fulltext: RESTRUCTURED_TEXT,
      sections: STORED_SECTIONS,
      documentAst: STRUCTURED_AST,
      parserVersion: 3,
    }),
  }));

  const run = await replayCaseLawSource({
    fieldPreview: false,
    adapter: restructuringAdapter,
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () =>
      await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
    sourceLease,
    bound: { type: "at-most", limit: 10 },
    pageSize: 10,
  });

  if (run.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(0);

  const [rewritten] = await db
    .select({
      documentAst: caseLawDecisions.documentAst,
      fulltext: caseLawDecisions.fulltext,
      sourceHash: caseLawDecisions.sourceHash,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  expect(rewritten).toEqual({
    documentAst: STRUCTURED_AST,
    fulltext: RESTRUCTURED_TEXT,
    sourceHash: "hash-that-does-not-move",
  });

  // And it still converges: the row now holds the structure the parser
  // produces, so a second pass has nothing to write.
  const second = await replayCaseLawSource({
    fieldPreview: false,
    adapter: restructuringAdapter,
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () =>
      await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
    sourceLease,
    bound: { type: "at-most", limit: 10 },
    pageSize: 10,
  });
  if (second.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);

  await sourceLease.release();
});

// A hardened parser can decide that what a row holds was never a document —
// a page the publisher served where a decision would be. Re-parsing such a
// row yields no result, so the pipeline has nothing to write over it and the
// text stands until something takes it back.
const noDocumentAdapter = stubAdapter(() => ({
  type: "rejected",
  rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
  detail: "no fulltext parsed from the stored payload",
}));

// What an adapter answers when the envelope names a document object that
// object storage does not hold.
const metadataOnlyAdapter = stubAdapter(() => ({
  type: "rejected",
  rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
  status: STORED_RAW_REPLAY_STATUS.METADATA_ONLY,
  detail: "the stored record has no document object for document",
}));

const STORED_PAGE_TEXT = "Site navigation, contact options and a footer.";

type WithdrawFixture = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
};

const insertRowHoldingAPage = async ({
  label,
  caseNumber = "C-11/26",
  intoSource,
}: {
  label: string;
  caseNumber?: string;
  /** Put the row on an existing source, to walk several in one run. */
  intoSource?: SafeId<"caseLawSource">;
}): Promise<WithdrawFixture> => {
  const sourceId = intoSource ?? createSafeId<"caseLawSource">();
  if (intoSource === undefined) {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `replay-${label}-${sourceId}`,
      name: `replay ${label} fixture`,
    });
  }
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber,
    court: "Court of Justice",
    country: "EU",
    language: "ga",
    fulltext: STORED_PAGE_TEXT,
    sections: [
      { index: 0, type: "unknown", title: null, text: STORED_PAGE_TEXT },
    ],
    sourceRawS3Key: STORED_KEY_PLACEHOLDER,
    sourceRawContentType: "application/xhtml+xml",
    sourceHash: "hash-of-the-page-that-was-stored",
    metadata: { celex: "62026CJ0011" },
  });
  return { id, sourceId };
};

const withdrawingReplay = async ({
  sourceId,
  sourceLease,
  rejectionPolicy,
  withdraw,
}: {
  sourceId: SafeId<"caseLawSource">;
  sourceLease: CaseLawSourceIngestionLease | null;
  rejectionPolicy: ReplayRejectionPolicy;
  /** Stands in for the withdrawal when the branch under test is its result. */
  withdraw?: ReplayCaseLawSourceOptions["withdraw"];
}) =>
  await replayCaseLawSource({
    fieldPreview: false,
    adapter: noDocumentAdapter,
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () =>
      await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
    sourceLease,
    bound: { type: "at-most", limit: 10 },
    pageSize: 10,
    rejectionPolicy,
    ...(withdraw === undefined ? {} : { withdraw }),
  });

const storedDocumentOf = async (id: SafeId<"caseLawDecision">) => {
  const [row] = await db
    .select({
      fulltext: caseLawDecisions.fulltext,
      sections: caseLawDecisions.sections,
      documentAst: caseLawDecisions.documentAst,
      contentHash: caseLawDecisions.contentHash,
      caseNumber: caseLawDecisions.caseNumber,
      metadata: caseLawDecisions.metadata,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  return row;
};

test.each([
  REPLAY_REJECTION_POLICY.REPORT,
  REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
])(
  "missing stored document capture keeps the text and the read outcome under the %s policy",
  async (rejectionPolicy) => {
    const readOutcome = { type: "refused", scope: "document", status: 403 };
    const { id, sourceId } = await insertRowHoldingAPage({
      label: "metadata-only",
    });
    await db
      .update(caseLawDecisions)
      .set({
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        metadata: {
          celex: "62026CJ0011",
          [READ_OUTCOME_METADATA_KEY]: readOutcome,
        },
      })
      .where(eq(caseLawDecisions.id, id));
    const before = await storedDocumentOf(id);
    expect(before).toMatchObject({
      fulltext: STORED_PAGE_TEXT,
      metadata: { [READ_OUTCOME_METADATA_KEY]: readOutcome },
    });
    const sourceLease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId,
    });
    if (sourceLease === null) {
      panic("Expected a source ingestion lease for metadata-only replay");
    }
    try {
      const run = await replayCaseLawSource({
        fieldPreview: false,
        adapter: metadataOnlyAdapter,
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: async () =>
          new TextEncoder().encode(
            encodeSourceRawEnvelope({
              listing: JSON.stringify({
                documentId: "7964d54e-6708-48e9-92cc-5cc400aab1e3",
                mkRSAPNumberOfFile: "PL. ÚS 4/2020",
                mkDateOfDecision: "03/12/2020 00:00:00",
                mkFormOfDecision: "Nález",
              }),
            }),
          ),
        sourceLease,
        bound: { type: "at-most", limit: 10 },
        pageSize: 10,
        rejectionPolicy,
      });
      if (run.type !== "ran") {
        panic("Expected metadata-only replay to run");
      }
      expect(run.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
      expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(0);
      expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]).toBe(0);
      expect(
        run.report.rejections[STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA],
      ).toBe(1);
      expect(await storedDocumentOf(id)).toEqual(before);
    } finally {
      await sourceLease.release();
    }
  },
);

test("a row that re-parses to no document keeps its text unless asked", async () => {
  const { id, sourceId } = await insertRowHoldingAPage({ label: "rejected" });
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }

  const run = await withdrawingReplay({
    sourceId,
    sourceLease,
    rejectionPolicy: REPLAY_REJECTION_POLICY.REPORT,
  });
  if (run.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }

  // The default: a re-parse that finds nothing is reported, not acted on.
  // Most such rejections are the replay failing to read the row, and a run
  // that emptied rows on that reading would be unrecoverable.
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(0);
  expect((await storedDocumentOf(id))?.fulltext).toBe(STORED_PAGE_TEXT);

  await sourceLease.release();
});

test("an adapter's text-rule refusal keeps the stored text even when rejected-document withdrawal is enabled", async () => {
  const { id, sourceId } = await insertRowHoldingAPage({
    label: "rule-refused",
  });
  const before = await storedDocumentOf(id);
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    panic("Expected the source ingestion lease to be free");
  }
  try {
    const run = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter(() => ({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
        refusedTextRule: RTF_RESIDUE_RULE_ID,
        detail: "the text layer carries residue the text rules refuse",
      })),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      sourceLease,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
      rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
    });
    if (run.type !== "ran") {
      panic("Expected the capable adapter to run");
    }
    expect(run.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
    expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(0);
    expect(run.report.problems).toEqual([
      expect.objectContaining({
        id,
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
        refusedTextRule: RTF_RESIDUE_RULE_ID,
      }),
    ]);
    expect(await storedDocumentOf(id)).toEqual(before);
  } finally {
    await sourceLease.release();
  }
});

test("a file whose pages do not settle its text keeps the stored text even when rejected-document withdrawal is enabled", async () => {
  const { id, sourceId } = await insertRowHoldingAPage({
    label: "unsettled-file",
  });
  const before = await storedDocumentOf(id);
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    panic("Expected the source ingestion lease to be free");
  }
  try {
    const run = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter(() => ({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
        detail: "the drawing does not settle the text of page 1 (5 letters)",
      })),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      sourceLease,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
      rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
    });
    if (run.type !== "ran") {
      panic("Expected the capable adapter to run");
    }
    expect(run.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
    expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(0);
    expect(run.report.problems).toEqual([
      expect.objectContaining({
        id,
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
      }),
    ]);
    expect(await storedDocumentOf(id)).toEqual(before);
  } finally {
    await sourceLease.release();
  }
});

test.each([
  {
    fault: "text-refused",
    outcome: REPLAY_ROW_OUTCOME.REJECTED,
    recordedAs: {
      outcome: REPLAY_ROW_OUTCOME.REJECTED,
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      refusedTextRule: RTF_RESIDUE_RULE_ID,
    },
  },
  {
    fault: "adapter-threw",
    outcome: REPLAY_ROW_OUTCOME.FAILED,
    recordedAs: {
      outcome: REPLAY_ROW_OUTCOME.FAILED,
      failure: replayFailure("adapter-exception"),
    },
  },
] as const)(
  "a writing replay records a row whose adapter fails ($fault), keeps its document, and applies the rows after it",
  async ({ fault, outcome, recordedAs }) => {
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `replay-refused-text-${sourceId}`,
      name: "replay refused text fixture",
    });
    const rows = [71, 72, 73].map((n) => ({
      id: createSafeId<"caseLawDecision">(),
      caseNumber: `C-${n}/26`,
      sourceDocumentId: `https://publisher.example/decisions/${n}`,
    }));
    for (const row of rows) {
      await db.insert(caseLawDecisions).values({
        ...row,
        sourceId,
        court: "Court of Justice",
        country: "EU",
        language: "ga",
        fulltext: STORED_PAGE_TEXT,
        sections: [
          { index: 0, type: "unknown", title: null, text: STORED_PAGE_TEXT },
        ],
        sourceRawS3Key: STORED_KEY_PLACEHOLDER,
        sourceRawContentType: "application/xhtml+xml",
        sourceHash: "hash-of-the-page-that-was-stored",
        metadata: { celex: `62026CJ00${row.caseNumber.slice(2, 4)}` },
      });
    }
    const [first, refused, last] = rows;
    if (first === undefined || refused === undefined || last === undefined) {
      panic("Expected three fixture rows");
    }
    const before = await storedDocumentOf(refused.id);

    // The middle row's stored document yields a text layer carrying control
    // characters; the adapter quarantines it under a placeholder docket and
    // vouches for the stored one, as a source keyed by its publisher document
    // does.
    // Or the adapter throws on it, as one handed a payload it cannot read.
    const adapter = stubAdapter((stored) => {
      if (
        fault === "adapter-threw" &&
        stored.caseNumber === refused.caseNumber
      ) {
        throw new TypeError("payload has no judgment body");
      }
      const result = plainTextIngestionResult({
        caseNumber: stored.caseNumber,
        court: stored.court,
        country: "EU",
        language: stored.language,
        ...(stored.sourceDocumentId === null
          ? {}
          : { sourceDocumentId: stored.sourceDocumentId }),
        ...splitStoredDecisionTextMetadata(stored.metadata),
        rawHash: `hash-from-the-new-parser-${stored.caseNumber}`,
        parserVersion: 5,
        fulltext:
          stored.caseNumber === refused.caseNumber
            ? "Breith\u0001 \u0002 from an encoded text layer"
            : NEW_PARSER_TEXT,
        documentAst: EMPTY_AST,
      });
      return {
        type: "parsed",
        result,
        ...(result.caseNumber === stored.caseNumber
          ? {}
          : { legacyCaseNumber: stored.caseNumber }),
      };
    });
    const sourceLease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId,
    });
    if (sourceLease === null) {
      panic("Expected the source ingestion lease to be free");
    }
    try {
      const recorded: ReplayRowReport[] = [];
      const run = await replayCaseLawSource({
        fieldPreview: false,
        adapter,
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: async () =>
          await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
        sourceLease,
        bound: { type: "all" },
        pageSize: 10,
        // Withdrawal is asked for: the refusal must still keep the document.
        rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
        recordRow: async (row) => {
          recorded.push(row);
          await Promise.resolve();
        },
      });
      if (run.type !== "ran") {
        panic("Expected the capable adapter to run");
      }
      expect(run.report.haltReason).toBeNull();
      expect(run.report.visited).toBe(3);
      expect(run.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(2);
      expect(run.report.outcomes[outcome]).toBe(1);
      expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(0);
      expect(recorded.find(({ id }) => id === refused.id)).toMatchObject(
        recordedAs,
      );
      expect(await storedDocumentOf(refused.id)).toEqual(before);
      expect((await storedDocumentOf(first.id))?.fulltext).toBe(
        NEW_PARSER_TEXT,
      );
      expect((await storedDocumentOf(last.id))?.fulltext).toBe(NEW_PARSER_TEXT);
    } finally {
      await sourceLease.release();
    }
  },
);

test("a row whose write fails ends the walk behind it, whatever the failure's class", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-write-fails-${sourceId}`,
    name: "replay failing write fixture",
  });
  const rows = [81, 82, 83].map((n) => ({
    id: createSafeId<"caseLawDecision">(),
    caseNumber: `C-${n}/26`,
    sourceDocumentId: `https://publisher.example/decisions/${n}`,
  }));
  for (const row of rows) {
    await db.insert(caseLawDecisions).values({
      ...row,
      sourceId,
      court: "Court of Justice",
      country: "EU",
      language: "ga",
      fulltext: STORED_PAGE_TEXT,
      sections: [
        { index: 0, type: "unknown", title: null, text: STORED_PAGE_TEXT },
      ],
      sourceRawS3Key: STORED_KEY_PLACEHOLDER,
      sourceRawContentType: "application/xhtml+xml",
      sourceHash: "hash-of-the-page-that-was-stored",
      metadata: { celex: `62026CJ00${row.caseNumber.slice(2, 4)}` },
    });
  }
  const [first, failing, last] = rows;
  if (first === undefined || failing === undefined || last === undefined) {
    panic("Expected three fixture rows");
  }
  const before = await storedDocumentOf(failing.id);
  let failNextMark = false;
  const adapter = stubAdapter((stored) => {
    // The next lease check is the one the middle row's write makes first.
    failNextMark = stored.caseNumber === failing.caseNumber;
    return {
      type: "parsed",
      result: plainTextIngestionResult({
        caseNumber: stored.caseNumber,
        court: stored.court,
        country: "EU",
        language: stored.language,
        ...(stored.sourceDocumentId === null
          ? {}
          : { sourceDocumentId: stored.sourceDocumentId }),
        ...splitStoredDecisionTextMetadata(stored.metadata),
        rawHash: `hash-from-the-new-parser-${stored.caseNumber}`,
        parserVersion: 5,
        fulltext: NEW_PARSER_TEXT,
        documentAst: EMPTY_AST,
      }),
    };
  });
  const lease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (lease === null) {
    panic("Expected the source ingestion lease to be free");
  }
  // The write throws, carrying a class that is the row's when a read
  // reports it: inside a write it still ends the walk.
  const sourceLease = {
    ...lease,
    beforeDatabaseMark: async () => {
      if (failNextMark) {
        failNextMark = false;
        throw new Error("write could not proceed", {
          cause: new S3ObjectBudgetError({
            message: "object past the ceiling",
            key: "fixture/raw",
            declaredBytes: 101,
            maxBytes: 100,
          }),
        });
      }
      await lease.beforeDatabaseMark();
    },
  };
  try {
    const recorded: ReplayRowReport[] = [];
    const run = await replayCaseLawSource({
      fieldPreview: false,
      adapter,
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      sourceLease,
      bound: { type: "all" },
      pageSize: 10,
      recordRow: async (row) => {
        recorded.push(row);
        await Promise.resolve();
      },
    });
    if (run.type !== "ran") {
      panic("Expected the capable adapter to run");
    }
    expect(run.report.haltReason).toContain(failing.caseNumber);
    expect(run.report.failure).toEqual(replayFailure("stored-raw-too-large"));
    expect(run.report.resumeAfter).toBe(first.id);
    expect(run.report.outcomes[REPLAY_ROW_OUTCOME.FAILED]).toBe(0);
    expect(recorded.map(({ id }) => id)).toEqual([first.id]);
    expect(await storedDocumentOf(failing.id)).toEqual(before);
    expect((await storedDocumentOf(first.id))?.fulltext).toBe(NEW_PARSER_TEXT);
    expect((await storedDocumentOf(last.id))?.fulltext).toBe(STORED_PAGE_TEXT);
  } finally {
    await lease.release();
  }
});

test("a re-parse its parsing budget refuses keeps the stored text and records the refusal", async () => {
  // A real procurement ruling whose markup the adapter's DOM allocation
  // budget refuses. A row stored with text before the budget existed
  // re-parses to a ruling with no document; the pipeline keeps the stored
  // one (`preserveStoredDocument` in pipeline/decision-plan.ts) and the
  // refusal is recorded on the row as the document status.
  const fixture = (name: string) =>
    Bun.file(new URL(`adapters/__fixtures__/${name}`, import.meta.url));
  const html = new TextDecoder().decode(
    Bun.gunzipSync(
      new Uint8Array(
        await fixture("pl-kio-content-10000.html.gz").arrayBuffer(),
      ),
    ),
  );
  const refused = assemblePlKioDecision({
    item: {
      id: "10000",
      signature: "KIO 2155/17",
      issueDate: "02-11-2017",
      documentType: "wyrok",
    },
    detailHtml: await fixture("pl-kio-detail-10000.html").text(),
    document: { type: "read", html },
  }).decision;
  expect(refused.fulltext ?? "").toBe("");
  expect(
    refused.metadata["documentStatus"] ===
      PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED,
  ).toBe(true);
  const envelope = refused.sourceRaw;
  if (envelope === undefined) {
    panic("Expected the procurement ruling to carry its envelope");
  }

  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-budget-${sourceId}`,
    name: "replay budget fixture",
  });
  const id = createSafeId<"caseLawDecision">();
  const storedText = "WYROK, as the ruling was first stored.";
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: refused.caseNumber,
    sourceDocumentId: refused.sourceDocumentId,
    court: refused.court,
    country: refused.country,
    language: refused.language,
    fulltext: storedText,
    sections: [{ index: 0, type: "unknown", title: null, text: storedText }],
    sourceRawS3Key: STORED_KEY_PLACEHOLDER,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    sourceHash: "hash-of-the-envelope-as-first-stored",
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.PL_KIO] - 1,
    metadata: {},
  });
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }

  const run = await replayCaseLawSource({
    fieldPreview: false,
    adapter: plKioAdapter,
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () =>
      await Promise.resolve(new TextEncoder().encode(envelope)),
    sourceLease,
    bound: { type: "at-most", limit: 10 },
    pageSize: 10,
  });
  if (run.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }

  const row = await storedDocumentOf(id);
  expect(row?.fulltext).toBe(storedText);
  expect(row?.metadata?.["documentStatus"]).toBe(
    PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED,
  );

  await sourceLease.release();
});

test("a bare stored copy that lost its keyword spacing and builds nothing is refused as such and never withdrawn", async () => {
  const replayBareChain = async (chain: string) => {
    const { id, sourceId } = await insertRowHoldingAPage({
      label: "bare-keyword-spacing",
    });
    await db
      .update(caseLawDecisions)
      .set({ ecli: "ECLI:EU:C:2026:11", decisionDate: "2026-01-15" })
      .where(eq(caseLawDecisions.id, id));
    const run = await replayCaseLawSource({
      fieldPreview: false,
      adapter: euEcjAdapter,
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      // A keyword line inside the site's own shell and no converter
      // output: a build keeps nothing of it.
      readStoredRaw: async () =>
        await Promise.resolve(
          new TextEncoder().encode(
            `<html><body><div class="ecl-site-header">Site</div><p class="C71Indicateur">${chain}</p></body></html>`,
          ),
        ),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
      rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
    });
    if (run.type !== "ran") {
      throw new TypeError("Expected the EU Court source to replay");
    }
    return { report: run.report, id };
  };

  const flattened = await replayBareChain(
    "(Henkilötietojen suoja — Tietosuojan taso)",
  );
  expect(
    flattened.report.rejections[STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST],
  ).toBe(1);
  expect(
    flattened.report.rejections[STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT],
  ).toBe(0);
  expect(flattened.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]).toBe(0);
  expect((await storedDocumentOf(flattened.id))?.fulltext).toBe(
    STORED_PAGE_TEXT,
  );

  // The same row with its no-break space kept builds nothing either, and is
  // the one the policy withdraws: the refusal above is what keeps a row whose
  // spacing was lost from being taken for a row with no document.
  const kept = await replayBareChain(
    `(Henkilötietojen suoja${String.fromCodePoint(0xa0)}— Tietosuojan taso)`,
  );
  expect(kept.report.rejections[STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT]).toBe(
    1,
  );
  expect(
    kept.report.rejections[STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST],
  ).toBe(0);
  expect(kept.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]).toBe(1);
});

test("the withdrawal takes the document and keeps the decision", async () => {
  const { id, sourceId } = await insertRowHoldingAPage({ label: "withdraw" });
  const revision = BigInt(await scopedDb(readCaseLawVisibilityRevisionTx));

  // The dry run says what it would do and does none of it, so the count an
  // operator decides on is the one the applying run acts on.
  const dry = await withdrawingReplay({
    sourceId,
    sourceLease: null,
    rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
  });
  if (dry.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(dry.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]).toBe(1);
  expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
    revision.toString(),
  );
  expect((await storedDocumentOf(id))?.fulltext).toBe(STORED_PAGE_TEXT);

  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }

  const run = await withdrawingReplay({
    sourceId,
    sourceLease,
    rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
  });
  if (run.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(1);
  expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
    (revision + 1n).toString(),
  );
  // Still counted under the reason the re-parse gave, so the report says
  // why each withdrawn row was withdrawn.
  expect(run.report.rejections[STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT]).toBe(
    1,
  );
  expect(run.report.problems.map(({ id: problemId }) => problemId)).toEqual([
    id,
  ]);

  // The document is gone from every column a reader is served from, and the
  // content hash with it: a null hash is what turns the row's projection
  // into an erase for every generation. The decision itself stays — its
  // identity, its metadata, and the stored payload a later parser fix would
  // replay from.
  expect(await storedDocumentOf(id)).toEqual({
    fulltext: null,
    sections: null,
    documentAst: null,
    contentHash: null,
    caseNumber: "C-11/26",
    metadata: { celex: "62026CJ0011" },
    sourceRawS3Key: STORED_KEY_PLACEHOLDER,
  });

  // The row that says a document left the corpus, and why. Written in the
  // same transaction as the columns above, and not as a redaction: a
  // redact row is read as a takedown tombstone, which this is not.
  const [audited] = await db
    .select({
      operation: caseLawIndexJobs.operation,
      status: caseLawIndexJobs.status,
      contentHash: caseLawIndexJobs.contentHash,
      detail: caseLawIndexJobs.detail,
      errorMessage: caseLawIndexJobs.errorMessage,
    })
    .from(caseLawIndexJobs)
    .where(eq(caseLawIndexJobs.decisionId, id));
  expect(audited?.operation).toBe("withdraw");
  expect(audited?.status).toBe("succeeded");
  expect(audited?.contentHash).toBeNull();
  // The reason is the detail of an operation that succeeded. The failure
  // column stays clear: a reader takes anything in it as this row's failure.
  expect(audited?.detail).toContain("re-parse yielded no document");
  expect(audited?.errorMessage).toBeNull();

  // And it converges: the row holds no document to take, so a second run
  // reports the rejection and withdraws nothing.
  const second = await withdrawingReplay({
    sourceId,
    sourceLease,
    rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
  });
  if (second.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(0);
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
  expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
    (revision + 1n).toString(),
  );

  await sourceLease.release();
});

test("a corpus object that outlives its delete leaves the row alone", async () => {
  // Both rows sit on one source, so the second also proves the walk went
  // past the first: an object nobody can delete must not pin every later
  // row behind it.
  const first = await insertRowHoldingAPage({ label: "incomplete" });
  const second = await insertRowHoldingAPage({
    label: "incomplete",
    caseNumber: "C-12/26",
    intoSource: first.sourceId,
  });

  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId: first.sourceId,
  });
  if (sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }

  const run = await withdrawingReplay({
    sourceId: first.sourceId,
    sourceLease,
    rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
    // The withdrawal reports that an object still holds the payload, which
    // is what it does when a delete cannot be confirmed.
    withdraw: async () =>
      await Promise.resolve(
        Result.ok({
          type: "corpus-objects-remain",
          error: new Error("the object store refused the delete"),
        }),
      ),
  });
  if (run.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }

  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE]).toBe(2);
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.WITHDRAWN]).toBe(0);
  expect(run.report.haltReason).toBeNull();
  expect(run.report.resumeAfter).not.toBeNull();
  expect(
    run.report.problems.map(({ outcome, detail }) => ({
      outcome,
      holds: detail?.includes("a corpus object still holds the payload"),
    })),
  ).toEqual([
    { outcome: REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE, holds: true },
    { outcome: REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE, holds: true },
  ]);

  // The point of the branch: both rows still hold their document, so the
  // next run has something to withdraw rather than a row that reads as
  // already done.
  for (const { id } of [first, second]) {
    expect((await storedDocumentOf(id))?.fulltext).toBe(STORED_PAGE_TEXT);
  }

  await sourceLease.release();
});

/** A source with one ingested row that holds `text` at parser 4. */
const replayConvergenceFixture = async (text: string) => {
  const sourceId = createSafeId<"caseLawSource">();
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-convergence-${sourceId}`,
    name: "replay convergence fixture",
  });
  const result = plainTextIngestionResult({
    caseNumber: "C-10/26",
    court: "Court of Justice",
    country: "EU",
    language: "en",
    metadata: { celex: "62026CJ0010" },
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: "convergence-source-hash",
    fulltext: text,
    sections: [{ index: 0, type: "unknown" as const, title: null, text }],
    documentAst: astWithBlocks([paragraph("b1", text)]),
    parserVersion: 4,
  });
  const sanitized = sanitizeResult(result).unwrap();
  const payload = caseLawCanonicalPayload(sanitized).unwrap();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: sanitized.caseNumber,
    court: sanitized.court,
    country: sanitized.country,
    language: sanitized.language,
    metadata: sanitized.metadata,
    fulltext: payload.text,
    sections: payload.sections,
    documentAst: payload.ast,
    parserVersion: 4,
    // Its citations as the current derivation reads them.
    citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION,
    sourceHash: sanitized.rawHash,
    sourceRawS3Key: rawSourcePayloadKey({
      owner: { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: id },
      data: STORED_PAYLOAD,
    }),
    sourceRawContentType: "application/xhtml+xml",
  });
  await storeIngestedProjection({ id, result, scopedDb, sourceId });
  const adapter = stubAdapter(() => ({ type: "parsed", result }));
  const replay = async (sourceLease: CaseLawSourceIngestionLease | null) =>
    await replayCaseLawSource({
      fieldPreview: false,
      adapter,
      scopedDb,
      sourceId,
      sourceLease,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () => new TextEncoder().encode(STORED_PAYLOAD),
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });
  return { sourceId, id, result, sanitized, payload, replay };
};

test.each(TEXT_ABSENCE_REASONS)(
  "explicit %s absence writes survive a partial replay and resume at a fixed point",
  async (reason) => {
    const fixture = await replayConvergenceFixture("Unchanged body text.");
    const secondId = createSafeId<"caseLawDecision">();
    const legacyMetadata = {
      celex: "62026CJ0010",
      ...(reason === TEXT_ABSENCE_REASON.NOT_PUBLISHED
        ? {}
        : {
            [DECISION_TEXT_ABSENCE_METADATA_KEY]: [
              { field: "abstract", reason },
              { field: "legalSentence", reason },
              { field: "summary", reason },
            ],
          }),
    };
    await db
      .update(caseLawDecisions)
      .set({
        metadata: legacyMetadata,
        sourceHash: "before-explicit-absence",
        parserVersion: 3,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      })
      .where(eq(caseLawDecisions.id, fixture.id));
    await db.insert(caseLawDecisions).values({
      id: secondId,
      sourceId: fixture.sourceId,
      caseNumber: "C-11/26",
      court: fixture.result.court,
      country: fixture.result.country,
      language: fixture.result.language,
      metadata: legacyMetadata,
      sourceHash: "before-explicit-absence",
      parserVersion: 3,
      sourceRawS3Key: "case-law/raw/legacy/second",
      sourceRawContentType: "application/xhtml+xml",
      createdAt: new Date("2026-01-02T00:00:00Z"),
    });
    const textFields = {
      ...absentDecisionTextFields(reason),
      headnote: presentTextField("Published headnote"),
    };
    const expectedMetadata = {
      ...legacyMetadata,
      headnote: "Published headnote",
      [DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY]:
        DECISION_TEXT_ABSENCE_SCHEMA_VERSION,
      [DECISION_TEXT_ABSENCE_METADATA_KEY]: [
        { field: "abstract", reason },
        { field: "legalSentence", reason },
        { field: "summary", reason },
      ],
    };
    const adapter = stubAdapter((stored) => ({
      type: "parsed",
      result: plainTextIngestionResult({
        ...fixture.result,
        caseNumber: stored.caseNumber,
        textFields,
        rawHash: "after-explicit-absence",
      }),
    }));
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: fixture.sourceId,
    });
    if (lease === null) {
      throw new TypeError("Expected the source ingestion lease to be free");
    }
    const readMetadata = async () =>
      await db
        .select({
          id: caseLawDecisions.id,
          metadata: caseLawDecisions.metadata,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, fixture.sourceId))
        .orderBy(caseLawDecisions.createdAt, caseLawDecisions.id);
    const options = {
      adapter,
      scopedDb,
      sourceId: fixture.sourceId,
      sourceLease: lease,
      fieldPreview: false,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      bound: { type: "at-most", limit: 10 },
      pageSize: 1,
    } as const satisfies Omit<ReplayCaseLawSourceOptions, "readStoredRaw">;
    const failed = await replayCaseLawSource({
      ...options,
      readStoredRaw: async (key) => {
        if (key === "case-law/raw/legacy/second") {
          throw new TypeError("Injected second payload read failure");
        }
        return new TextEncoder().encode(STORED_PAYLOAD);
      },
    });
    if (failed.type !== "ran") {
      throw new TypeError("Expected replay to run");
    }
    expect(failed.report.visited).toBe(1);
    expect(failed.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
    expect(failed.report.haltReason).toContain(
      "Injected second payload read failure",
    );
    expect(failed.report.resumeAfter).toBe(fixture.id);
    expect(await readMetadata()).toEqual([
      { id: fixture.id, metadata: expectedMetadata },
      { id: secondId, metadata: legacyMetadata },
    ]);

    const resumed = await replayCaseLawSource({
      ...options,
      after: failed.report.resumeAfter,
      readStoredRaw: async () => new TextEncoder().encode(STORED_PAYLOAD),
    });
    if (resumed.type !== "ran") {
      throw new TypeError("Expected resumed replay to run");
    }
    expect(resumed.report.visited).toBe(1);
    expect(resumed.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
    expect(resumed.report.haltReason).toBeNull();
    expect(resumed.report.resumeAfter).toBe(secondId);
    const complete = [
      { id: fixture.id, metadata: expectedMetadata },
      { id: secondId, metadata: expectedMetadata },
    ];
    expect(await readMetadata()).toEqual(complete);

    const repeated = await replayCaseLawSource({
      ...options,
      readStoredRaw: async () => new TextEncoder().encode(STORED_PAYLOAD),
    });
    if (repeated.type !== "ran") {
      throw new TypeError("Expected repeated replay to run");
    }
    expect(repeated.report.visited).toBe(2);
    expect(repeated.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(2);
    expect(repeated.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
    expect(repeated.report.haltReason).toBeNull();
    expect(await readMetadata()).toEqual(complete);
    await lease.release();
  },
);

test("replay persists a newly derived reasons role and converges without changing the stated type", async () => {
  const fixture = await replayConvergenceFixture("Unchanged reasons text.");
  const statedType = "uzasadnienie";
  await db
    .update(caseLawDecisions)
    .set({ decisionType: statedType })
    .where(eq(caseLawDecisions.id, fixture.id));
  const result = plainTextIngestionResult({
    ...fixture.result,
    decisionType: statedType,
    documentRole: DECISION_DOCUMENT_ROLE.REASONS,
  });
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId: fixture.sourceId,
  });
  if (sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }
  const replay = async () =>
    await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter(() => ({ type: "parsed", result })),
      scopedDb,
      sourceId: fixture.sourceId,
      sourceLease,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () => new TextEncoder().encode(STORED_PAYLOAD),
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });
  const snapshot = async () =>
    (
      await db
        .select({
          metadata: caseLawDecisions.metadata,
          decisionType: caseLawDecisions.decisionType,
          sourceHash: caseLawDecisions.sourceHash,
          fulltext: caseLawDecisions.fulltext,
          updatedAt: caseLawDecisions.updatedAt,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, fixture.id))
    ).at(0);
  const before = await snapshot();
  expect(before?.metadata?.["documentRole"]).toBeUndefined();
  const first = await replay();
  if (first.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(first.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
  const applied = await snapshot();
  expect(applied?.metadata).toMatchObject({
    celex: "62026CJ0010",
    documentRole: DECISION_DOCUMENT_ROLE.REASONS,
  });
  expect(applied?.decisionType).toBe(statedType);
  expect(applied?.sourceHash).toBe(before?.sourceHash);
  expect(applied?.fulltext).toBe(before?.fulltext);

  const second = await replay();
  if (second.type !== "ran") {
    throw new TypeError("Expected the capable adapter to run");
  }
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
  expect(await snapshot()).toEqual(applied);
  await sourceLease.release();
});

test.each(["r o z h o d o l :", "Body text.\u200B"])(
  "sanitized replay reaches a fixed point for %p",
  async (text) => {
    const fixture = await replayConvergenceFixture(text);
    expect(fixture.sanitized.fulltext).not.toBe(text);
    // Begin with a payload that needs the parser change, then reparse the
    // identical unsanitized source again against what the pipeline stored.
    await db
      .update(caseLawDecisions)
      .set({ fulltext: "Old text", sections: null, documentAst: EMPTY_AST })
      .where(eq(caseLawDecisions.id, fixture.id));
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: fixture.sourceId,
    });
    if (lease === null) {
      throw new TypeError("Expected the source ingestion lease to be free");
    }
    const first = await fixture.replay(lease);
    if (first.type !== "ran") {
      throw new TypeError("Expected replay to run");
    }
    expect(first.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
    const second = await fixture.replay(lease);
    if (second.type !== "ran") {
      throw new TypeError("Expected replay to run");
    }
    expect(second.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
    expect(second.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
    await lease.release();
  },
);

test.each(["row-columns", "content-hash"])(
  "an identical replay establishes its parser proof once: %p",
  async (storage) => {
    const fixture = await replayConvergenceFixture("Unchanged body text.");
    await db
      .update(caseLawDecisions)
      .set({
        parserVersion: 3,
        contentHash:
          storage === "content-hash"
            ? corpusContentHash(fixture.payload)
            : null,
        updatedAt: sql`'2026-01-01 00:00:00.123456+00'::timestamptz`,
      })
      .where(eq(caseLawDecisions.id, fixture.id));
    const readRow = async () =>
      (
        await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, fixture.id))
      ).at(0);
    const before = await readRow();
    if (before === undefined) {
      throw new TypeError("Expected the fixture row");
    }
    const dry = await fixture.replay(null);
    if (dry.type !== "ran") {
      throw new TypeError("Expected replay to run");
    }
    expect(dry.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
    expect(await readRow()).toEqual(before);
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: fixture.sourceId,
    });
    if (lease === null) {
      throw new TypeError("Expected the source ingestion lease to be free");
    }
    const updatesBefore = decisionUpdates.length;
    const run = await fixture.replay(lease);
    if (run.type !== "ran") {
      throw new TypeError("Expected replay to run");
    }
    expect(run.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
    expect(decisionUpdates.length).toBeGreaterThan(updatesBefore);
    const proved = await readRow();
    expect(proved).toMatchObject({
      parserVersion: 4,
      parsedSourceHash: fixture.result.rawHash,
      parsedSourceHashVersion: 0,
      parsedSourceRawS3Key: before.sourceRawS3Key,
      fulltext: before.fulltext,
      sections: before.sections,
      documentAst: before.documentAst,
      metadata: before.metadata,
    });
    const [beforeTimestamp] = await db
      .select({ value: sql<string>`${caseLawDecisions.updatedAt}::text` })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, fixture.id));
    const updatesBeforeFixedPoint = decisionUpdates.length;
    const fixedPoint = await fixture.replay(lease);
    if (fixedPoint.type !== "ran") {
      panic("Expected the proved fixed point to run");
    }
    expect(fixedPoint.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
    expect(decisionUpdates.slice(updatesBeforeFixedPoint)).toEqual([]);
    expect(await readRow()).toEqual(proved);
    const [timestamp] = await db
      .select({ value: sql<string>`${caseLawDecisions.updatedAt}::text` })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, fixture.id));
    expect(timestamp?.value).toBe(beforeTimestamp?.value);
    expect(fake.requests.filter(({ method }) => method === "PUT")).toHaveLength(
      0,
    );
    expect(
      await db
        .select()
        .from(caseLawCorpusUploadIntents)
        .where(eq(caseLawCorpusUploadIntents.decisionId, fixture.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(caseLawIndexJobs)
        .where(eq(caseLawIndexJobs.decisionId, fixture.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(corpusIndexProjectionIntents)
        .where(eq(corpusIndexProjectionIntents.entityId, fixture.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(corpusIndexProjectionStates)
        .where(eq(corpusIndexProjectionStates.entityId, fixture.id)),
    ).toHaveLength(0);
    const [source] = await db
      .select({ order: caseLawSources.observationOrder })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, fixture.sourceId));
    expect(source?.order).toBe(1n);
    const second = await fixture.replay(null);
    if (second.type !== "ran") {
      throw new TypeError("Expected replay to run");
    }
    expect(second.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
    await lease.release();
  },
);

test.each(["unchanged", "rejected", "missing-payload", "changed"] as const)(
  "an expired lease holds the replay cursor before completing a row: %s",
  async (outcome) => {
    const fixture = await replayConvergenceFixture("Unchanged body text.");
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: fixture.sourceId,
    });
    if (lease === null) {
      panic("Expected free source lease");
    }
    const leaseLifetimeMs = 60 * 60 * 1000;
    let nowMs = 0;
    let expiresAtMs = leaseLifetimeMs;
    const expiringLease = {
      ...lease,
      beforeDatabaseMark: async () => {
        if (nowMs >= expiresAtMs) {
          throw new ConcurrentModificationError({
            message: "Case-law source ingestion lease was lost",
          });
        }
        expiresAtMs = nowMs + leaseLifetimeMs;
      },
    } satisfies CaseLawSourceIngestionLease;
    const recorded: ReplayRowReport[] = [];
    const replay = async (sourceLease: CaseLawSourceIngestionLease | null) =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter(() =>
          outcome === "rejected"
            ? {
                type: "rejected",
                rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
                detail: "Unsupported stored content",
              }
            : {
                type: "parsed",
                result:
                  outcome === "changed"
                    ? { ...fixture.result, rawHash: "changed-source-hash" }
                    : fixture.result,
              },
        ),
        scopedDb,
        sourceId: fixture.sourceId,
        sourceLease,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: async () => {
          nowMs += leaseLifetimeMs + 1;
          return outcome === "missing-payload"
            ? null
            : new TextEncoder().encode(STORED_PAYLOAD);
        },
        bound: { type: "at-most", limit: 10 },
        pageSize: 10,
        recordRow: async (row) => {
          recorded.push(row);
        },
      });
    try {
      const run = await replay(expiringLease);
      if (run.type !== "ran") {
        panic("Expected replay to run");
      }
      expect(run.report.visited).toBe(0);
      expect(run.report.resumeAfter).toBeNull();
      expect(run.report.haltReason).toContain("ingestion lease was lost");
      expect(recorded).toHaveLength(0);

      const dry = await replay(null);
      if (dry.type !== "ran") {
        panic("Expected dry replay to run");
      }
      expect(dry.report.visited).toBe(1);
      expect(dry.report.resumeAfter).toBe(fixture.id);
      expect(dry.report.haltReason).toBeNull();
      expect(recorded).toHaveLength(1);
      const dryOutcomes = {
        changed: REPLAY_ROW_OUTCOME.WOULD_APPLY,
        "missing-payload": REPLAY_ROW_OUTCOME.MISSING_PAYLOAD,
        rejected: REPLAY_ROW_OUTCOME.REJECTED,
        unchanged: REPLAY_ROW_OUTCOME.UNCHANGED,
      } as const;
      expect(dry.report.outcomes[dryOutcomes[outcome]]).toBe(1);
    } finally {
      await lease.release();
    }
  },
);

test("an unchanged replay preserves a version written after the row was selected", async () => {
  const fixture = await replayConvergenceFixture("Unchanged body text.");
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: 3 })
    .where(eq(caseLawDecisions.id, fixture.id));
  const lease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId: fixture.sourceId,
  });
  if (lease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }
  const run = await replayCaseLawSource({
    fieldPreview: false,
    adapter: stubAdapter(() => ({ type: "parsed", result: fixture.result })),
    scopedDb,
    sourceId: fixture.sourceId,
    sourceLease: lease,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () => {
      await db
        .update(caseLawDecisions)
        .set({
          parserVersion: 9,
          updatedAt: sql`${caseLawDecisions.updatedAt}`,
        })
        .where(eq(caseLawDecisions.id, fixture.id));
      return new TextEncoder().encode(STORED_PAYLOAD);
    },
    bound: { type: "at-most", limit: 10 },
    pageSize: 10,
  });
  if (run.type !== "ran") {
    throw new TypeError("Expected replay to run");
  }
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.RETRYABLE]).toBe(1);
  const [row] = await db
    .select({ version: caseLawDecisions.parserVersion })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, fixture.id));
  expect(row?.version).toBe(9);
  expect(fake.requests.filter(({ method }) => method === "PUT")).toHaveLength(
    0,
  );
  await lease.release();
});

test("a named run that halts on a retryable row leaves that row to the resume", async () => {
  const fixture = await replayConvergenceFixture("Unchanged body text.");
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: 3 })
    .where(eq(caseLawDecisions.id, fixture.id));
  const lease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId: fixture.sourceId,
  });
  if (lease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }
  try {
    const run = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter(() => ({ type: "parsed", result: fixture.result })),
      scopedDb,
      sourceId: fixture.sourceId,
      sourceLease: lease,
      scope: { type: "decisions", decisionIds: [fixture.id] },
      // A writer moves the row while it is read: the replay's write is
      // retryable, and the walk halts on it.
      readStoredRaw: async () => {
        await db
          .update(caseLawDecisions)
          .set({
            parserVersion: 9,
            updatedAt: sql`${caseLawDecisions.updatedAt}`,
          })
          .where(eq(caseLawDecisions.id, fixture.id));
        return new TextEncoder().encode(STORED_PAYLOAD);
      },
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });
    if (run.type !== "ran") {
      throw new TypeError("Expected replay to run");
    }
    expect(run.report.outcomes[REPLAY_ROW_OUTCOME.RETRYABLE]).toBe(1);
    expect(run.report.unvisitedNamed).toEqual([
      { id: fixture.id, reason: UNVISITED_NAMED_REASON.NOT_REACHED },
    ]);
  } finally {
    await lease.release();
  }
});

test("a version bump that changes only a described column goes through the pipeline", async () => {
  const fixture = await replayConvergenceFixture("Unchanged body text.");
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: 3, decisionType: "order" })
    .where(eq(caseLawDecisions.id, fixture.id));
  const lease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId: fixture.sourceId,
  });
  if (lease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }
  const run = await replayCaseLawSource({
    fieldPreview: false,
    adapter: stubAdapter(() => ({
      type: "parsed",
      result: plainTextIngestionResult({
        ...fixture.result,
        decisionType: "judgment",
      }),
    })),
    scopedDb,
    sourceId: fixture.sourceId,
    sourceLease: lease,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () => new TextEncoder().encode(STORED_PAYLOAD),
    bound: { type: "at-most", limit: 10 },
    pageSize: 10,
  });
  if (run.type !== "ran") {
    throw new TypeError("Expected replay to run");
  }
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
  const [row] = await db
    .select({
      decisionType: caseLawDecisions.decisionType,
      version: caseLawDecisions.parserVersion,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, fixture.id));
  expect(row).toEqual({ decisionType: "judgment", version: 4 });
  const [source] = await db
    .select({ order: caseLawSources.observationOrder })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, fixture.sourceId));
  expect(source?.order).toBe(1n);
  await lease.release();
});

test("captured PDF replay decodes legacy dockets while metadata-only rows retain their version", async () => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-apply-${sourceId}`,
    name: "replay apply legacy docket fixture",
  });
  const court = "Okresný súd Bratislava I";
  const legacyPayloadFor = (guid: string | null) =>
    assembleSkCourtsDecision({
      item: { guid, spisovaZnacka: "7C&#x2F;221/1991", sud: { nazov: court } },
      detail: null,
    })?.sourceRaw ?? panic("legacy fixture stores no raw");
  const keyedId = createSafeId<"caseLawDecision">();
  const docketKeyedId = createSafeId<"caseLawDecision">();
  const uncapturedId = createSafeId<"caseLawDecision">();
  const payloads = new Map([
    [keyedId, legacyPayloadFor("sk-guid-legacy")],
    [docketKeyedId, legacyPayloadFor(null)],
    [uncapturedId, legacyPayloadFor("sk-guid-uncaptured")],
  ]);
  const memory = memorySkDocumentRawStorage();
  const pdf = new PdfFixture();
  const page = pdf.addPage({ size: "letter" });
  page.drawText("First paragraph of", { x: 72, y: 720, size: 12 });
  page.drawText("the judgment.", { x: 72, y: 706, size: 12 });
  page.drawText("Second paragraph of", { x: 72, y: 668, size: 12 });
  page.drawText("the judgment.", { x: 72, y: 654, size: 12 });
  const bytes = pdf.bytes();
  for (const id of [keyedId, docketKeyedId]) {
    const raw = payloads.get(id) ?? panic("Legacy raw fixture missing");
    // db-await-in-loop: capture each decision's PDF under its own durable identity.
    const capture = (
      await captureSkDocumentRaw({
        sourceId,
        decisionId: id,
        window: openRawSourceWriteWindow(),
        storedKey: null,
        storedContentType: null,
        inlineRaw: raw,
        bytes,
        signal: new AbortController().signal,
        storage: memory.storage,
        beforeRemoteEffect: async <T>(effect: () => Promise<T>) =>
          await effect(),
      })
    ).unwrap("Legacy PDF capture must succeed");
    payloads.set(
      id,
      new TextDecoder().decode(memory.objects.get(capture.sourceRawS3Key)),
    );
  }
  // The legacy key, or the content-addressed one the applied write moves the
  // row to; both name the decision.
  const payloadAt = (key: string) =>
    [...payloads].find(([id]) => key.includes(id))?.[1] ?? panic(key);
  const legacyVersion = PARSER_VERSIONS[ADAPTER_KEYS.SK_COURTS] - 1;
  // What an earlier parser wrote: the publisher's encoded docket, verbatim.
  await db.insert(caseLawDecisions).values(
    (
      [
        [keyedId, "sk-guid-legacy"],
        [docketKeyedId, null],
        [uncapturedId, "sk-guid-uncaptured"],
      ] as const
    ).map(([id, sourceDocumentId]) => ({
      id,
      sourceId,
      caseNumber: "7C&#x2F;221/1991",
      court,
      country: "SVK",
      language: "sk",
      sourceDocumentId,
      sourceRawS3Key: `case-law/raw/legacy/${id}`,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      sourceHash: "hash-before-decoding",
      fulltext: RESTRUCTURED_TEXT,
      documentAst: FLAT_AST,
      sections: STORED_SECTIONS,
      parserVersion: legacyVersion,
      metadata: {},
    })),
  );
  const lease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (lease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }
  const beforeUncaptured = await storedDocumentOf(uncapturedId);
  const reparse =
    skCourtsAdapter.reparseStoredRaw ?? panic("adapter has no replay reader");
  const replay = async () =>
    await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter(reparse),
      scopedDb,
      sourceId,
      sourceLease: lease,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async (key) =>
        await Promise.resolve(
          memory.objects.get(key) ?? new TextEncoder().encode(payloadAt(key)),
        ),
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });
  const readRows = async () => {
    const rows = await db
      .select({
        id: caseLawDecisions.id,
        caseNumber: caseLawDecisions.caseNumber,
        version: caseLawDecisions.parserVersion,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    return Object.fromEntries(
      rows.map(({ id, ...row }) => [String(id), row] as const),
    );
  };

  const first = await replay();
  if (first.type !== "ran") {
    throw new TypeError("Expected replay to run");
  }
  expect(first.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
  // The docket-keyed row has no publisher id the write could find it by, so
  // it is refused rather than inserted again under the new spelling.
  expect(first.report.rejections["identity-mismatch"]).toBe(1);
  expect(await readRows()).toEqual({
    [docketKeyedId]: { caseNumber: "7C&#x2F;221/1991", version: legacyVersion },
    [uncapturedId]: { caseNumber: "7C&#x2F;221/1991", version: legacyVersion },
    [keyedId]: {
      caseNumber: "7C/221/1991",
      version: PARSER_VERSIONS[ADAPTER_KEYS.SK_COURTS],
    },
  });

  expect(
    first.report.rejections[STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA],
  ).toBe(1);
  expect(await storedDocumentOf(uncapturedId)).toEqual(beforeUncaptured);
  const captured = await storedDocumentOf(keyedId);
  expect(captured?.fulltext).toContain(
    "First paragraph of the judgment.\n\nSecond paragraph of the judgment.",
  );
  expect(captured?.documentAst).not.toEqual(FLAT_AST);

  // The migrated row now matches its payload exactly: a second run converges.
  const second = await replay();
  if (second.type !== "ran") {
    throw new TypeError("Expected replay to run");
  }
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
  expect(second.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
  expect(second.report.rejections["identity-mismatch"]).toBe(1);
  await lease.release();
});

test("registered replay and its pipeline write preserve URLs and cloned diagnostic snapshots", async () => {
  const fixture = await replayConvergenceFixture("Replay URL schema fixture.");
  await db
    .update(caseLawSources)
    .set({ adapterKey: ADAPTER_KEYS.EU_ECJ })
    .where(eq(caseLawSources.id, fixture.sourceId));
  const href = "https://example.test/?stated=&amp;amp;&other=&#x26;";
  const approved = approveMetadataUrls(
    {
      celex: "62026CJ0010",
      manifestationUri: toMetadataUrl(href, "transport-json"),
      languageUri: toMetadataUrl("ftp://example.test/private", "decoded"),
      manifestations: [{ uri: toMetadataUrl(href, "decoded") }],
    },
    EU_ECJ_METADATA_URL_SCHEMA,
  );
  const result = plainTextIngestionResult(
    {
      ...fixture.result,
      rawHash: "replay-url-schema-source-hash",
      metadata: structuredClone(approved),
    },
    EU_ECJ_METADATA_URL_SCHEMA,
  );
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId: fixture.sourceId,
  });
  if (sourceLease === null) {
    panic("Expected free replay source lease");
  }
  const replay = async () =>
    await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter(() => ({ type: "parsed", result })),
      scopedDb,
      sourceId: fixture.sourceId,
      sourceLease,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () => new TextEncoder().encode(STORED_PAYLOAD),
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });
  try {
    const first = await replay();
    if (first.type !== "ran") {
      panic("Expected registered replay to run");
    }
    expect(first.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
    const row = (
      await db
        .select({ metadata: caseLawDecisions.metadata })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, fixture.id))
        .limit(1)
    ).at(0);
    expect(row?.metadata).toMatchObject({
      manifestationUri: href,
      manifestations: [{ uri: href }],
      metadataUrlDiagnostics: {
        entries: [{ address: "languageUri", reason: "unsafe-protocol" }],
        overflowCount: 0,
      },
    });
    expect(row?.metadata).not.toHaveProperty("languageUri");
    const second = await replay();
    if (second.type !== "ran") {
      panic("Expected repeated replay to run");
    }
    expect(second.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
  } finally {
    await sourceLease.release();
    await db
      .delete(caseLawSources)
      .where(eq(caseLawSources.id, fixture.sourceId));
  }
});

test("replay updates exactly changed rows and produces content-free terminal results", async () => {
  await db.execute(
    sql`CREATE TEMP TABLE replay_decision_updates (decision_id text NOT NULL, payload_changed boolean NOT NULL)`,
  );
  await db.execute(sql`
    CREATE FUNCTION pg_temp.count_replay_decision_update() RETURNS trigger AS $$
    BEGIN
      INSERT INTO replay_decision_updates VALUES (
        NEW.id::text,
        ROW(OLD.fulltext, OLD.sections, OLD.document_ast) IS DISTINCT FROM
        ROW(NEW.fulltext, NEW.sections, NEW.document_ast)
      );
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await db.execute(sql`
    CREATE TRIGGER count_replay_decision_update AFTER UPDATE ON case_law_decisions
    FOR EACH ROW EXECUTE FUNCTION pg_temp.count_replay_decision_update()
  `);
  await assertProperty(
    "replay updates exactly changed rows and produces content-free terminal results",
    fc.property(
      fc
        .tuple(
          fc.constant("changed"),
          fc.constant("unchanged"),
          fc.constant("rejected"),
          fc.array(fc.constantFrom("changed", "unchanged", "rejected"), {
            maxLength: 2,
          }),
        )
        .map(([changed, unchanged, rejected, extra]) =>
          [changed, unchanged, rejected].concat(extra),
        ),
      async (kinds) => {
        const fixture = await replayConvergenceFixture(
          "Identical stored body.",
        );
        const results = new Map<string, IngestionResult>();
        const expected: ReplayRowResult[] = [];
        for (const [index, outcome] of kinds.entries()) {
          const caseNumber = `C-${index + 100}/26`;
          const id = createSafeId<"caseLawDecision">();
          const result = plainTextIngestionResult({
            ...fixture.result,
            caseNumber,
          });
          results.set(caseNumber, result);
          await db.insert(caseLawDecisions).values({
            id,
            sourceId: fixture.sourceId,
            caseNumber,
            court: result.court,
            country: result.country,
            language: result.language,
            // As an ingest stores it: with the result's text-field markers.
            metadata: storeDecisionTextFields({
              metadata: result.metadata,
              textFields: result.textFields,
            }),
            sourceHash: result.rawHash,
            fulltext:
              outcome === "changed" ? "Old body." : fixture.payload.text,
            sections: fixture.payload.sections,
            documentAst: fixture.payload.ast,
            parserVersion: 3,
            citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION,
            sourceRawS3Key: rawSourcePayloadKey({
              owner: {
                family: RAW_SOURCE_FAMILY.CASE_LAW,
                sourceId: fixture.sourceId,
                documentId: id,
              },
              data: STORED_PAYLOAD,
            }),
          });
          await storeIngestedProjection({
            id,
            result,
            scopedDb,
            sourceId: fixture.sourceId,
          });
          expected.push(
            outcome === "rejected"
              ? {
                  decisionId: id,
                  targetParserVersion: 4,
                  outcome,
                  reason: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
                }
              : { decisionId: id, targetParserVersion: 4, outcome },
          );
        }
        const lease = await acquireCaseLawSourceIngestionLease({
          scopedDb,
          sourceId: fixture.sourceId,
        });
        if (lease === null) {
          panic("Expected free source lease");
        }
        const receipts = new Map<string, ReplayRowResult>();
        const run = async () =>
          await replayCaseLawSource({
            fieldPreview: false,
            adapter: stubAdapter(({ caseNumber }) => {
              const result = results.get(caseNumber);
              if (result === undefined) {
                return { type: "parsed", result: fixture.result };
              }
              // Rejections are tied to the fixture's input identity, not traversal order.
              const index = kinds.findIndex(
                (_, offset) => caseNumber === `C-${offset + 100}/26`,
              );
              if (kinds.at(index) === "rejected") {
                return {
                  type: "rejected",
                  rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
                  detail: "Unsupported fixture payload",
                };
              }
              return { type: "parsed", result };
            }),
            scopedDb,
            sourceId: fixture.sourceId,
            sourceLease: lease,
            scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
            readStoredRaw: async () => new TextEncoder().encode(STORED_PAYLOAD),
            bound: { type: "all" },
            pageSize: 2,
            recordRow: async (report) => {
              const receipt = replayRowResult(report, 4);
              if (receipt === null) {
                panic("Expected terminal fixture result");
              }
              receipts.set(receipt.decisionId, receipt);
            },
          });
        await db.execute(sql`TRUNCATE replay_decision_updates`);
        const first = await run();
        if (first.type !== "ran") {
          panic("Expected replay run");
        }
        expect(first.report.haltReason).toBeNull();
        const updates = await db.execute<{ decision_id: string }>(
          sql`SELECT decision_id FROM replay_decision_updates WHERE payload_changed`,
        );
        expect(
          updates.rows.map(({ decision_id }) => decision_id).toSorted(),
        ).toEqual(
          expected
            .filter(({ outcome }) => outcome === "changed")
            .map(({ decisionId }) => decisionId)
            .toSorted(),
        );
        const parsedInputs = await db
          .select({
            id: caseLawDecisions.id,
            parserVersion: caseLawDecisions.parserVersion,
            sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
            parsedSourceRawS3Key: caseLawDecisions.parsedSourceRawS3Key,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, fixture.sourceId));
        for (const receipt of expected) {
          expect(receipts.get(receipt.decisionId)).toEqual(receipt);
          const row = parsedInputs.find(({ id }) => id === receipt.decisionId);
          if (row === undefined) {
            panic("Expected the replayed fixture row");
          }
          if (receipt.outcome === "rejected") {
            expect(row.parserVersion).toBe(3);
            expect(row.parsedSourceRawS3Key).toBeNull();
            continue;
          }
          expect(row.parserVersion).toBe(4);
          expect(row.parsedSourceRawS3Key).toBe(row.sourceRawS3Key);
        }
        expect(receipts.size).toBe(kinds.length + 1);
        await db.execute(sql`TRUNCATE replay_decision_updates`);
        const second = await run();
        if (second.type !== "ran") {
          panic("Expected second replay run");
        }
        expect(second.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
        expect(
          (await db.execute(sql`SELECT * FROM replay_decision_updates`)).rows,
        ).toHaveLength(0);
        await lease.release();
      },
    ),
    { numRuns: 5 },
  );
  await db.execute(
    sql`DROP TRIGGER count_replay_decision_update ON case_law_decisions`,
  );
});

describe("a replay page writes its rows' payloads as one pack", () => {
  /** Two rows of one source whose stored payloads re-parse to new text. */
  const twoStaleRows = async () => {
    const fixture = await replayConvergenceFixture("Body text before.");
    const secondId = createSafeId<"caseLawDecision">();
    await db
      .update(caseLawDecisions)
      .set({ parserVersion: 3, createdAt: new Date("2026-01-01T00:00:00Z") })
      .where(eq(caseLawDecisions.id, fixture.id));
    await db.insert(caseLawDecisions).values({
      id: secondId,
      sourceId: fixture.sourceId,
      caseNumber: "C-11/26",
      court: fixture.result.court,
      country: fixture.result.country,
      language: fixture.result.language,
      metadata: { celex: "62026CJ0011" },
      sourceHash: "before-the-parser-change",
      parserVersion: 3,
      sourceRawS3Key: "case-law/raw/legacy/second",
      sourceRawContentType: "application/xhtml+xml",
      createdAt: new Date("2026-01-02T00:00:00Z"),
    });
    const adapter = stubAdapter((stored) => ({
      type: "parsed",
      result: plainTextIngestionResult({
        ...fixture.result,
        caseNumber: stored.caseNumber,
        fulltext: `Body text after, ${stored.caseNumber}.`,
        rawHash: `after-${stored.caseNumber}`,
      }),
    }));
    return { ...fixture, secondId, adapter };
  };

  const canonicalTransfer = (
    put: (packs: readonly EncodedPack[]) => Result<void, CorpusPackError>,
  ) =>
    ({
      mode: "canonical",
      transfer: {
        layout: "packs",
        writeObjects: refuseObjectWrites,
        putPacks: async ({ packs }) => await Promise.resolve(put(packs)),
      },
    }) satisfies CaseLawCorpusDependencies;

  const mirrorStatuses = async (ids: readonly SafeId<"caseLawDecision">[]) =>
    await Promise.all(
      ids.map(async (id) => {
        const [row] = await db
          .select({ status: caseLawDecisions.corpusMirrorStatus })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id));
        return row?.status;
      }),
    );

  const replayWith = async (
    fixture: Awaited<ReturnType<typeof twoStaleRows>>,
    corpus: CaseLawCorpusDependencies,
  ) => {
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId: fixture.sourceId,
    });
    if (lease === null) {
      return panic("Expected the source ingestion lease to be free");
    }
    try {
      const run = await replayCaseLawSource({
        fieldPreview: false,
        adapter: fixture.adapter,
        scopedDb,
        sourceId: fixture.sourceId,
        sourceLease: lease,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: async () =>
          await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
        bound: { type: "at-most", limit: 10 },
        pageSize: 10,
        corpus,
      });
      if (run.type !== "ran") {
        return panic("Expected the replay to run");
      }
      return run.report;
    } finally {
      await lease.release();
    }
  };

  test("both rows of a page settle through a single pack transfer", async () => {
    const fixture = await twoStaleRows();
    const transfers: (readonly EncodedPack[])[] = [];
    const report = await replayWith(
      fixture,
      canonicalTransfer((packs) => {
        transfers.push(packs);
        return Result.ok(undefined);
      }),
    );

    expect(report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(2);
    expect(report.resumeAfter).toBe(fixture.secondId);
    // One transfer of one pack for the page, not one per row.
    expect(transfers.map((packs) => packs.length)).toEqual([1]);
    expect(await mirrorStatuses([fixture.id, fixture.secondId])).toEqual([
      CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
    ]);
  });

  test("a row whose stored copy readers refuse is written again by a parse that changed nothing", async () => {
    const fixture = await twoStaleRows();
    const transfers: (readonly EncodedPack[])[] = [];
    const corpus = canonicalTransfer((packs) => {
      transfers.push(packs);
      return Result.ok(undefined);
    });
    const textKeyOf = async (id: SafeId<"caseLawDecision">) => {
      const [row] = await db
        .select({ textKey: caseLawDecisions.textS3Key })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id));
      return row?.textKey ?? panic("Expected a stored text");
    };
    await replayWith(fixture, corpus);
    const settled = await replayWith(fixture, corpus);
    expect(settled.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(2);
    expect(transfers).toHaveLength(1);
    const refused = await textKeyOf(fixture.id);
    const served = await textKeyOf(fixture.secondId);
    await scopedDb(async (tx) => {
      await writeCaseLawWithdrawalTombstonesTx(tx, {
        decisionId: fixture.id,
        addresses: [refused],
      });
    });

    const report = await replayWith(fixture, corpus);

    expect(report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(1);
    expect(report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
    expect(transfers).toHaveLength(2);
    expect(await textKeyOf(fixture.id)).not.toBe(refused);
    expect(await textKeyOf(fixture.secondId)).toBe(served);
  });

  test("a pack that does not land holds the cursor, and the next run writes the page again", async () => {
    const fixture = await twoStaleRows();
    const failed = await replayWith(
      fixture,
      canonicalTransfer(() =>
        Result.err(new CorpusPackError({ message: "bucket unreachable" })),
      ),
    );

    // The rows were written but their payloads never became durable: the
    // first one halts the run as retryable, and nothing advances the cursor.
    expect(failed.outcomes[REPLAY_ROW_OUTCOME.RETRYABLE]).toBe(1);
    expect(failed.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
    expect(failed.resumeAfter).toBeNull();
    expect(failed.haltReason).toContain("retryable outcome");
    // A row read again on resume is compared then, not counted twice.
    expect(failed.citations.compared).toBe(0);
    expect(await mirrorStatuses([fixture.id, fixture.secondId])).toEqual([
      CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
      CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
    ]);

    const transfers: (readonly EncodedPack[])[] = [];
    const resumed = await replayWith(
      fixture,
      canonicalTransfer((packs) => {
        transfers.push(packs);
        return Result.ok(undefined);
      }),
    );
    expect(resumed.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(2);
    expect(resumed.citations.compared).toBe(2);
    expect(transfers.map((packs) => packs.length)).toEqual([1]);
    expect(await mirrorStatuses([fixture.id, fixture.secondId])).toEqual([
      CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
    ]);
  });
});
