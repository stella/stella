import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, getTableName, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { propertyTestTimeout } from "@stll/property-testing";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  relations,
} from "@/api/db/schema";
import { applyDecisionBatch } from "@/api/handlers/case-law/ingestion/pipeline/batch";
import { prepareCaseLawIngestionBatch } from "@/api/handlers/case-law/ingestion/pipeline/batch-types";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { CASE_LAW_REVIEW_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/review-outcomes";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { zstdDecompressToString } from "@/api/lib/compression";
import { PACK_MEMBER_POINTER } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  CorpusPackError,
  decodePackFooter,
} from "@/api/lib/legal-search/corpus-pack";
import type {
  EncodedPack,
  PackFooterMember,
} from "@/api/lib/legal-search/corpus-pack";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

// Write budget of a new decision in object-storage mode (defect class:
// write-then-trim). A new decision's row is written ONCE: inserted with its
// pack pointers, its projection epoch and its parse proof, never with its
// payload in Postgres to be trimmed afterwards. Every row version this test
// sees beyond the insert fails it, unless each column that version changes
// is named below with the reason it cannot be part of the insert.

type DecisionColumn = keyof typeof caseLawDecisions.$inferSelect;

/** A later version a new decision may take, and why the insert cannot carry it. */
type DocumentedExtraVersion = {
  /** Every column such a version may change. */
  columns: readonly DecisionColumn[];
  why: string;
};

/** None today: a new decision takes exactly one row version. */
const DOCUMENTED_EXTRA_VERSIONS: readonly DocumentedExtraVersion[] = [];

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fakeS3: ReturnType<typeof startFakeS3>;

beforeAll(async () => {
  fakeS3 = startFakeS3();
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = createIngestionRoleScopedDb(db);
  // Every version a decision row takes, what it changed, and whether it
  // held the payload in Postgres.
  await client.exec(`
    CREATE TABLE test_decision_row_versions (
      decision_id uuid NOT NULL,
      op text NOT NULL,
      payload_in_postgres boolean NOT NULL,
      changed text[] NOT NULL
    );
    GRANT ALL ON test_decision_row_versions TO PUBLIC;
    CREATE FUNCTION test_record_decision_row_version() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER AS $fn$
    BEGIN
      INSERT INTO test_decision_row_versions VALUES (
        NEW.id,
        TG_OP,
        NEW.fulltext IS NOT NULL
          OR NEW.sections IS NOT NULL
          OR NEW.document_ast IS NOT NULL,
        CASE WHEN TG_OP = 'UPDATE' THEN ARRAY(
          SELECT n.key
          FROM jsonb_each(to_jsonb(NEW)) n
          JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
          WHERE n.value IS DISTINCT FROM o.value
          ORDER BY n.key
        ) ELSE ARRAY[]::text[] END
      );
      RETURN NULL;
    END
    $fn$;
    CREATE TRIGGER zzz_test_record_decision_row_version
    AFTER INSERT OR UPDATE ON case_law_decisions
    FOR EACH ROW EXECUTE FUNCTION test_record_decision_row_version();
  `);
}, propertyTestTimeout(120_000));

afterAll(async () => {
  fakeS3.stop();
  await client.close();
});

const DECISIONS_PER_BATCH = 8;

const record = (sourceKey: string, n: number): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: `7 As ${n}/2019`,
    sourceDocumentId: `${sourceKey}-${n}`,
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    decisionDate: "2019-05-02",
    decisionType: "rozsudek",
    fulltext: `Nejvyšší správní soud rozhodl ve věci stěžovatele č. ${n}.`,
    // A reviewed decision, so the insert carries the review version the
    // review write would otherwise stamp in a second version.
    metadata: {
      publisherReviews: [
        {
          reviewedCaseNumber: `25 A ${n}/2018-40`,
          reviewedCourt: "Krajský soud v Brně",
          reviewedDecisionDate: "2018-11-20",
          outcome: "upheld",
        },
      ],
    },
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    // A raw object, so the insert has a parse proof to carry.
    sourceRaw: `<p>Rozsudek č. ${n}</p>`,
    rawHash: `${sourceKey}-hash-${n}`,
    documentAst: {},
  });

type Transfer = {
  corpus: CaseLawCorpusDependencies;
  landed: EncodedPack[];
};

const transfer = (
  before?: (packs: readonly EncodedPack[]) => Promise<void>,
): Transfer => {
  const landed: EncodedPack[] = [];
  return {
    landed,
    corpus: {
      mode: "canonical",
      transfer: {
        layout: "packs",
        writeObjects: refuseObjectWrites,
        putPacks: async ({ packs }) => {
          await before?.(packs);
          landed.push(...packs);
          return Result.ok(undefined);
        },
      },
    },
  };
};

const applyNewDecisions = async (
  corpus: CaseLawCorpusDependencies,
  count = DECISIONS_PER_BATCH,
) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `insert-settled-${sourceId}`,
    name: "insert settled budget fixture",
  });
  const decisions = Array.from({ length: count }, (_, n) =>
    record(sourceId, n + 1),
  );
  // Every version this batch writes, under any id, is this batch's.
  await client.exec("DELETE FROM test_decision_row_versions");
  const applied = await applyDecisionBatch(
    {
      batch: prepareCaseLawIngestionBatch({ decisions }).unwrap(),
      sourceId,
      scopedDb,
      observation: { order: 1n, observedAt: new Date("2026-12-01T00:00:00Z") },
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus,
      polarityRules: new Map(),
      context: { adapterKey: "insert-settled-budget", cursor: "page-1" },
    },
    // Records of an ordinary source overlap, as a crawl page's do.
    async () => sourceContractForAdapter(ADAPTER_KEYS.CZ_NS),
  );
  expect(applied.halt).toBeNull();
  expect(applied.inserted).toBe(count);
  const rows = await db
    .select({
      id: caseLawDecisions.id,
      mirror: caseLawDecisions.corpusMirrorStatus,
      textKey: caseLawDecisions.textS3Key,
      fulltext: caseLawDecisions.fulltext,
      parsedInputState: caseLawDecisions.parsedInputState,
      projectionEpoch: caseLawDecisions.projectionEpoch,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  expect(rows).toHaveLength(count);
  return { sourceId, rows, ids: rows.map(({ id }) => id), decisions };
};

/** Every version since the batch began; under another id, a test failure. */
const versionsOf = async (ids: readonly SafeId<"caseLawDecision">[]) => {
  const { rows } = await client.query<{
    decision_id: string;
    op: string;
    payload_in_postgres: boolean;
    changed: string[];
  }>(
    `SELECT decision_id, op, payload_in_postgres, changed
     FROM test_decision_row_versions`,
  );
  const known = new Set<string>(ids);
  expect(rows.filter(({ decision_id }) => !known.has(decision_id))).toEqual([]);
  return rows;
};

const documentedColumns = new Set(
  DOCUMENTED_EXTRA_VERSIONS.flatMap(({ columns }) =>
    columns.map((column) => caseLawDecisions[column].name),
  ),
);

/** The versions beyond the insert that no documented exception covers. */
const undocumentedVersions = (
  versions: Awaited<ReturnType<typeof versionsOf>>,
) =>
  versions.filter(
    ({ op, changed }) =>
      op !== "INSERT" &&
      (changed.length === 0 ||
        changed.some((column) => !documentedColumns.has(column))),
  );

const expectSettledOnce = async (ids: readonly SafeId<"caseLawDecision">[]) => {
  const versions = await versionsOf(ids);
  expect(versions.filter(({ op }) => op === "INSERT")).toHaveLength(ids.length);
  expect(undocumentedVersions(versions)).toEqual([]);
  expect(versions.filter((version) => version.payload_in_postgres)).toEqual([]);
  expect(
    await db
      .select({ id: caseLawCorpusUploadIntents.id })
      .from(caseLawCorpusUploadIntents)
      .where(inArray(caseLawCorpusUploadIntents.decisionId, [...ids])),
  ).toEqual([]);
  const refs = await db
    .select({
      decisionId: caseLawCorpusPackRefs.decisionId,
      packKey: caseLawCorpusPackRefs.packKey,
    })
    .from(caseLawCorpusPackRefs)
    .where(inArray(caseLawCorpusPackRefs.decisionId, [...ids]));
  expect(refs).toHaveLength(ids.length * 3);
  return refs;
};

/** The UTF-8 size of each decision's text member, read out of the packs. */
const textBytesIn = async (
  landed: readonly EncodedPack[],
): Promise<Map<string, number>> => {
  const sizes = new Map<string, number>();
  for (const pack of landed) {
    const footer = (await decodePackFooter(pack.bytes)).unwrap();
    for (const member of footer.members) {
      if (member.kind === "text") {
        const text = zstdDecompressToString(
          pack.bytes.subarray(member.offset, member.offset + member.length),
        );
        sizes.set(member.documentId, Buffer.byteLength(text, "utf-8"));
      }
    }
  }
  return sizes;
};

/** Every member the landed packs lay out, by its pack, offset and length. */
const footerMembersIn = async (
  landed: readonly EncodedPack[],
): Promise<Map<string, PackFooterMember>> => {
  const members = new Map<string, PackFooterMember>();
  for (const pack of landed) {
    const footer = (await decodePackFooter(pack.bytes)).unwrap();
    for (const member of footer.members) {
      members.set(`${pack.packKey}@${member.offset}+${member.length}`, member);
    }
  }
  return members;
};

/** Each row points into one of the packs that landed, as its refs say. */
const expectPointsIntoLanded = async (
  ids: readonly SafeId<"caseLawDecision">[],
  refs: readonly { decisionId: string; packKey: string }[],
  landed: readonly EncodedPack[],
) => {
  const landedKeys = new Set(landed.map(({ packKey }) => packKey));
  expect(refs.filter(({ packKey }) => !landedKeys.has(packKey))).toEqual([]);
  const rows = await db
    .select({
      id: caseLawDecisions.id,
      textKey: caseLawDecisions.textS3Key,
      sectionsKey: caseLawDecisions.normalizedS3Key,
      astKey: caseLawDecisions.astS3Key,
      contentHash: caseLawDecisions.contentHash,
      reviewVersion: caseLawDecisions.reviewExtractionVersion,
      fulltextBytes: caseLawDecisions.fulltextBytes,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [...ids]));
  expect(rows).toHaveLength(ids.length);
  const storedTextBytes = await textBytesIn(landed);
  const footerMembers = await footerMembersIn(landed);
  for (const row of rows) {
    // The row's declared size is the text its pack holds, measured there: the
    // trimmed row has no inline text, so this is the only record of its size.
    expect(row.fulltextBytes).toBe(storedTextBytes.get(row.id) ?? -1);
    const rowRefs = refs
      .filter(({ decisionId }) => decisionId === row.id)
      .map(({ packKey }) => packKey);
    const pointers = [row.textKey, row.sectionsKey, row.astKey].map((key) =>
      key === null ? null : parseCorpusLocation(key),
    );
    expect(
      pointers.map((pointer) =>
        pointer?.type === "packed" ? pointer.packKey : null,
      ),
    ).toEqual(rowRefs.length === 3 ? rowRefs : ["three refs expected"]);
    // Each pointer names the member its pack's own footer lays out at that
    // range: this decision's payload of the column's kind, under the digest
    // the pointer carries. A pointer swapped between columns or decisions
    // lands on another member.
    for (const [kind, key] of [
      ["text", row.textKey],
      ["sections", row.sectionsKey],
      ["ast", row.astKey],
    ] as const) {
      const location = key === null ? null : parseCorpusLocation(key);
      const packed = location?.type === "packed" ? location : null;
      expect({
        kind,
        member:
          packed === null
            ? null
            : (footerMembers.get(
                `${packed.packKey}@${packed.offset}+${packed.length}`,
              ) ?? null),
      }).toEqual({
        kind,
        member: expect.objectContaining({
          documentId: row.id,
          kind,
          sha256: packed?.sha256,
        }),
      });
    }
    expect(row.contentHash).not.toBeNull();
    expect(row.reviewVersion).toBe(CASE_LAW_REVIEW_EXTRACTION_VERSION);
  }
};

test("refreshing settled decisions verifies pack references without rewriting them", async () => {
  const { corpus } = transfer();
  const { sourceId, decisions, ids } = await applyNewDecisions(corpus, 25);
  await expectSettledOnce(ids);
  const statements: string[] = [];
  const measured = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
    logger: {
      logQuery(query) {
        statements.push(query);
      },
    },
  });
  const refreshed = await applyDecisionBatch(
    {
      batch: prepareCaseLawIngestionBatch({ decisions }).unwrap(),
      sourceId,
      scopedDb: createIngestionRoleScopedDb(measured),
      observation: { order: 2n, observedAt: new Date("2026-12-02T00:00:00Z") },
      refresh: DECISION_REFRESH.ALWAYS,
      corpus,
      polarityRules: new Map(),
      context: { adapterKey: "insert-settled-budget", cursor: "page-1" },
    },
    async () => sourceContractForAdapter(ADAPTER_KEYS.CZ_NS),
  );
  expect(refreshed.halt).toBeNull();
  const versions = await versionsOf(ids);
  expect(
    versions
      .filter(({ changed }) =>
        changed.includes(caseLawDecisions.sourceObservationOrder.name),
      )
      .map(({ decision_id }) => decision_id),
  ).toEqual(expect.arrayContaining(ids));
  const pointers = Object.values(PACK_MEMBER_POINTER);
  expect(
    versions.filter(({ changed }) =>
      pointers.some(({ name }) => changed.includes(name)),
    ),
  ).toEqual([]);
  expect(statements.length).toBeGreaterThan(0);
  const referenceStatements = statements.filter((query) =>
    query.includes(getTableName(caseLawCorpusPackRefs)),
  );
  // Planning and the commit fence each check all members in one indexed read.
  expect(referenceStatements.length).toBeGreaterThan(0);
  expect(referenceStatements.length).toBeLessThanOrEqual(2 * ids.length);
  for (const statement of referenceStatements) {
    expect(statement).toMatch(/^select /iu);
    expect(statement).not.toMatch(/\b(insert|update|delete)\b/iu);
  }
});

describe("a new decision in object-storage mode", () => {
  test("is inserted once, settled, from one pack the batch shares", async () => {
    const { corpus, landed } = transfer();
    const { rows, ids } = await applyNewDecisions(corpus);

    for (const row of rows) {
      expect(row.mirror).toBe(CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED);
      expect(row.textKey).not.toBeNull();
      expect(row.fulltext).toBeNull();
      expect(row.parsedInputState).toBe("parsed");
    }
    // One transfer for the batch's new decisions, before any of their rows.
    expect(landed).toHaveLength(1);
    await expectPointsIntoLanded(ids, await expectSettledOnce(ids), landed);
  });

  test("with a generation to project into, carries its epoch in the insert", async () => {
    await db.insert(corpusIndexGenerations).values({
      family: "case_law",
      generation: "case_law_v5",
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS.case_law_v5,
      ),
      status: "building",
    });
    try {
      const { corpus } = transfer();
      const { rows, ids } = await applyNewDecisions(corpus);

      for (const row of rows) {
        expect(row.mirror).toBe(CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED);
        expect(row.projectionEpoch).toBe(1n);
      }
      const states = await db
        .select({ epoch: corpusIndexProjectionStates.desiredEpoch })
        .from(corpusIndexProjectionStates)
        .where(inArray(corpusIndexProjectionStates.entityId, [...ids]));
      expect(states).toHaveLength(ids.length);
      expect(states.every(({ epoch }) => epoch === 1n)).toBe(true);
      await expectSettledOnce(ids);
    } finally {
      await db
        .delete(corpusIndexProjectionStates)
        .where(eq(corpusIndexProjectionStates.family, "case_law"));
      await db
        .delete(corpusIndexGenerations)
        .where(eq(corpusIndexGenerations.family, "case_law"));
    }
  });

  test("whose staged reservation lapsed is written pending and still settles", async () => {
    let transfers = 0;
    const { corpus } = transfer(async () => {
      transfers += 1;
      if (transfers === 1) {
        // The cleanup worker took the stage's reservations before the rows
        // could claim them.
        await db
          .update(caseLawCorpusUploadIntents)
          .set({ status: "cleanup", nextCleanupAt: sql`now()` })
          .where(eq(caseLawCorpusUploadIntents.status, "active"));
      }
    });
    const { rows } = await applyNewDecisions(corpus);

    expect(transfers).toBe(2);
    for (const row of rows) {
      expect(row.mirror).toBe(CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED);
      expect(row.textKey).not.toBeNull();
      expect(row.fulltext).toBeNull();
    }
  });

  test("whose stage could not transfer is written pending, as before", async () => {
    const failing: CaseLawCorpusDependencies = {
      mode: "canonical",
      transfer: {
        layout: "packs",
        writeObjects: refuseObjectWrites,
        putPacks: async () =>
          await Promise.resolve(
            Result.err(new CorpusPackError({ message: "bucket unreachable" })),
          ),
      },
    };
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `insert-settled-${sourceId}`,
      name: "insert settled budget fixture",
    });
    const applied = await applyDecisionBatch(
      {
        batch: prepareCaseLawIngestionBatch({
          decisions: [record(sourceId, 1), record(sourceId, 2)],
        }).unwrap(),
        sourceId,
        scopedDb,
        observation: {
          order: 1n,
          observedAt: new Date("2026-12-01T00:00:00Z"),
        },
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        corpus: failing,
        polarityRules: new Map(),
        context: { adapterKey: "insert-settled-budget", cursor: "page-1" },
      },
      async () => sourceContractForAdapter(ADAPTER_KEYS.CZ_NS),
    );

    expect(applied.corpusWriteFailures).toBeGreaterThan(0);
    const rows = await db
      .select({
        mirror: caseLawDecisions.corpusMirrorStatus,
        fulltext: caseLawDecisions.fulltext,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // The row keeps its payload until a later batch lands it.
      expect(row.mirror).toBe(CASE_LAW_CORPUS_MIRROR_STATUS.PENDING);
      expect(row.fulltext).not.toBeNull();
    }
  });
});
