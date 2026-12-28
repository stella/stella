import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { defaultConfig } from "@stll/db-load-gate/health";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  caseLawDecisionSlugLadder,
} from "@/api/handlers/case-law/decisions/slug";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import { createChunkGovernor } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import {
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import type { BulkChunkRecord } from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import { precheckBulkChunkTx } from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import { surveyBulkLoadPart } from "@/api/handlers/case-law/ingestion/bulk-load/survey";
import {
  planRecordedClusters,
  quarantinedCluster,
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { SETTLED_DECISION_CHUNK_MAX } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import { toSafeId } from "@/api/lib/branded-types";
import { quietChunkGrant } from "@/api/tests/helpers/bulk-chunk-grant";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/** A quiet database: every chunk is admitted at once. */
const pacing = (chunkSize: number) => {
  const clock = () => 0;
  const pause = async () => {
    await Promise.resolve();
  };
  return {
    chunks: createChunkGovernor({
      governor: {
        readVerdict: async () =>
          await Promise.resolve({ kind: "normal" as const, signals: [] }),
        config: { ...defaultConfig, busyWindows: [] },
        clock,
        sleep: pause,
      },
      initialSize: chunkSize,
      minSize: 1,
      onHold: () => expect.unreachable(),
    }),
    pause,
    clock,
    signal: undefined,
    log: () => undefined,
  };
};

/**
 * What the pre-check must prove: every key a stored row, a reserved identity
 * or a slug ladder already holds keeps the record out of the chunk, with the
 * kind that says why; every other record, including one whose first slug or
 * publisher id another source holds, stays loadable; and a chunk that breaks
 * what the writer takes is refused whole.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000b01",
);
const OTHER_SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000b02",
);
const decisionId = (n: number) =>
  toSafeId<"caseLawDecision">(
    `0198e331-e578-7000-8000-${String(2800 + n).padStart(12, "0")}`,
  );
const JURISDICTION = courtListenerImport.country;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let template: BulkDecisionRecord;

const inTx = async <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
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
  const shard = (
    await readAdmittedBulkShard({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      runId: part.claim.runId,
      shard: part.shards.at(0) ?? expect.unreachable(),
    })
  ).unwrap("the recorded shard reads");
  template = shard.decisions.at(0) ?? expect.unreachable();
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(caseLawDecisionAliases).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values([
    { id: SOURCE_ID, adapterKey: "us-courtlistener", name: "CourtListener" },
    { id: OTHER_SOURCE_ID, adapterKey: "us-scotus", name: "Supreme Court" },
  ]);
});

/** The recorded decision, as the transform would write it for another cluster. */
const recordFor = (clusterId: string, line: number): BulkChunkRecord => ({
  line,
  record: {
    ...template,
    sourceDocumentId: clusterId,
    row: {
      ...template.row,
      sourceDocumentId: clusterId,
      caseNumber: `No. ${clusterId}`,
    },
  },
});

const slugsOf = ({ record }: BulkChunkRecord) =>
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map(
    caseLawDecisionSlugLadder({
      sourceId: SOURCE_ID,
      caseNumber: record.row.caseNumber,
      identity: { type: "document", sourceDocumentId: record.sourceDocumentId },
    }),
  );

const storeDecision = async (
  n: number,
  values: Partial<typeof caseLawDecisions.$inferInsert> = {},
) =>
  await db.insert(caseLawDecisions).values({
    id: decisionId(n),
    sourceId: SOURCE_ID,
    caseNumber: `No. ${n}-1392`,
    court: "United States Court of Appeals for the Ninth Circuit",
    courtId: "ca9",
    country: JURISDICTION,
    language: "en",
    ...values,
  });

const reserve = async (sourceDocumentId: string, n: number) =>
  await db.insert(caseLawDecisionSourceIdentities).values({
    sourceId: SOURCE_ID,
    sourceDocumentId,
    decisionId: decisionId(n),
  });

const precheck = async (
  records: readonly BulkChunkRecord[],
  overrides: { adapterKey?: string; jurisdiction?: string } = {},
) =>
  await inTx(
    async (tx) =>
      await precheckBulkChunkTx(tx, {
        grant: await quietChunkGrant(),
        sourceId: SOURCE_ID,
        adapterKey: overrides.adapterKey ?? "us-courtlistener",
        jurisdiction: overrides.jurisdiction ?? JURISDICTION,
        records,
      }),
  );

test("every stored key keeps its record out of the chunk, with the kind that says why", async () => {
  const records = [
    "4100001", // a row of the source stores it
    "4100002", // a redacted row stores it
    "4100003", // reserved for a decision with no row
    "4100004", // reserved for a retired decision
    "4100005", // reserved for a decision stored under another publisher id
    "4100006", // every slug of its ladder is taken
    "4100007", // only its first slug is taken
    "4100008", // another source's row has the same publisher id
    "4100009", // nothing holds it
    "4100010", // reserved for a redacted decision under another publisher id
    "4100011", // a row stored before publisher ids holds its docket
    "4100012", // such a row holds its docket in another language
    "4100013", // another source's row stored before publisher ids holds its docket
    "4100014", // a row of the source with a publisher id holds its docket
    "4100015", // an older id of a retired twin, moved by its link
    "4100016", // every slug of its ladder is held or was given up by another decision
  ].map(recordFor);
  const byDocument = (id: string) =>
    records.find(({ record }) => record.sourceDocumentId === id) ??
    expect.unreachable();

  await storeDecision(1, { sourceDocumentId: "4100001" });
  await storeDecision(2, {
    sourceDocumentId: "4100002",
    redactedAt: new Date("2026-11-02T09:00:00Z"),
  });
  await reserve("4100003", 3);
  // Decision 4 was merged into decision 40: its UUID is retired.
  await storeDecision(4, { sourceDocumentId: "4100041" });
  await storeDecision(40, { sourceDocumentId: "4100040" });
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: decisionId(4),
    canonicalDecisionId: decisionId(40),
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  await db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId(4)));
  await reserve("4100004", 4);
  await storeDecision(5, { sourceDocumentId: "4100050" });
  await reserve("4100005", 5);
  for (const [index, slug] of slugsOf(byDocument("4100006")).entries()) {
    await storeDecision(60 + index, { slug });
  }
  await storeDecision(70, {
    slug: slugsOf(byDocument("4100007")).at(0) ?? null,
  });
  await db.insert(caseLawDecisions).values({
    id: decisionId(80),
    sourceId: OTHER_SOURCE_ID,
    sourceDocumentId: "4100008",
    caseNumber: "No. 4100008",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: JURISDICTION,
    language: "en",
  });
  await storeDecision(100, {
    sourceDocumentId: "4100100",
    redactedAt: new Date("2026-11-03T09:00:00Z"),
  });
  await reserve("4100010", 100);
  const legacyRecord = byDocument("4100011").record;
  expect(legacyRecord.row.language).toBe("en");
  await storeDecision(110, { caseNumber: legacyRecord.row.caseNumber });
  await storeDecision(120, {
    caseNumber: byDocument("4100012").record.row.caseNumber,
    language: "es",
  });
  await db.insert(caseLawDecisions).values({
    id: decisionId(130),
    sourceId: OTHER_SOURCE_ID,
    caseNumber: byDocument("4100013").record.row.caseNumber,
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: JURISDICTION,
    language: "en",
  });
  await storeDecision(140, {
    sourceDocumentId: "4100140",
    caseNumber: byDocument("4100014").record.row.caseNumber,
  });
  // Decision 151 is a twin of 150, stored under its current id; the link
  // moved its earlier id 4100015 to decision 150 too.
  await storeDecision(150, { sourceDocumentId: "4100150" });
  await storeDecision(151, { sourceDocumentId: "4100151" });
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: decisionId(151),
    canonicalDecisionId: decisionId(150),
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
  });
  await reserve("4100015", 150);
  await db.insert(caseLawDecisionAliasMovedIdentities).values({
    retiredDecisionId: decisionId(151),
    sourceId: SOURCE_ID,
    sourceDocumentId: "4100015",
  });
  for (const [index, slug] of slugsOf(byDocument("4100016")).entries()) {
    await storeDecision(160 + index, { slug });
    if (index % 2 === 0) {
      // Moving off the slug retires it, held by no row.
      await db
        .update(caseLawDecisions)
        .set({ slug: `${slug}-moved` })
        .where(eq(caseLawDecisions.id, decisionId(160 + index)));
    }
  }

  const checked = (await precheck(records)).unwrap("the chunk is valid");

  expect(checked.exceptions).toEqual([
    { line: 0, sourceDocumentId: "4100001", kind: "stored" },
    { line: 1, sourceDocumentId: "4100002", kind: "redacted" },
    { line: 2, sourceDocumentId: "4100003", kind: "identity-reserved" },
    { line: 3, sourceDocumentId: "4100004", kind: "identity-retired" },
    { line: 4, sourceDocumentId: "4100005", kind: "stored" },
    { line: 5, sourceDocumentId: "4100006", kind: "slugs-exhausted" },
    { line: 9, sourceDocumentId: "4100010", kind: "redacted" },
    { line: 10, sourceDocumentId: "4100011", kind: "identity-legacy" },
    { line: 14, sourceDocumentId: "4100015", kind: "identity-retired" },
    { line: 15, sourceDocumentId: "4100016", kind: "slugs-exhausted" },
  ]);
  expect(checked.loadable.map(({ record }) => record.sourceDocumentId)).toEqual(
    ["4100007", "4100008", "4100009", "4100012", "4100013", "4100014"],
  );
});

test("a chunk that breaks what the writer takes is refused whole", async () => {
  const refusalOf = async (
    records: readonly BulkChunkRecord[],
    overrides: { adapterKey?: string; jurisdiction?: string } = {},
  ) => {
    const checked = await precheck(records, overrides);
    return checked.isErr() ? checked.error.refusal.type : "checked";
  };
  const one = recordFor("4200001", 0);
  expect({
    twice: await refusalOf([one, { ...recordFor("4200001", 1) }]),
    otherAdapter: await refusalOf([one], { adapterKey: "us-scotus" }),
    otherJurisdiction: await refusalOf([one], { jurisdiction: "CAN" }),
    overlongId: await refusalOf([recordFor("4".repeat(257), 0)]),
    longestId: await refusalOf([recordFor("4".repeat(256), 0)]),
    oversized: await refusalOf(
      Array.from({ length: SETTLED_DECISION_CHUNK_MAX + 1 }, (_, line) =>
        recordFor(String(4_300_000 + line), line),
      ),
    ),
    valid: await refusalOf([one]),
  }).toEqual({
    twice: "chunk-invalid",
    otherAdapter: "chunk-invalid",
    otherJurisdiction: "chunk-invalid",
    overlongId: "chunk-invalid",
    longestId: "checked",
    oversized: "chunk-invalid",
    valid: "checked",
  });
});

test("a survey reads every shard and counts what a load would start from, writing nothing", async () => {
  const planned = await planRecordedClusters(SOURCE_ID);
  const admitted = planned.filter(({ type }) => type === "admitted");
  const { store, readExtractManifest } = await writeTestPart({
    shards: [
      planned.slice(0, 4),
      [...planned.slice(4), quarantinedCluster("9001234")],
    ],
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
  ).unwrap("the part is loadable");
  const first = admitted.at(0) ?? expect.unreachable();
  if (first.type !== "admitted") {
    expect.unreachable();
  }
  await storeDecision(1, { sourceDocumentId: first.record.sourceDocumentId });
  const decisionsBefore = await db.$count(caseLawDecisions);

  const outcome = (
    await surveyBulkLoadPart({
      objects: store,
      outputPrefix: TEST_OUTPUT_PREFIX,
      part,
      read: inTx,
      sourceId: SOURCE_ID,
      jurisdiction: JURISDICTION,
      chunkSize: 2,
      writes: "insert",
      ...pacing(2),
    })
  ).unwrap("the survey reads the part");

  if (outcome.type !== "surveyed") {
    expect.unreachable();
  }
  const { survey } = outcome;
  expect(survey).toEqual({
    shards: 2,
    decisions: admitted.length,
    writes: "insert",
    loadable: admitted.length - 1,
    exceptions: { stored: 1 },
    quarantined: expect.objectContaining({
      "map/no-usable-text": expect.any(Number),
    }),
  });
  expect(
    Object.values(survey.quarantined).reduce((sum, count) => sum + count, 0),
  ).toBe(part.quarantined);
  expect(await db.$count(caseLawDecisions)).toBe(decisionsBefore);
});

test("a survey refuses a part that names one publisher document in two shards", async () => {
  const planned = await planRecordedClusters(SOURCE_ID);
  const { store, readExtractManifest } = await writeTestPart({
    shards: [planned],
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
  ).unwrap("the part is loadable");
  const survey = await surveyBulkLoadPart({
    objects: store,
    outputPrefix: TEST_OUTPUT_PREFIX,
    part: { ...part, shards: [...part.shards, ...part.shards] },
    read: inTx,
    sourceId: SOURCE_ID,
    jurisdiction: JURISDICTION,
    chunkSize: 50,
    writes: "insert",
    ...pacing(50),
  });
  expect(survey.isErr() ? survey.error.message : "surveyed").toContain("twice");
});
