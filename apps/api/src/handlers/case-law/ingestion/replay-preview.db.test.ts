import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, asc, eq } from "drizzle-orm";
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
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_COMPARED_COLUMNS,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
  replayResultLine,
} from "@/api/handlers/case-law/ingestion/replay";
import type {
  ReplayComparedColumn,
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
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  readCorpusAst,
  readCorpusSections,
  readCorpusText,
} from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestPglite } from "@/api/tests/pglite-test-db";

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

const scopedDb: ScopedDb = async (callback) =>
  // SAFETY: pglite stands in for the transaction the pipeline expects.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the pglite handle is the test's transaction
  await callback(db as unknown as Transaction);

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
}: {
  seeded: Seeded;
  reparse: Reparse;
  write: boolean;
  fieldPreview?: boolean;
  readStoredRaw?: () => Promise<Uint8Array>;
}): Promise<ReplayRowReport> => {
  const sourceLease = write
    ? await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })
    : null;
  if (write && sourceLease === null) {
    throw new TypeError("Expected the source ingestion lease to be free");
  }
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
    await sourceLease?.release();
  }
  const [report] = rows;
  if (report === undefined) {
    throw new TypeError("Expected one replayed row");
  }
  return report;
};

const readTombstones = async (
  locations: Parameters<ReturnType<typeof corpusTombstoneReaderForTx>>[0],
) =>
  // SAFETY: pglite stands in for the transaction the reader expects.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the pglite handle is the test's transaction
  await corpusTombstoneReaderForTx(db as unknown as Transaction)(locations);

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

const sideOf = ({ ast, sections, text }: StoredRow): ReplayDocumentSide => ({
  text:
    (text ?? "") === ""
      ? { type: "none" }
      : { type: "read", length: (text ?? "").length },
  tree: hasUsableAst(ast)
    ? { type: "read", blocks: ast.blocks.length }
    : { type: "none" },
  sections: { type: "read", count: sections?.length ?? 0 },
});

const NAMED: readonly ReplayComparedColumn[] = [
  "caseNumber",
  "court",
  "decisionDate",
  "documentUrl",
  "language",
];

/** The preview the difference between two stored rows makes true. */
const previewOfDifference = (
  before: StoredRow,
  after: StoredRow,
): Omit<
  Extract<ReplayFieldPreview, { type: "previewed" }>,
  "keepsExistingDetail" | "mirrorPending" | "sourceChanged"
> => {
  const textFieldKeys = [
    ...DECISION_TEXT_FIELD_KEYS,
    DECISION_TEXT_ABSENCE_METADATA_KEY,
    DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY,
  ];
  const changed = (column: ReplayComparedColumn) =>
    before.row[column] !== after.row[column];
  const metadata = (row: StoredRow) => row.row.metadata ?? {};
  const textChanged = (before.text ?? "") !== (after.text ?? "");
  const beforeSide = sideOf(before);
  const afterSide = sideOf(after);
  return {
    type: "previewed",
    caseNumberChanged: changed("caseNumber"),
    courtChanged: changed("court"),
    decisionDateChanged: changed("decisionDate"),
    documentUrlChanged: changed("documentUrl"),
    languageChanged: before.row.language !== after.row.language,
    identifiersChanged: !Bun.deepEquals(before.identifiers, after.identifiers),
    // The document as read back, whichever storage holds it.
    payloadChanged: !Bun.deepEquals(
      { text: before.text ?? "", sections: before.sections, ast: before.ast },
      { text: after.text ?? "", sections: after.sections, ast: after.ast },
    ),
    textFieldsChanged: textFieldKeys.some(
      (key) => !Bun.deepEquals(metadata(before)[key], metadata(after)[key]),
    ),
    otherColumnsChanged: REPLAY_COMPARED_COLUMNS.filter(
      (column) => !NAMED.includes(column) && changed(column),
    ),
    textFields: Object.fromEntries(
      DECISION_TEXT_FIELD_KEYS.map((key) => [
        key,
        Bun.deepEquals(metadata(before)[key], metadata(after)[key])
          ? expect.stringMatching(/^(unchanged|kept)$/u)
          : "replaced",
      ]),
    ) as Extract<ReplayFieldPreview, { type: "previewed" }>["textFields"],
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

const SHORTER_AST = astWithBlocks([paragraph("b1", "Alpha.")]);
const FEWER_BLOCKS_AST = astWithBlocks([paragraph("b1", HELD_TEXT)]);

const STATES: readonly {
  name: string;
  reparse: Reparse;
  settle?: Reparse | null;
  row?: Partial<typeof caseLawDecisions.$inferInsert>;
  /** What happens to the settled row before the dry run reads it. */
  afterSettle?: (seeded: Seeded) => Promise<void>;
  /** The effect the state is named for, so the oracle never passes vacuously. */
  shows: Record<string, unknown>;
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
    shows: {
      // In REPLAY_COMPARED_COLUMNS order.
      otherColumnsChanged: ["ecli", "decisionType", "sourceUrl"],
      identifiersChanged: true,
    },
  },
  {
    name: "a newly stated sheet number alone",
    reparse: { sheetNumber: "12" },
    shows: {
      otherColumnsChanged: ["sheetNumber"],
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
      document: {
        before: { text: { type: "none" }, tree: { type: "read" } },
      },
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
      const preview = previewed(report);
      expect(preview).toMatchObject(state.shows);
      expect(preview).toMatchObject(previewOfDifference(before, after));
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
          preview.languageChanged ||
          preview.identifiersChanged ||
          preview.otherColumnsChanged.length > 0,
      ).toBe(true);
    });
  }

  test("a less detailed observation of a settled row is unchanged, as the write leaves it", async () => {
    const seeded = await seedRow();
    const reparse: Reparse = {
      caseNumberIsPlaceholder: true,
      decisionDate: "2021-03-04",
      documentUrl: "https://publisher.example/documents/second.pdf",
      fulltext: "Alpha.",
      sections: [{ index: 0, type: "unknown", title: null, text: "Alpha." }],
      documentAst: SHORTER_AST,
    };
    const report = await replay({ seeded, reparse, write: false });
    expect(report.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
    expect(report.fieldPreview).toBeUndefined();
    const before = await storedRow(seeded.id);
    await replay({ seeded, reparse, write: true });
    const after = await storedRow(seeded.id);
    expect(previewOfDifference(before, after)).toMatchObject({
      decisionDateChanged: false,
      documentUrlChanged: false,
      textFieldsChanged: false,
      otherColumnsChanged: [],
      document: { textChanged: false, treeLost: false },
    });
    expect(sideOf(after)).toEqual(sideOf(before));
  });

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
      detail: null,
      fieldPreview: report.fieldPreview,
    });
    expect(line).not.toContain("Alpha.");
    expect(line).not.toContain("Gamma.");
  });
});
