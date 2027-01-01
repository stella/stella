import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  assembleAtRisDecision,
  atCourtsAdapter,
} from "@stll/case-law-adapters/at-courts";
import { AT_RIS_PART } from "@stll/case-law-adapters/at-ris-fields";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SourceAdapter,
} from "@stll/case-law-ingestion-core/ingestion-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
} from "@/api/handlers/case-law/ingestion/replay";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { isRecord } from "@/api/lib/type-guards";
import {
  AT_RIS_SOURCES,
  atRisFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * A RIS decision stored with its text stays as it is when a later parser
 * version refuses the same document for a text difference. The refusal is a
 * listing-only observation, so it carries less than the row holds.
 */

const ADAPTER = ADAPTER_KEYS.AT_COURTS;
const CURRENT_VERSION = PARSER_VERSIONS[ADAPTER];
const FIRST_OBSERVED = new Date("2026-02-01T00:00:00Z");
const SECOND_OBSERVED = new Date("2026-02-02T00:00:00Z");

let client: Awaited<ReturnType<typeof createTestPglite>>;
const connect = (pglite: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client: pglite,
    relations: { ...relations, ...authRelationsPart },
  });
let db: ReturnType<typeof connect>;
let fake: FakeS3;

const scopedDb: ScopedDb = async (callback) =>
  await transactionScopedDb(db)(callback);

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
});

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

const readRow = async (sourceId: SafeId<"caseLawSource">) => {
  const rows = await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  expect(rows).toHaveLength(1);
  const row = rows.at(0) ?? panic("Expected the decision to be stored");
  const identifiers = await db
    .select()
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, row.id))
    .orderBy(
      caseLawDecisionIdentifiers.type,
      caseLawDecisionIdentifiers.normalizedValue,
    );
  return { row, identifiers };
};

/** The document as this version reads it: refused, listed without its text. */
const readRefused = async (): Promise<IngestionResult> => {
  const refused = await atRisFixture(ADAPTER, "with-text").buildDecision();
  expect(refused).toMatchObject({
    isListingOnly: true,
    parserVersion: CURRENT_VERSION,
    metadata: { detailStatus: "text-fidelity-mismatch" },
  });
  expect(refused.fulltext).toBeUndefined();
  return refused;
};

/**
 * A row an earlier version stored from the same bytes with its text, as
 * versions without the text comparison did, saying nothing of the difference.
 */
const storeByVersionBefore = async (refused: IngestionResult) => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `at-ris-refused-${sourceId}`,
    name: "RIS refused reread fixture",
    // The counter a replay takes its next order from, after the crawl below.
    observationOrder: 1n,
  });
  const read = await atRisFixture(ADAPTER).buildDecision();
  const stored = await processDecision({
    input: {
      ...read,
      rawHash: refused.rawHash,
      sourceRaw: refused.sourceRaw,
      sourceRawContentType: refused.sourceRawContentType,
      parserVersion: CURRENT_VERSION - 1,
    },
    sourceId,
    scopedDb,
    observedAt: FIRST_OBSERVED,
    observationOrder: 1n,
  });
  expect(stored.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const before = await readRow(sourceId);
  expect(before.row).toMatchObject({
    fulltext: read.fulltext,
    decisionDate: read.decisionDate,
    parserVersion: CURRENT_VERSION - 1,
    corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
  });
  expect(before.row.fulltext).not.toBe("");
  expect(before.row.sourceRawS3Key).not.toBeNull();
  expect(before.row.metadata).not.toHaveProperty("detailStatus");
  return { sourceId, before };
};

/** The objects held for the decision, the publisher's original among them. */
const heldObjects = () => new Map(fake.objects);

test("a refusal through the normal write moves only the watermark of the stored decision", async () => {
  const refused = await readRefused();
  const { sourceId, before } = await storeByVersionBefore(refused);
  const objects = heldObjects();

  const outcome = await processDecision({
    input: refused,
    sourceId,
    scopedDb,
    observedAt: SECOND_OBSERVED,
    observationOrder: 2n,
  });

  expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const after = await readRow(sourceId);
  // Every column but the two named: text, metadata, date, the pointer to the
  // original and the parser version among them.
  expect(after).toEqual({
    ...before,
    row: {
      ...before.row,
      sourceObservedAt: SECOND_OBSERVED,
      sourceObservationOrder: 2n,
    },
  });
  expect(heldObjects()).toEqual(objects);
});

/**
 * No RIS adapter replays stored payloads, so the walk gets the one a RIS
 * replay would use: the stored envelope through the adapter's own assembly.
 */
const replayingAdapter: SourceAdapter = {
  ...atCourtsAdapter,
  reparseStoredRaw: ({ raw }) => {
    const parts = decodeSourceRawEnvelope(new TextDecoder().decode(raw));
    const listing: unknown = JSON.parse(parts?.[AT_RIS_PART.LISTING] ?? "null");
    const documentXml = parts?.[AT_RIS_PART.DOCUMENT_XML];
    if (!isRecord(listing) || documentXml === undefined) {
      return panic("Expected the stored envelope to hold both RIS parts");
    }
    return {
      type: "parsed",
      result: assembleAtRisDecision(AT_RIS_SOURCES[ADAPTER], listing, {
        documentXml,
        headnoteListing: parts?.[AT_RIS_PART.HEADNOTE_LISTING],
      }),
    };
  },
};

test("a refusal through the replay moves only the watermark of the stored decision", async () => {
  const refused = await readRefused();
  const { sourceId, before } = await storeByVersionBefore(refused);
  const objects = heldObjects();
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
    panic("Expected a free source lease");

  const replay = await replayCaseLawSource({
    adapter: replayingAdapter,
    scopedDb,
    sourceId,
    sourceLease,
    fieldPreview: false,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    bound: { type: "all" },
    pageSize: 10,
    readStoredRaw: async (key) => {
      expect(key).toBe(before.row.sourceRawS3Key ?? "");
      return await Promise.resolve(
        new TextEncoder().encode(refused.sourceRaw ?? ""),
      );
    },
  });
  await sourceLease.release();

  const report =
    replay.type === "ran"
      ? replay.report
      : panic("Expected the replaying adapter to run");
  expect(report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
  const after = await readRow(sourceId);
  expect(after.row.sourceObservedAt?.getTime()).toBeGreaterThan(
    FIRST_OBSERVED.getTime(),
  );
  expect(after).toEqual({
    ...before,
    row: {
      ...before.row,
      sourceObservedAt: after.row.sourceObservedAt,
      sourceObservationOrder: 2n,
    },
  });
  expect(heldObjects()).toEqual(objects);
});
