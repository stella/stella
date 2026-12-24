import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { getColumns, getTableName, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  caseLawDecisionSlugLadder,
} from "@/api/handlers/case-law/decisions/slug";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
  loadBulkChunk,
  prepareBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  type BulkLoadShardKey,
  openBulkLoadShardTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import {
  type AdmittedBulkShard,
  type LoadedBulkShard,
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import { precheckBulkChunkTx } from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import { REPUBLISHED_RULING_INDEX } from "@/api/handlers/case-law/ingestion/bulk-load/record-fit";
import {
  planRecordedClusters,
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CASE_LAW_SEARCH_CANDIDATE_ROW_BOUND_CONSTRAINT,
  CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES,
  searchCandidateRowBytes,
} from "@/api/lib/case-law/search-candidate-row-bound-sql";
import { characterCount, columnWidth } from "@/api/lib/db/column-width";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { packKeyForMembers } from "@/api/lib/legal-search/corpus-pack";
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { quietChunkGrant } from "@/api/tests/helpers/bulk-chunk-grant";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What storage bounds must prove, against the tables themselves: a record
 * one character over any bounded column is set aside alone, with the bound
 * it exceeds, while the rest of its chunk loads; text of exactly a column's
 * width, counted in characters, loads unchanged; and what the write derives
 * on its own fits whatever the record says.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000f01",
);
const JURISDICTION = courtListenerImport.country;
const ADAPTER = courtListenerImport.key;

type DecisionColumn = keyof typeof caseLawDecisions.$inferSelect;

/** Every bounded column of the decisions table, by its row key. */
const BOUNDED = Object.entries(getColumns(caseLawDecisions)).filter(
  ([, column]) => column.length !== undefined,
);

/**
 * Bounded columns the writer fills itself, so no record states them: each
 * is shown to fit below. A column joining the table without a place in the
 * record or here fails the census.
 */
const WRITER_FILLED = [
  "astS3Key",
  "contentHash",
  "corpusMirrorStatus",
  "indexedGeneration",
  "indexedHash",
  "normalizedS3Key",
  "parsedSourceHash",
  "parsedSourceRawS3Key",
  "slug",
  "sourceRawS3Key",
  "sourceRedistribution",
  "textS3Key",
] as const satisfies readonly DecisionColumn[];

/**
 * Bounded columns a record states that reach the insert only as they fit:
 * the chunk is refused whole for another country or an overlong publisher
 * id, the contract admits a closed list or null, and the citation key is
 * derived again by the writer, which keeps none its column cannot hold.
 */
const SETTLED_BEFORE = [
  "caseNumberType",
  "citationKey",
  "country",
  "fallbackCohortKey",
  "fallbackContentHash",
  "fallbackDocumentHash",
  "fallbackIdentityKey",
  "fallbackPublicationHash",
  "sourceDocumentId",
] as const satisfies readonly DecisionColumn[];

/** Every bounded column of the identifiers table, by its row key. */
const IDENTIFIER_BOUNDED = Object.entries(
  getColumns(caseLawDecisionIdentifiers),
).filter(([, column]) => column.length !== undefined);

type IdentifierColumn = keyof typeof caseLawDecisionIdentifiers.$inferSelect;

/** Left to the column's own default, a closed list. */
const IDENTIFIER_WRITER_FILLED = [
  "independentClaims",
] as const satisfies readonly IdentifierColumn[];

/** Read through a closed list when the chunk is prepared. */
const IDENTIFIER_SETTLED_BEFORE = [
  "type",
] as const satisfies readonly IdentifierColumn[];

const named = (keys: readonly string[], key: string) => keys.includes(key);

/** `length` characters, a quarter of them outside the basic plane. */
const textOf = (length: number): string =>
  Array.from({ length }, (_, index) => (index % 4 === 0 ? "𝄞" : "a")).join("");

/** `length` four-byte characters no compression shortens. */
const denseText = (length: number): string => {
  let state = 20_261_213;
  return Array.from({ length }, () => {
    state = (state * 48_271) % 2_147_483_647;
    return String.fromCodePoint(0x2_00_00 + (state % 0xa0_00));
  }).join("");
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let shard: AdmittedBulkShard;
let loaded: LoadedBulkShard;
let template: BulkDecisionRecord;
let key: BulkLoadShardKey;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = transactionScopedDb(db);
  const { store, readExtractManifest } = await writeTestPart({
    shards: [await planRecordedClusters(SOURCE_ID)],
  });
  const part = (
    await readBulkLoadPart({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      extract: TEST_EXTRACT,
      part: TEST_PART,
      leftOutSha256: null,
      readExtractManifest,
    })
  ).unwrap("the recorded part is loadable");
  shard = part.shards.at(0) ?? expect.unreachable();
  loaded = (
    await readAdmittedBulkShard({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      runId: part.claim.runId,
      shard,
    })
  ).unwrap("the recorded shard reads");
  template =
    loaded.decisions.find(({ identifierRows }) => identifierRows.length > 0) ??
    expect.unreachable();
  key = {
    sourceId: SOURCE_ID,
    runId: part.claim.runId,
    shardId: shard.shardId,
  };
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
  await db.delete(caseLawBulkLoadShards).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: ADAPTER,
    name: "CourtListener",
  });
});

/** The recorded decision under another publisher id and docket, with these texts. */
const recordOf = (
  sourceDocumentId: string,
  texts: Readonly<Record<string, string>> = {},
): BulkDecisionRecord => {
  const row = {
    ...template.row,
    caseNumber: `No. ${sourceDocumentId}`,
    ...texts,
    sourceDocumentId,
  };
  return {
    ...template,
    sourceDocumentId,
    row: { ...row, ...decisionDocketColumns(row) },
  };
};

const ALONE = "7000000";

/** One record per bounded text a record states, that text `excess` over its width. */
const recordsAtWidth = (excess: 0 | 1) => {
  const decisions = getTableName(caseLawDecisions);
  const identifiers = getTableName(caseLawDecisionIdentifiers);
  const identifier = template.identifierRows.at(0) ?? expect.unreachable();
  return [
    ...BOUNDED.flatMap(([rowKey, column]) =>
      named(WRITER_FILLED, rowKey) || named(SETTLED_BEFORE, rowKey)
        ? []
        : [
            {
              bound: `${decisions}.${column.name}`,
              maximum: columnWidth(column.length),
              recordFor: (id: string, text: string) =>
                recordOf(id, { [rowKey]: text }),
              storedText: async (id: string) =>
                (
                  await db
                    .select({ text: sql<string>`${column}` })
                    .from(caseLawDecisions)
                    .where(sql`${caseLawDecisions.sourceDocumentId} = ${id}`)
                ).at(0)?.text,
            },
          ],
    ),
    ...IDENTIFIER_BOUNDED.flatMap(([rowKey, column]) =>
      named(IDENTIFIER_WRITER_FILLED, rowKey) ||
      named(IDENTIFIER_SETTLED_BEFORE, rowKey)
        ? []
        : [
            {
              bound: `${identifiers}.${column.name}`,
              maximum: columnWidth(column.length),
              recordFor: (id: string, text: string) => ({
                ...recordOf(id),
                identifierRows: [{ ...identifier, [rowKey]: text }],
              }),
              storedText: async (id: string) =>
                (
                  await db
                    .select({ text: sql<string>`${column}` })
                    .from(caseLawDecisionIdentifiers)
                    .innerJoin(
                      caseLawDecisions,
                      sql`${caseLawDecisions.id} = ${caseLawDecisionIdentifiers.decisionId}`,
                    )
                    .where(sql`${caseLawDecisions.sourceDocumentId} = ${id}`)
                ).at(0)?.text,
            },
          ],
    ),
  ].map(({ recordFor, ...entry }, index) => {
    const id = String(7_100_000 + index);
    const text = textOf(entry.maximum + excess);
    return { ...entry, id, text, record: recordFor(id, text) };
  });
};

const landing: typeof putCorpusPacks = async () =>
  await Promise.resolve(Result.ok(undefined));

/** Open a shard of exactly these records and load it as one chunk. */
const loadRecords = async (records: readonly BulkDecisionRecord[]) => {
  (
    await scopedDb(
      async (tx) =>
        await openBulkLoadShardTx(tx, {
          key,
          writes: "insert",
          extract: TEST_EXTRACT,
          part: TEST_PART,
          shard: {
            ...shard,
            manifest: { ...shard.manifest, decisions: records.length },
          },
          location: TEST_OUTPUT_PREFIX,
          versions: loaded.versions,
          quarantined: loaded.quarantined,
        }),
    )
  ).unwrap("the shard opens");
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const outcome = (
    await loadBulkChunk({
      grant: await quietChunkGrant(),
      scopedDb,
      putPacks: landing,
      key,
      adapterKey: ADAPTER,
      jurisdiction: JURISDICTION,
      chunk: (
        await prepareBulkChunk({
          members: loaded.members,
          records: records.map((record, line) => ({ line, record })),
          fromRecord: 0,
          toRecord: records.length,
          jurisdiction: JURISDICTION,
        })
      ).unwrap("the records prepare"),
      mode: "canonical",
      log: (event, fields) => {
        logs.push({ event, fields });
      },
    })
  ).unwrap("the chunk loads");
  return { outcome, logs };
};

const ledger = async () =>
  (
    await db
      .select({
        nextRecord: caseLawBulkLoadShards.nextRecord,
        inserted: caseLawBulkLoadShards.inserted,
        excepted: caseLawBulkLoadShards.excepted,
        loaded: sql<boolean>`${caseLawBulkLoadShards.loadedAt} IS NOT NULL`,
      })
      .from(caseLawBulkLoadShards)
  ).at(0);

const recordedExceptions = async () =>
  await db
    .select({
      line: caseLawBulkLoadExceptions.line,
      sourceDocumentId: caseLawBulkLoadExceptions.sourceDocumentId,
      kind: caseLawBulkLoadExceptions.kind,
    })
    .from(caseLawBulkLoadExceptions)
    .where(sql`${caseLawBulkLoadExceptions.lineFile} = 'decisions'`)
    .orderBy(caseLawBulkLoadExceptions.line);

const storedDocuments = async () =>
  (
    await db
      .select({ id: caseLawDecisions.sourceDocumentId })
      .from(caseLawDecisions)
      .orderBy(caseLawDecisions.sourceDocumentId)
  ).map(({ id }) => id);

test("every bounded column of a decision or identifier row is the record's or the writer's", () => {
  expect(
    BOUNDED.map(([rowKey]) => rowKey)
      .filter((rowKey) => !(rowKey in template.row))
      .toSorted(),
  ).toEqual([...WRITER_FILLED]);
  // The settled ones are the record's, so a stale entry fails here.
  expect(SETTLED_BEFORE.filter((rowKey) => !(rowKey in template.row))).toEqual(
    [],
  );
  const identifier = template.identifierRows.at(0) ?? expect.unreachable();
  expect(
    IDENTIFIER_BOUNDED.map(([rowKey]) => rowKey).filter(
      (rowKey) => !(rowKey in identifier),
    ),
  ).toEqual([...IDENTIFIER_WRITER_FILLED]);
  expect(
    IDENTIFIER_SETTLED_BEFORE.filter((rowKey) => !(rowKey in identifier)),
  ).toEqual([]);
  expect(recordsAtWidth(0).length).toBe(
    BOUNDED.length -
      WRITER_FILLED.length -
      SETTLED_BEFORE.length +
      IDENTIFIER_BOUNDED.length -
      IDENTIFIER_WRITER_FILLED.length -
      IDENTIFIER_SETTLED_BEFORE.length,
  );
});

test("a record one character over any bounded column is set aside, and its neighbours load", async () => {
  const overlong = recordsAtWidth(1);
  const neighbours = overlong.map(({ id }) => `8${id}`);
  const { outcome, logs } = await loadRecords(
    overlong.flatMap(({ id, record }) => [record, recordOf(`8${id}`)]),
  );

  expect(logs).toEqual(
    overlong.map(({ bound, maximum }, index) => ({
      event: "case_law.bulk_load.record_overlong",
      fields: {
        shardId: key.shardId,
        line: 2 * index,
        bound,
        unit: "characters",
        size: maximum + 1,
        maximum,
      },
    })),
  );
  expect(await recordedExceptions()).toEqual(
    overlong.map(({ id }, index) => ({
      line: 2 * index,
      sourceDocumentId: id,
      kind: "field-overlong",
    })),
  );
  expect(await storedDocuments()).toEqual(neighbours);
  expect(outcome.inserted).toBe(neighbours.length);
  expect(await ledger()).toEqual({
    nextRecord: overlong.length + neighbours.length,
    inserted: neighbours.length,
    excepted: overlong.length,
    loaded: true,
  });
});

test("text of exactly a column's width loads as it is, its characters counted as PostgreSQL counts them", async () => {
  const widest = recordsAtWidth(0);
  for (const { text, maximum } of widest) {
    // In UTF-16 units every one of them is over its column.
    expect(text.length).toBeGreaterThan(maximum);
  }
  const { outcome, logs } = await loadRecords(
    widest.map(({ record }) => record),
  );
  expect(logs).toEqual([]);
  expect(outcome.exceptions).toEqual([]);
  expect(outcome.inserted).toBe(widest.length);
  for (const { bound, id, text, storedText } of widest) {
    expect({ bound, text: await storedText(id) }).toEqual({ bound, text });
  }
});

test("a row at every width at once fits its indexes, up to the byte budget its search columns share", async () => {
  const widths = Object.fromEntries(
    recordsAtWidth(0).flatMap(({ bound, maximum }) => {
      const column = BOUNDED.find(
        ([, { name }]) => bound === `${getTableName(caseLawDecisions)}.${name}`,
      );
      return column === undefined ? [] : [[column[0], denseText(maximum)]];
    }),
  );
  const identifier = template.identifierRows.at(0) ?? expect.unreachable();
  const identifierText = denseText(
    columnWidth(getColumns(caseLawDecisionIdentifiers).value.length),
  );
  const widest = (
    id: string,
    budgeted: { court: string; decisionType: string; languageGroupKey: string },
  ) => ({
    ...recordOf(id, { ...widths, ...budgeted }),
    identifierRows: [
      {
        ...identifier,
        value: identifierText,
        normalizedValue: identifierText,
      },
    ],
  });
  const characters = CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES / 4;
  // The budget spent by each of its wide columns in turn, then overspent.
  const courtHeavy = {
    court: denseText(characters - 2),
    decisionType: denseText(1),
    languageGroupKey: denseText(1),
  };
  const groupHeavy = {
    court: denseText(1),
    decisionType: denseText(1),
    languageGroupKey: denseText(characters - 2),
  };
  const over = { ...courtHeavy, decisionType: `${courtHeavy.decisionType}a` };
  expect([courtHeavy, groupHeavy, over].map(searchCandidateRowBytes)).toEqual([
    CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES,
    CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES,
    CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES + 1,
  ]);
  const { outcome, logs } = await loadRecords([
    widest("7200001", courtHeavy),
    widest("7200002", over),
    widest("7200003", groupHeavy),
  ]);
  expect(outcome.inserted).toBe(2);
  expect(await storedDocuments()).toEqual(["7200001", "7200003"]);
  // Published, so the publication-partial indexes hold them too.
  expect(
    await db
      .select({ published: caseLawDecisions.published })
      .from(caseLawDecisions),
  ).toEqual([{ published: true }, { published: true }]);
  expect(await recordedExceptions()).toEqual([
    { line: 1, sourceDocumentId: "7200002", kind: "field-overlong" },
  ]);
  expect(logs.map(({ fields }) => fields)).toEqual([
    {
      shardId: key.shardId,
      line: 1,
      bound: CASE_LAW_SEARCH_CANDIDATE_ROW_BOUND_CONSTRAINT,
      unit: "bytes",
      size: CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES + 1,
      maximum: CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES,
    },
  ]);
});

test("a long docket family key loads beside its court as far as their index holds both", async () => {
  // Each of these squared words folds to several characters of the key.
  const caseNumber = `No. 1${Array.from(denseText(190), (character) =>
    String.fromCodePoint(0x33_00 + ((character.codePointAt(0) ?? 0) % 0x58)),
  ).join("")}`;
  const docket = { caseNumber, caseNumberType: "case-number" };
  const { docketFamilyKey } = recordOf(ALONE, docket).row;
  const keyBytes = Buffer.byteLength(docketFamilyKey ?? "", "utf-8");
  expect(characterCount(docketFamilyKey ?? "")).toBeGreaterThan(
    characterCount(caseNumber),
  );
  const withCourtOf = (id: string, bytes: number) =>
    recordOf(id, {
      ...docket,
      court: `${denseText(Math.floor(bytes / 4))}${"a".repeat(bytes % 4)}`,
      decisionType: "a",
      languageGroupKey: "a",
    });
  const { name, maxTextBytes } = REPUBLISHED_RULING_INDEX;
  const widestCourt = maxTextBytes - keyBytes;
  // Over the index even once PostgreSQL has compressed what it can.
  const refusedCourt = CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES - 2;
  const { logs } = await loadRecords([
    withCourtOf("7400001", widestCourt),
    withCourtOf("7400002", widestCourt + 1),
    withCourtOf("7400003", refusedCourt),
    recordOf("7400004"),
  ]);
  expect(await storedDocuments()).toEqual(["7400001", "7400004"]);
  expect(logs.map(({ fields }) => fields)).toEqual(
    [widestCourt + 1, refusedCourt].map((courtBytes, index) => ({
      shardId: key.shardId,
      line: index + 1,
      bound: name,
      unit: "bytes",
      size: courtBytes + keyBytes,
      maximum: maxTextBytes,
    })),
  );
});

test("a publisher id is measured in characters, against the decision's column and the ledger's", async () => {
  const width = columnWidth(
    getColumns(caseLawDecisions).sourceDocumentId.length,
  );
  expect(
    columnWidth(getColumns(caseLawBulkLoadExceptions).sourceDocumentId.length),
  ).toBe(width);
  const loading = textOf(width);
  const excepted = `${textOf(width - 1)}b`;
  expect(loading.length).toBeGreaterThan(width);
  expect(excepted).not.toBe(loading);
  const caseNumber = "No. 26-1187";
  await loadRecords([
    recordOf(loading, { caseNumber }),
    recordOf(excepted, {
      caseNumber,
      sourceUrl: textOf(
        columnWidth(getColumns(caseLawDecisions).sourceUrl.length) + 1,
      ),
    }),
  ]);
  expect(await storedDocuments()).toEqual([loading]);
  expect(await recordedExceptions()).toEqual([
    { line: 1, sourceDocumentId: excepted, kind: "field-overlong" },
  ]);
  const refused = await scopedDb(
    async (tx) =>
      await precheckBulkChunkTx(tx, {
        grant: await quietChunkGrant(),
        sourceId: SOURCE_ID,
        adapterKey: ADAPTER,
        jurisdiction: JURISDICTION,
        records: [{ line: 0, record: recordOf(textOf(width + 1)) }],
      }),
  );
  expect(refused.isErr() ? refused.error.refusal : "checked").toEqual({
    type: "chunk-invalid",
  });
});

test("what the writer derives fits its columns whatever the record says", () => {
  const columns = getColumns(caseLawDecisions);
  const caseNumber = textOf(columnWidth(columns.caseNumber.length));
  const ladder = caseLawDecisionSlugLadder({
    sourceId: SOURCE_ID,
    caseNumber: "9".repeat(2 * columnWidth(columns.slug.length)),
    identity: { type: "document", sourceDocumentId: ALONE },
  });
  for (const attempt of CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS) {
    expect(characterCount(ladder(attempt))).toBeLessThanOrEqual(
      columnWidth(columns.slug.length),
    );
  }
  // A key its column cannot hold is none, so the reference alone decides.
  expect(
    decisionDocketColumns({
      caseNumber,
      caseNumberType: "case-number",
      country: JURISDICTION,
    }).citationKey,
  ).toBeNull();
  const digest = "f".repeat(64);
  const longestAddress = formatCorpusLocation({
    type: "packed",
    packKey: packKeyForMembers({
      jurisdiction: JURISDICTION,
      members: [{ documentId: ALONE, kind: "raw", sha256: digest, length: 1 }],
    }),
    offset: Number.MAX_SAFE_INTEGER,
    length: Number.MAX_SAFE_INTEGER,
    sha256: digest,
  });
  for (const column of [
    columns.sourceRawS3Key,
    columns.parsedSourceRawS3Key,
    columns.textS3Key,
    columns.normalizedS3Key,
    columns.astS3Key,
  ]) {
    expect(characterCount(longestAddress)).toBeLessThan(
      columnWidth(column.length),
    );
  }
  expect(columnWidth(columns.contentHash.length)).toBe(digest.length);
  // The parse proof repeats the record's own hash, checked at this width.
  expect(columnWidth(columns.parsedSourceHash.length)).toBe(
    columnWidth(columns.sourceHash.length),
  );
});

test("a key already held says why a record is set aside before its text does", async () => {
  const sourceUrl = textOf(
    columnWidth(getColumns(caseLawDecisions).sourceUrl.length) + 1,
  );
  const reserved = "7300002";
  const stored = "7300001";
  await db.insert(caseLawDecisions).values({
    id: toSafeId<"caseLawDecision">("0198e331-e578-7000-8000-000000000f11"),
    sourceId: SOURCE_ID,
    sourceDocumentId: stored,
    caseNumber: "No. 24-1187",
    court: "United States Court of Appeals for the Ninth Circuit",
    courtId: "ca9",
    country: JURISDICTION,
    language: "en",
  });
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: SOURCE_ID,
    sourceDocumentId: reserved,
    decisionId: toSafeId<"caseLawDecision">(
      "0198e331-e578-7000-8000-000000000f12",
    ),
  });
  await loadRecords([
    recordOf(stored, { sourceUrl }),
    recordOf(reserved, { sourceUrl }),
    recordOf(ALONE, { sourceUrl }),
  ]);
  expect((await recordedExceptions()).map(({ kind }) => kind)).toEqual([
    "stored",
    "identity-reserved",
    "field-overlong",
  ]);
});
