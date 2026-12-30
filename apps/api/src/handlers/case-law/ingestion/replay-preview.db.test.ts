import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY,
  DECISION_TEXT_FIELD,
  DECISION_TEXT_FIELD_KEYS,
} from "@stll/api-contract/case-law-text-field";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  RawIngestionResult,
  SourceAdapter,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { READ_OUTCOME_METADATA_KEY } from "@stll/case-law-ingestion-core/read-outcome";
import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { hasReadableAst, hasUsableAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_NOT_COMPARED,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
  replayResultLine,
} from "@/api/handlers/case-law/ingestion/replay";
import type {
  ReplayDocumentSide,
  ReplayFieldPreview,
  ReplayRowReport,
} from "@/api/handlers/case-law/ingestion/replay";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  presentTextField,
  splitStoredDecisionTextMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { zstdCompress } from "@/api/lib/compression";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  readCorpusAst,
  readCorpusSections,
  readCorpusText,
} from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

// A dry run's preview says what the write would change. These tests hold it
// to that: for each state a row can be in, the preview is taken, the real
// write is made over the same row, and the difference between the stored
// row before and after is compared with the preview, field by field.

let fake: FakeS3;
const queries: string[] = [];

beforeEach(() => {
  queries.length = 0;
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
    logger: {
      logQuery: (query) => {
        queries.push(query);
      },
    },
  });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

// The replay runs as the deployment's ingestion role; fixtures and reads
// stay on the owner handle.
const scopedDb: ScopedDb = async (callback) =>
  await createIngestionRoleScopedDb(db)(callback);

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, 120_000);

afterAll(async () => {
  await client.close();
});

const STORED_PAYLOAD = "<html><body>the stored payload</body></html>";
const STORED_KEY_PLACEHOLDER = "case-law/raw/legacy/placeholder";
const HELD_TEXT = "Alpha. Beta. Gamma.";
const HELD_DATE = "2020-01-02";
const HELD_DOCUMENT_URL = "https://publisher.example/documents/first.pdf";

const paragraph = (id: string, text: string) => ({
  id,
  anchorId: id,
  type: "paragraph" as const,
  inlines: [{ type: "text" as const, text }],
  plainText: text,
});

const astWithBlocks = (blocks: DocumentAst["blocks"]): DocumentAst => ({
  version: 1,
  source: {
    system: ADAPTER_KEYS.EU_ECJ,
    documentId: "preview",
    webUrl: "https://example.test/web",
    printUrl: "",
  },
  metadata: {
    caseNumber: "C-11/26",
    ecli: null,
    court: "Court of Justice",
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks,
});

const HELD_AST = astWithBlocks([
  paragraph("b1", "Alpha."),
  paragraph("b2", "Beta."),
  paragraph("b3", "Gamma."),
]);
const HELD_SECTIONS: DecisionSection[] = [
  { index: 0, type: "unknown", title: null, text: "Alpha. Beta." },
  { index: 1, type: "unknown", title: null, text: "Gamma." },
];

type Reparse = Partial<RawIngestionResult>;

const stubAdapter = (reparse: Reparse): SourceAdapter => ({
  key: ADAPTER_KEYS.EU_ECJ,
  documentStage: "inline",
  observeDocumentStage: async ({ fetchPage }) => await fetchPage(),
  sourceFields: { status: "declared", fields: {}, listSourceFields: () => [] },
  sourceSurfaces: { surfaces: {} },
  name: "replay preview stub",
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
  reparseStoredRaw: (stored) => ({
    type: "parsed",
    result: plainTextIngestionResult({
      caseNumber: stored.caseNumber,
      court: stored.court,
      country: "EU",
      language: stored.language,
      ...splitStoredDecisionTextMetadata(stored.metadata),
      rawHash: "settled-hash",
      parserVersion: 5,
      fulltext: HELD_TEXT,
      sections: HELD_SECTIONS,
      documentAst: HELD_AST,
      decisionDate: HELD_DATE,
      documentUrl: HELD_DOCUMENT_URL,
      ...reparse,
    }),
  }),
});

/** The row as the parser of record wrote it. */
const SETTLED: Reparse = {};

type Seeded = {
  sourceId: SafeId<"caseLawSource">;
  id: SafeId<"caseLawDecision">;
};

/**
 * A row first written by the real write from `settle`, so it holds what the
 * writer stores: its identifiers, its metadata and its payload.
 */
const seedRow = async ({
  settle = SETTLED,
  row = {},
}: {
  settle?: Reparse | null;
  row?: Partial<typeof caseLawDecisions.$inferInsert>;
} = {}): Promise<Seeded> => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-preview-${sourceId}`,
    name: "replay preview fixture",
  });
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "C-11/26",
    court: "Court of Justice",
    country: "EU",
    language: "en",
    sourceRawS3Key: STORED_KEY_PLACEHOLDER,
    sourceRawContentType: "application/xhtml+xml",
    sourceHash: "hash-before-the-parser",
    metadata: { celex: "62026CJ0011" },
    fulltext: HELD_TEXT,
    sections: HELD_SECTIONS,
    documentAst: HELD_AST,
    decisionDate: HELD_DATE,
    documentUrl: HELD_DOCUMENT_URL,
    ...row,
  });
  if (settle !== null) {
    const settled = await replay({
      seeded: { sourceId, id },
      reparse: settle,
      write: true,
    });
    expect(settled.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  }
  return { sourceId, id };
};

const replay = async ({
  seeded: { sourceId },
  reparse,
  write,
  fieldPreview = !write,
  readStoredRaw = async () =>
    await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
  atWrite,
}: {
  seeded: Seeded;
  reparse: Reparse;
  write: boolean;
  fieldPreview?: boolean;
  readStoredRaw?: () => Promise<Uint8Array>;
  /** Run once as the write starts, after the walk compared the row. */
  atWrite?: () => Promise<unknown>;
}): Promise<ReplayRowReport> => {
  const lease = write
    ? await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })
    : null;
  if (write && lease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }
  let marks = 0;
  const sourceLease =
    lease === null || atWrite === undefined
      ? lease
      : {
          ...lease,
          beforeDatabaseMark: async () => {
            marks += 1;
            if (marks === 1) {
              await atWrite();
            }
            await lease.beforeDatabaseMark();
          },
        };
  const rows: ReplayRowReport[] = [];
  try {
    const ran = await replayCaseLawSource({
      adapter: stubAdapter(reparse),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw,
      sourceLease,
      fieldPreview,
      bound: { type: "at-most", limit: 1 },
      pageSize: 1,
      onRow: ({ report }) => {
        rows.push(report);
      },
    });
    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
  } finally {
    await lease?.release();
  }
  const [report] = rows;
  if (report === undefined) {
    throw new TypeError("Expected one replayed row");
  }
  return report;
};

const readTombstones = async (
  locations: Parameters<ReturnType<typeof corpusTombstoneReaderForTx>>[0],
) => await corpusTombstoneReaderForTx(db)(locations);

/** The stored row, read on its own: the oracle the preview is held to. */
const storedRow = async (id: SafeId<"caseLawDecision">) => {
  const [row] = await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  if (row === undefined) {
    throw new TypeError("Expected the row to stay stored");
  }
  const identifiers = await db
    .select({
      type: caseLawDecisionIdentifiers.type,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      value: caseLawDecisionIdentifiers.value,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, id))
    .orderBy(
      asc(caseLawDecisionIdentifiers.type),
      asc(caseLawDecisionIdentifiers.normalizedValue),
    );
  const text =
    row.textS3Key === null
      ? row.fulltext
      : await readCorpusText(row.textS3Key, { readTombstones });
  const sections =
    row.normalizedS3Key === null
      ? row.sections
      : await readCorpusSections(row.normalizedS3Key, { readTombstones });
  const ast =
    row.astS3Key === null
      ? row.documentAst
      : await readCorpusAst(row.astS3Key, { readTombstones });
  return { row, identifiers, text, sections, ast };
};

type StoredRow = Awaited<ReturnType<typeof storedRow>>;

const sideOf = (
  { ast, sections, text }: StoredRow,
  accepts = hasReadableAst,
): ReplayDocumentSide => ({
  text:
    (text ?? "") === ""
      ? { type: "none" }
      : { type: "read", length: (text ?? "").length },
  tree: accepts(ast)
    ? { type: "read", blocks: ast.blocks.length }
    : { type: "none" },
  sections: { type: "read", count: sections?.length ?? 0 },
});

const NAMED: readonly string[] = [
  "caseNumber",
  "court",
  "decisionDate",
  "documentUrl",
];

/**
 * Every stored column, and whether the oracle leaves it out of the columns a
 * preview must name: `true` for what a write moves whatever the decision
 * says (its watermark, raw input and input proof) and for what the oracle
 * reads on its own (the payload the document flags cover, and the metadata).
 * Any other column the write changes must be named by the preview, and a new
 * column must be placed here.
 */
const NOT_DESCRIBED_COLUMNS = {
  id: false,
  sourceId: false,
  caseNumber: false,
  caseNumberType: false,
  citationKey: false,
  // Derived from the docket and filled by any write; never a change.
  docketFamilyKey: true,
  slug: false,
  ecli: false,
  court: false,
  courtId: false,
  country: false,
  language: false,
  languageGroupKey: false,
  decisionDate: false,
  decisionType: false,
  extractionWarnings: false,
  fulltext: true,
  textlessDetailRecheckedAt: false,
  sections: true,
  documentAst: true,
  analysis: false,
  // Provenance: which parser read the input, answered by the input proof.
  parserVersion: true,
  reviewExtractionVersion: false,
  sourceRaw: true,
  sourceRawS3Key: true,
  sourceRawContentType: true,
  sourceRawPartPresence: false,
  sourceUrl: false,
  documentUrl: false,
  sourceDocumentId: false,
  fallbackIdentityKey: false,
  fallbackCohortKey: false,
  fallbackPublicationHash: false,
  fallbackContentHash: false,
  fallbackDocumentHash: false,
  sheetNumber: false,
  documentFetchRequestedAt: false,
  documentFetchAttemptedAt: false,
  documentFetchAttempts: false,
  metadata: true,
  sourceHash: true,
  sourceHashVersion: true,
  parsedSourceHash: true,
  parsedSourceHashVersion: true,
  parsedSourceRawS3Key: true,
  parsedInputState: true,
  // Derived from the metadata by its trigger, covered by the metadata flag.
  listingOnly: true,
  sharedTextRuleEpoch: true,
  sharedTextRuleVersions: true,
  sharedTextRuleEvidence: true,
  // Input proof: the derivation the write's citations came from.
  citationExtractionVersion: true,
  sourceObservedAt: true,
  sourceObservationOrder: true,
  sourceObservationHash: true,
  redactedAt: false,
  textWithdrawnAt: false,
  retiredAt: false,
  // Derived by its trigger; a replay moves it only through the listing-only
  // marker in the metadata, which the metadata flag covers.
  published: true,
  sourceRedistribution: false,
  corpusMirrorStatus: true,
  citationAuthority: false,
  citationCount: false,
  citationAuthorityComputedAt: false,
  textS3Key: true,
  normalizedS3Key: true,
  astS3Key: true,
  contentHash: true,
  // The full text's size, covered by the text flag.
  fulltextBytes: true,
  indexedHash: false,
  indexedGeneration: false,
  indexedAt: false,
  projectionEpoch: false,
  createdAt: false,
  updatedAt: true,
  contentChangedAt: true,
  nssReporterNumber: false,
  nssReporterYear: false,
  nssReporterIssue: false,
  nssKeywordSearchCode: false,
  nssRegistryCaseNumber: false,
  nssRegistryReferral: false,
  nssRegistryReferralDate: false,
  nssRegistryAgainstCases: false,
  nssRegistryStatus: false,
  nssRegistryAnnotation: false,
} as const satisfies Record<keyof StoredRow["row"], boolean>;
const NOT_DESCRIBED: ReadonlySet<string> = new Set(
  Object.entries(NOT_DESCRIBED_COLUMNS)
    .filter(([, notDescribed]) => notDescribed)
    .map(([column]) => column),
);

/** The stored columns a write changed, other than those it always moves. */
const changedColumns = (before: StoredRow, after: StoredRow): string[] => {
  const afterRow: Record<string, unknown> = after.row;
  return Object.entries(before.row)
    .filter(
      ([column, value]) =>
        !NOT_DESCRIBED.has(column) && !Bun.deepEquals(value, afterRow[column]),
    )
    .map(([column]) => column)
    .toSorted();
};

/** The preview the difference between two stored rows makes true. */
const previewOfDifference = (
  before: StoredRow,
  after: StoredRow,
): Omit<
  Extract<ReplayFieldPreview, { type: "previewed" }>,
  | "keepsExistingDetail"
  | "mirrorPending"
  | "sourceChanged"
  | "otherColumnsChanged"
  | "textFields"
> & {
  /** Each text field's expected change, as a matcher where two fit. */
  textFields: Record<string, unknown>;
} => {
  const textFieldKeys = [
    ...DECISION_TEXT_FIELD_KEYS,
    DECISION_TEXT_ABSENCE_METADATA_KEY,
    DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY,
  ];
  const columns = changedColumns(before, after);
  const changed = (column: string) => columns.includes(column);
  const metadata = (row: StoredRow) => row.row.metadata ?? {};
  const textChanged = (before.text ?? "") !== (after.text ?? "");
  const beforeSide = sideOf(before);
  const afterSide = sideOf(after, hasUsableAst);
  // The document as read back, whichever storage holds it.
  const payloadChanged = !Bun.deepEquals(
    { text: before.text ?? "", sections: before.sections, ast: before.ast },
    { text: after.text ?? "", sections: after.sections, ast: after.ast },
  );
  return {
    type: "previewed",
    caseNumberChanged: changed("caseNumber"),
    courtChanged: changed("court"),
    decisionDateChanged: changed("decisionDate"),
    documentUrlChanged: changed("documentUrl"),
    metadataChanged: !Bun.deepEquals(
      before.row.metadata ?? {},
      after.row.metadata ?? {},
    ),
    identifiersChanged: !Bun.deepEquals(before.identifiers, after.identifiers),
    payloadChanged,
    // The fixtures hold no provision references: a write that re-queues
    // their extraction finds none to count.
    lawLinks:
      payloadChanged || changed("decisionDate")
        ? { type: "re-extracted", stored: 0 }
        : { type: "kept" },
    textFieldsChanged: textFieldKeys.some(
      (key) => !Bun.deepEquals(metadata(before)[key], metadata(after)[key]),
    ),
    textFields: Object.fromEntries(
      DECISION_TEXT_FIELD_KEYS.map((key) => [
        key,
        Bun.deepEquals(metadata(before)[key], metadata(after)[key])
          ? expect.stringMatching(/^(unchanged|kept)$/u)
          : "replaced",
      ]),
    ),
    document: {
      keptByWrite: expect.any(Boolean),
      before: beforeSide,
      after: afterSide,
      textChanged,
      textShorter: (after.text ?? "").length < (before.text ?? "").length,
      treeLost:
        beforeSide.tree.type === "read" && afterSide.tree.type === "none",
    },
  };
};

/** The columns the preview names beyond its named flags, as the write changed them. */
const otherColumnsOfDifference = (before: StoredRow, after: StoredRow) =>
  changedColumns(before, after).filter((column) => !NAMED.includes(column));

/** Preview, then write, the same re-parse over the same row. */
const previewThenWrite = async (seeded: Seeded, reparse: Reparse) => {
  const previewed = await replay({ seeded, reparse, write: false });
  const before = await storedRow(seeded.id);
  const written = await replay({ seeded, reparse, write: true });
  const after = await storedRow(seeded.id);
  return { previewed, written, before, after };
};

const previewed = (report: ReplayRowReport) => {
  const preview = report.fieldPreview;
  if (preview?.type !== "previewed") {
    throw new TypeError(`Expected a preview, got ${JSON.stringify(preview)}`);
  }
  return preview;
};

const LATE_AST = astWithBlocks([
  paragraph("b1", "Alpha."),
  { ...paragraph("b2", "Beta."), role: "apparatus" },
  paragraph("b3", "Gamma."),
]);
const SHORTER_AST = astWithBlocks([paragraph("b1", "Alpha.")]);
const FEWER_BLOCKS_AST = astWithBlocks([paragraph("b1", HELD_TEXT)]);

/** A listing that names the decision and none of its detail. */
const LESS_DETAILED = {
  rawHash: "hash-of-a-listing-only-observation",
  caseNumberIsPlaceholder: true,
} as const satisfies Reparse;

const UNREAD_OUTCOME = {
  type: "unavailable",
  scope: "document",
  cause: { kind: "no-content", status: 204 },
  consecutiveCycles: 3,
} as const;

/** A less detailed observation of an item the publisher did not serve. */
const UNREAD_OBSERVATION = {
  rawHash: "hash-of-an-unread-observation",
  caseNumberIsPlaceholder: true,
  metadata: {
    celex: "62026CJ0011",
    [READ_OUTCOME_METADATA_KEY]: UNREAD_OUTCOME,
  },
} as const satisfies Reparse;

const STATES: readonly {
  name: string;
  reparse: Reparse;
  settle?: Reparse | null;
  row?: Partial<typeof caseLawDecisions.$inferInsert>;
  /** What happens to the settled row before the dry run reads it. */
  afterSettle?: (seeded: Seeded) => Promise<void>;
  /** The effect the state is named for, so the oracle never passes vacuously. */
  shows: Record<string, unknown>;
  /** The columns the preview names beyond its flags, sorted. */
  otherColumns?: readonly string[];
}[] = [
  {
    name: "a shorter text, a new date and a new document",
    reparse: {
      fulltext: "Alpha.",
      sections: [{ index: 0, type: "unknown", title: null, text: "Alpha." }],
      documentAst: SHORTER_AST,
      decisionDate: "2021-03-04",
      documentUrl: "https://publisher.example/documents/second.pdf",
    },
    shows: {
      decisionDateChanged: true,
      documentUrlChanged: true,
      document: { textChanged: true, textShorter: true },
    },
  },
  {
    name: "a reparsed late caption loses the tree",
    reparse: { documentAst: LATE_AST },
    shows: { document: { treeLost: true, after: { tree: { type: "none" } } } },
  },
  {
    name: "a held late caption counts as a tree before a reparse",
    settle: null,
    row: { documentAst: LATE_AST },
    reparse: { documentAst: EMPTY_AST },
    shows: {
      document: {
        treeLost: true,
        before: { tree: { type: "read", blocks: 3 } },
      },
    },
  },
  {
    name: "the same text with a smaller document tree",
    reparse: { documentAst: FEWER_BLOCKS_AST, sections: [] },
    shows: {
      document: {
        textChanged: false,
        treeLost: false,
        before: { tree: { type: "read", blocks: 3 } },
        after: {
          tree: { type: "read", blocks: 1 },
          sections: { type: "read", count: 0 },
        },
      },
    },
  },
  {
    name: "the same text with no document tree",
    reparse: { documentAst: EMPTY_AST },
    shows: {
      document: {
        textChanged: false,
        treeLost: true,
        after: { tree: { type: "none" } },
      },
    },
  },
  {
    name: "the other compared columns",
    reparse: {
      ecli: "ECLI:EU:C:2026:11",
      decisionType: "judgment",
      sourceUrl: "https://publisher.example/cases/11",
    },
    shows: { identifiersChanged: true },
    // The ECLI is part of the fallback identity and of the language group.
    otherColumns: [
      "decisionType",
      "ecli",
      "fallbackCohortKey",
      "fallbackIdentityKey",
      "languageGroupKey",
      "sourceUrl",
    ],
  },
  {
    name: "a newly stated sheet number alone",
    reparse: { sheetNumber: "12" },
    // The sheet number is part of the fallback identity.
    otherColumns: ["fallbackCohortKey", "fallbackIdentityKey", "sheetNumber"],
    shows: {
      metadataChanged: false,
      identifiersChanged: false,
      sourceChanged: false,
      textFieldsChanged: false,
      payloadChanged: false,
    },
  },
  {
    name: "an identifier the write states and the row lacks, alone",
    afterSettle: async ({ id }) => {
      const [first] = (await storedRow(id)).identifiers;
      if (first === undefined) {
        throw new TypeError("Expected the settled row to hold identifiers");
      }
      await db
        .delete(caseLawDecisionIdentifiers)
        .where(
          and(
            eq(caseLawDecisionIdentifiers.decisionId, id),
            eq(caseLawDecisionIdentifiers.type, first.type),
            eq(
              caseLawDecisionIdentifiers.normalizedValue,
              first.normalizedValue,
            ),
          ),
        );
    },
    reparse: {},
    shows: {
      identifiersChanged: true,
      otherColumnsChanged: [],
      sourceChanged: false,
      textFieldsChanged: false,
      payloadChanged: false,
    },
  },
  {
    name: "metadata the re-parse states differently, alone",
    reparse: {
      metadata: { celex: "62026CJ0011", keywords: ["state aid"] },
    },
    otherColumns: [],
    shows: {
      metadataChanged: true,
      sourceChanged: false,
      textFieldsChanged: false,
      identifiersChanged: false,
      payloadChanged: false,
    },
  },
  {
    name: "a publisher column the row's metadata already states, stale",
    afterSettle: async ({ id }) => {
      await db
        .update(caseLawDecisions)
        .set({
          metadata: sql`${caseLawDecisions.metadata} || '{"nssRegistryStatus":"pending"}'::jsonb`,
        })
        .where(eq(caseLawDecisions.id, id));
    },
    reparse: {
      metadata: { celex: "62026CJ0011", nssRegistryStatus: "pending" },
    },
    otherColumns: ["nssRegistryStatus"],
    shows: {
      metadataChanged: false,
      sourceChanged: false,
      textFieldsChanged: false,
      identifiersChanged: false,
      payloadChanged: false,
    },
  },
  {
    name: "a new headnote and summary",
    reparse: {
      textFields: {
        ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        [DECISION_TEXT_FIELD.HEADNOTE]: presentTextField("A new headnote."),
        [DECISION_TEXT_FIELD.SUMMARY]: presentTextField("A new summary."),
      },
    },
    shows: {
      textFieldsChanged: true,
      textFields: {
        [DECISION_TEXT_FIELD.HEADNOTE]: "replaced",
        [DECISION_TEXT_FIELD.SUMMARY]: "replaced",
      },
    },
  },
  {
    name: "a re-parse with no document, which keeps the held one",
    reparse: {
      rawHash: "hash-of-a-documentless-parse",
      sections: [],
      documentAst: EMPTY_AST,
      fulltext: undefined,
    },
    shows: {
      payloadChanged: false,
      document: { keptByWrite: true, treeLost: false, textChanged: false },
    },
  },
  {
    name: "a held row with a document tree and no text",
    settle: null,
    row: { fulltext: null, sections: null },
    reparse: { rawHash: "hash-after-the-tree-only-row" },
    shows: {
      sourceChanged: true,
      document: {
        before: { text: { type: "none" }, tree: { type: "read" } },
      },
    },
  },
  {
    name: "an extraction warning the write no longer finds",
    afterSettle: async ({ id }) => {
      await db
        .update(caseLawDecisions)
        .set({
          extractionWarnings: [
            { rule: "ast-missing", count: 1, firstOffsets: [] },
          ],
        })
        .where(eq(caseLawDecisions.id, id));
    },
    reparse: { rawHash: "hash-after-the-warning" },
    otherColumns: ["extractionWarnings"],
    shows: {
      metadataChanged: false,
      identifiersChanged: false,
      payloadChanged: false,
    },
  },
  {
    name: "a pending mirror whose held tree the write repairs, re-parsed with no document",
    afterSettle: async ({ id }) => {
      // Text the reader keeps, beside a tree its schema refuses.
      await db
        .update(caseLawDecisions)
        .set({
          corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
          documentAst: sql`${JSON.stringify({ blocks: "not a list of blocks" })}::text::jsonb`,
        })
        .where(eq(caseLawDecisions.id, id));
    },
    reparse: { fulltext: "", sections: [], documentAst: EMPTY_AST },
    shows: {
      mirrorPending: true,
      payloadChanged: true,
      document: { keptByWrite: false, textChanged: false },
    },
  },
  {
    name: "a less detailed observation that records an unread outcome",
    reparse: UNREAD_OBSERVATION,
    otherColumns: [],
    shows: {
      keepsExistingDetail: true,
      metadataChanged: true,
      payloadChanged: false,
      document: { keptByWrite: true, textChanged: false, treeLost: false },
    },
  },
];

describe("a dry run's preview equals what the write then changes", () => {
  for (const state of STATES) {
    test(state.name, async () => {
      const seeded = await seedRow({
        ...(state.settle === undefined ? {} : { settle: state.settle }),
        ...(state.row === undefined ? {} : { row: state.row }),
      });
      await state.afterSettle?.(seeded);
      const {
        previewed: report,
        written,
        before,
        after,
      } = await previewThenWrite(seeded, state.reparse);
      expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_APPLY);
      expect(written.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
      // The dry run states what it does not compare; the write has no need.
      expect(report.notCompared).toEqual(REPLAY_NOT_COMPARED);
      expect(written.notCompared).toBeUndefined();
      expect(JSON.parse(replayResultLine(written))).not.toHaveProperty(
        "notCompared",
      );
      const preview = previewed(report);
      expect(preview).toMatchObject(state.shows);
      expect(preview).toMatchObject(previewOfDifference(before, after));
      const otherColumns: string[] = preview.otherColumnsChanged.toSorted();
      expect(otherColumns).toEqual(otherColumnsOfDifference(before, after));
      if (state.otherColumns !== undefined) {
        expect(otherColumns).toEqual([...state.otherColumns]);
      }
      // A row that would apply is never unexplained.
      expect(
        preview.mirrorPending ||
          preview.sourceChanged ||
          preview.textFieldsChanged ||
          preview.payloadChanged ||
          preview.caseNumberChanged ||
          preview.courtChanged ||
          preview.decisionDateChanged ||
          preview.documentUrlChanged ||
          preview.metadataChanged ||
          preview.identifiersChanged ||
          preview.otherColumnsChanged.length > 0,
      ).toBe(true);
    });
  }

  test("a successful replay records shared rule proof separately from the preview", async () => {
    const seeded = await seedRow({ settle: null });
    const rawKey = rawSourcePayloadKey({
      owner: {
        family: RAW_SOURCE_FAMILY.CASE_LAW,
        sourceId: seeded.sourceId,
        documentId: seeded.id,
      },
      data: STORED_PAYLOAD,
    });
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key: rawKey })
      .where(eq(caseLawDecisions.id, seeded.id));
    const evidence = { [RTF_RESIDUE_RULE_ID]: "present" } as const;
    const {
      previewed: report,
      written,
      before,
      after,
    } = await previewThenWrite(seeded, {
      fulltext: "Alpha.",
      sections: [{ index: 0, type: "unknown", title: null, text: "Alpha." }],
      documentAst: SHORTER_AST,
      sharedTextRuleEvidence: evidence,
    });
    expect(written.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
    expect(before.row.sharedTextRuleVersions).toBeNull();
    expect(before.row.sharedTextRuleEvidence).toBeNull();
    expect(after.row.parsedSourceRawS3Key).toBe(rawKey);
    expect(after.row.sharedTextRuleEpoch).toBe(
      SHARED_TEXT_RULE_CURRENT_EPOCH === SHARED_TEXT_RULE_BASELINE_EPOCH
        ? null
        : SHARED_TEXT_RULE_CURRENT_EPOCH,
    );
    expect(after.row.sharedTextRuleVersions).toEqual(
      SHARED_TEXT_RULE_CURRENT_VERSIONS,
    );
    expect(after.row.sharedTextRuleEvidence).toEqual(evidence);
    expect(otherColumnsOfDifference(before, after)).toEqual(
      previewed(report).otherColumnsChanged.toSorted(),
    );
  });

  test("a less detailed observation of a settled row is unchanged, as the write leaves it", async () => {
    const seeded = await seedRow();
    const reparse: Reparse = {
      // A new hash, so the write runs instead of the input proof skipping it.
      rawHash: "hash-of-a-less-detailed-observation",
      caseNumberIsPlaceholder: true,
      decisionDate: "2021-03-04",
      documentUrl: "https://publisher.example/documents/second.pdf",
      fulltext: "Alpha.",
      sections: [{ index: 0, type: "unknown", title: null, text: "Alpha." }],
      documentAst: SHORTER_AST,
    };
    const report = await replay({ seeded, reparse, write: false });
    const before = await storedRow(seeded.id);
    const written = await replay({ seeded, reparse, write: true });
    const after = await storedRow(seeded.id);
    // The write ran, as the input is not proved: it moved the row's
    // observation watermark, and nothing it describes.
    expect(written.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
    expect(after.row.sourceObservationHash).not.toEqual(
      before.row.sourceObservationHash,
    );
    expect(changedColumns(before, after)).toEqual([]);
    expect(after.row.metadata).toEqual(before.row.metadata);
    expect(sideOf(after)).toEqual(sideOf(before));
    // And the dry run said so before it.
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
    expect(report.fieldPreview).toBeUndefined();
  });

  test("a less detailed observation the write would not project is read as the write settles it", async () => {
    const seeded = await seedRow();
    const reparse: Reparse = {
      rawHash: "hash-of-a-less-detailed-unprojectable-observation",
      caseNumberIsPlaceholder: true,
      // Citation scopes with no usable tree: a projection would refuse it,
      // but the write settles a less detailed observation before it plans.
      documentAst: EMPTY_AST,
      citationScopes: [
        { opinionId: "majority", blockIds: ["b1"], boundaries: "proven" },
      ],
    };
    const report = await replay({ seeded, reparse, write: false });
    const written = await replay({ seeded, reparse, write: true });
    expect(written.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  });

  test("a less detailed observation is unchanged when the mirror the walk read pending settles before the write", async () => {
    const seeded = await seedRow();
    const mirror = async (
      status: (typeof CASE_LAW_CORPUS_MIRROR_STATUS)[keyof typeof CASE_LAW_CORPUS_MIRROR_STATUS],
    ) =>
      await db
        .update(caseLawDecisions)
        .set({ corpusMirrorStatus: status })
        .where(eq(caseLawDecisions.id, seeded.id));
    await mirror(CASE_LAW_CORPUS_MIRROR_STATUS.PENDING);
    const before = await storedRow(seeded.id);
    const written = await replay({
      seeded,
      reparse: LESS_DETAILED,
      write: true,
      atWrite: async () => await mirror(CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED),
    });
    const after = await storedRow(seeded.id);
    // The settled row takes only the observation, which changes nothing.
    expect(after.row.sourceObservationHash).toBe(LESS_DETAILED.rawHash);
    expect(after.row.metadata).toEqual(before.row.metadata);
    expect(written.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  });

  test.each([
    {
      name: "the outcome the walk would record is recorded before the write",
      before: { recorded: false, atWrite: true },
      outcome: REPLAY_ROW_OUTCOME.UNCHANGED,
    },
    {
      name: "the outcome the walk found recorded is cleared before the write",
      before: { recorded: true, atWrite: false },
      outcome: REPLAY_ROW_OUTCOME.APPLIED,
    },
  ])(
    "an unread observation reads as its write changed the row when $name",
    async ({ before, outcome }) => {
      const seeded = await seedRow();
      const record = async (recorded: boolean) =>
        await db
          .update(caseLawDecisions)
          .set({
            metadata: recorded
              ? sql`jsonb_set(coalesce(${caseLawDecisions.metadata}, '{}'::jsonb), ${`{${READ_OUTCOME_METADATA_KEY}}`}::text[], ${JSON.stringify(UNREAD_OUTCOME)}::text::jsonb)`
              : sql`${caseLawDecisions.metadata} - ${READ_OUTCOME_METADATA_KEY}::text`,
          })
          .where(eq(caseLawDecisions.id, seeded.id));
      await record(before.recorded);
      const written = await replay({
        seeded,
        reparse: UNREAD_OBSERVATION,
        write: true,
        atWrite: async () => await record(before.atWrite),
      });
      const after = await storedRow(seeded.id);
      expect(after.row.metadata?.[READ_OUTCOME_METADATA_KEY]).toEqual(
        UNREAD_OUTCOME,
      );
      expect(written.outcome).toBe(outcome);
    },
  );

  test("a cited US decision the write annotated is unchanged on its own re-parse", async () => {
    const cited = "See 347 U.S. 483. Id. at 495.";
    const parsedTree = astWithBlocks([paragraph("b1", cited)]);
    const us: Reparse = {
      country: "USA",
      court: "Supreme Court of the United States",
      courtId: "scotus",
      sourceDocumentId: "opinion-11",
      fulltext: cited,
      sections: [{ index: 0, type: "unknown", title: null, text: cited }],
      documentAst: parsedTree,
      citationScopes: [
        { opinionId: "majority", blockIds: ["b1"], boundaries: "proven" },
      ],
    };
    const seeded = await seedRow({
      settle: us,
      row: {
        country: "USA",
        court: "Supreme Court of the United States",
        courtId: "scotus",
        sourceDocumentId: "opinion-11",
      },
    });
    // The write stores the tree with its citations annotated, so the stored
    // tree is not the one the parser returns.
    expect((await storedRow(seeded.id)).ast).not.toEqual(parsedTree);
    const report = await replay({ seeded, reparse: us, write: false });
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  });

  test("a held tree with no text is a tree, never unread", async () => {
    const seeded = await seedRow({
      settle: null,
      row: { fulltext: null, sections: null },
    });
    const preview = previewed(
      await replay({
        seeded,
        reparse: { rawHash: "hash-after-the-tree-only-row" },
        write: false,
      }),
    );
    expect(preview.document.before).toEqual({
      text: { type: "none" },
      tree: { type: "read", blocks: HELD_AST.blocks.length },
      sections: { type: "read", count: 0 },
    });
  });

  test("a held tree that cannot be read is not said to be lost, nor kept", async () => {
    const seeded = await seedRow();
    // The row keeps its tree in storage, readable there.
    const astS3Key = `case-law/ast/${seeded.id}.json`;
    fake.put(
      envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET,
      astS3Key,
      zstdCompress(JSON.stringify(HELD_AST)),
    );
    await db
      .update(caseLawDecisions)
      .set({ astS3Key })
      .where(eq(caseLawDecisions.id, seeded.id));
    const healthy = previewed(
      await replay({
        seeded,
        reparse: { fulltext: "Alpha.", documentAst: EMPTY_AST },
        write: false,
      }),
    );
    expect(healthy.document.before.tree).toEqual({
      type: "read",
      blocks: HELD_AST.blocks.length,
    });
    // Then storage cannot serve it.
    const requests = fake.requests.length;
    fake.failNext({
      method: "GET",
      keyIncludes: astS3Key,
      code: "InternalError",
      status: 500,
      times: 100,
    });
    const report = await replay({
      seeded,
      reparse: { fulltext: "Alpha.", documentAst: EMPTY_AST },
      write: false,
    });
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_APPLY);
    // The failure is the one injected, on the tree's own key.
    expect(
      fake.requests
        .slice(requests)
        .some(({ method, key }) => method === "GET" && key === astS3Key),
    ).toBe(true);
    const preview = previewed(report);
    expect(preview.document.before.tree).toEqual({ type: "unreadable" });
    expect(preview.document.treeLost).toBeNull();
  });
});

test("a row that holds no document, re-parsed with none, is unchanged", async () => {
  const NO_DOCUMENT: Reparse = {
    fulltext: "",
    sections: [],
    documentAst: EMPTY_AST,
  };
  const seeded = await seedRow({
    row: { fulltext: null, sections: null, documentAst: EMPTY_AST },
    settle: NO_DOCUMENT,
  });
  // The write marked the row as listing-only; the same observation again
  // would store exactly that.
  const report = await replay({ seeded, reparse: NO_DOCUMENT, write: false });
  expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  // Unchanged in what replay compares, which the row says is not all.
  expect(report.notCompared).toEqual(REPLAY_NOT_COMPARED);
});

describe("what a preview costs, and when it is given", () => {
  const CHANGE: Reparse = { fulltext: "Alpha.", documentAst: SHORTER_AST };

  test("an unchanged row is unchanged, with no preview", async () => {
    const seeded = await seedRow();
    const report = await replay({ seeded, reparse: SETTLED, write: false });
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
    expect(report.fieldPreview).toBeUndefined();
  });

  test("a dry run not asked for a preview gives none", async () => {
    const seeded = await seedRow();
    const report = await replay({
      seeded,
      reparse: CHANGE,
      write: false,
      fieldPreview: false,
    });
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_APPLY);
    expect(report.fieldPreview).toBeUndefined();
  });

  test("a write performs no preview read, even when one is asked for", async () => {
    const statements = async (fieldPreview: boolean) => {
      const seeded = await seedRow();
      queries.length = 0;
      const requests = fake.requests.length;
      const report = await replay({
        seeded,
        reparse: CHANGE,
        write: true,
        fieldPreview,
      });
      expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
      expect(report.fieldPreview).toBeUndefined();
      return {
        queries: [...queries],
        objectReads: fake.requests
          .slice(requests)
          .filter(({ method }) => method === "GET").length,
      };
    };
    expect(await statements(true)).toEqual(await statements(false));
    // The comparison can see a preview's reads: a dry run's are more.
    const dryRun = async (fieldPreview: boolean) => {
      const seeded = await seedRow();
      queries.length = 0;
      await replay({ seeded, reparse: CHANGE, write: false, fieldPreview });
      return queries.length;
    };
    expect(await dryRun(true)).toBeGreaterThan(await dryRun(false));
  });

  test("a row that moves after the walk read it is said to have changed, with no flags", async () => {
    const seeded = await seedRow();
    const report = await replay({
      seeded,
      reparse: CHANGE,
      write: false,
      // Read after the walk read the row, before the preview reads it again.
      readStoredRaw: async () => {
        await db
          .update(caseLawDecisions)
          .set({ updatedAt: new Date(Date.UTC(2030, 0, 1)) })
          .where(eq(caseLawDecisions.id, seeded.id));
        return new TextEncoder().encode(STORED_PAYLOAD);
      },
    });
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_APPLY);
    expect(report.fieldPreview).toEqual({ type: "row-changed" });
  });

  test("an unchanged row that moves while it is read is said to have changed", async () => {
    const seeded = await seedRow();
    const report = await replay({
      seeded,
      // The seeded observation again: unchanged, read across a write.
      reparse: {},
      write: false,
      readStoredRaw: async () => {
        await db
          .update(caseLawDecisions)
          .set({ updatedAt: new Date(Date.UTC(2030, 0, 1)) })
          .where(eq(caseLawDecisions.id, seeded.id));
        return new TextEncoder().encode(STORED_PAYLOAD);
      },
    });
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
    expect(report.fieldPreview).toEqual({ type: "row-changed" });
  });

  test("the operator's results file carries the preview and no text", async () => {
    const seeded = await seedRow();
    const report = await replay({ seeded, reparse: CHANGE, write: false });
    const line = replayResultLine(report);
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({
      id: seeded.id,
      caseNumber: report.caseNumber,
      language: report.language,
      outcome: REPLAY_ROW_OUTCOME.WOULD_APPLY,
      rejection: null,
      refusedTextRule: null,
      failure: null,
      detail: null,
      fieldPreview: report.fieldPreview,
      // Counts only: the references themselves never reach the file.
      citations: {
        type: "compared",
        before: 0,
        after: 0,
        lost: 0,
        gained: 0,
        keyless: { before: 0, after: 0 },
      },
      citationLossAccepted: false,
      unwritten: null,
      notCompared: [...REPLAY_NOT_COMPARED],
    });
    expect(line).not.toContain("Alpha.");
    expect(line).not.toContain("Gamma.");
  });
});
