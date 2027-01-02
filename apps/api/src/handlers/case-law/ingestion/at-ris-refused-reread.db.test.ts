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

import { atCourtsAdapter } from "@stll/case-law-adapters/at-courts";
import { AT_RIS_PART } from "@stll/case-law-adapters/at-ris-fields";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { getAdapter } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_REJECTION_POLICY,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
} from "@/api/handlers/case-law/ingestion/replay";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  AT_RIS_SOURCES,
  atRisFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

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
  await createIngestionRoleScopedDb(db)(callback);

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

test("a refusal through the replay moves only the watermark of the stored decision", async () => {
  const refused = await readRefused();
  const { sourceId, before } = await storeByVersionBefore(refused);
  const objects = heldObjects();
  const sourceLease =
    (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
    panic("Expected a free source lease");

  const replay = await replayCaseLawSource({
    adapter: atCourtsAdapter,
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

const printedPage = async (name: string) =>
  await Bun.file(
    new URL(`parsers/__fixtures__/${name}`, import.meta.url),
  ).text();

/** Every way a part of the stored copy can stop being what the row was read from. */
const damagedCopies = async (
  whole: string,
): Promise<Readonly<Record<string, string>>> => {
  const parts =
    decodeSourceRawEnvelope(whole) ?? panic("Expected a stored envelope");
  const document =
    parts[AT_RIS_PART.DOCUMENT_XML] ?? panic("Expected a stored document");
  const headnotes =
    parts[AT_RIS_PART.HEADNOTE_LISTING] ?? panic("Expected stored headnotes");
  const { [AT_RIS_PART.DOCUMENT_XML]: _document, ...withoutDocument } = parts;
  const withDocument = (xml: string) =>
    encodeSourceRawEnvelope({ ...parts, [AT_RIS_PART.DOCUMENT_XML]: xml });
  const withHeadnotes = (listing: string) =>
    encodeSourceRawEnvelope({
      ...parts,
      [AT_RIS_PART.HEADNOTE_LISTING]: listing,
    });
  return {
    "document cut": withDocument(
      document.slice(0, Math.floor(document.length * 0.6)),
    ),
    "document of another decision": withDocument(
      await printedPage("at-ris-bvwg-beschluss.xml"),
    ),
    "document of another day": withDocument(
      document.replaceAll("2026-01-15", "2026-01-16"),
    ),
    "a headnote for the document": withDocument(
      await printedPage("at-ris-justiz-headnote.xml"),
    ),
    "document missing": encodeSourceRawEnvelope(withoutDocument),
    "document empty": withDocument(""),
    "error page for the document": withDocument(
      `<html><body>${"Wartungsarbeiten. ".repeat(20)}</body></html>`,
    ),
    "headnotes empty": withHeadnotes(""),
    "headnotes cut": withHeadnotes(headnotes.slice(0, 200)),
  };
};

test.each(Object.values(AT_RIS_SOURCES))(
  "a damaged stored copy never reaches the $key decision",
  async (source) => {
    const adapter = getAdapter(source.key) ?? panic("Expected the adapter");
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `at-ris-damaged-${sourceId}`,
      name: "RIS damaged copy fixture",
      observationOrder: 1n,
    });
    const read = await atRisFixture(source.key).buildDecision();
    const stored = await processDecision({
      input: read,
      sourceId,
      scopedDb,
      observedAt: FIRST_OBSERVED,
      observationOrder: 1n,
    });
    expect(stored.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const before = await readRow(sourceId);
    expect(before.row.fulltext).toBe(read.fulltext ?? "");
    expect(before.row.metadata).toMatchObject({
      headnotes: [expect.anything()],
    });
    const objects = heldObjects();

    const replayCopy = async (copy: string) => {
      const sourceLease =
        (await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId })) ??
        panic("Expected a free source lease");
      const replay = await replayCaseLawSource({
        adapter,
        scopedDb,
        sourceId,
        sourceLease,
        fieldPreview: false,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        bound: { type: "all" },
        pageSize: 10,
        // The policy that may empty a row: no damaged copy may reach it.
        rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
        readStoredRaw: async () =>
          await Promise.resolve(new TextEncoder().encode(copy)),
      });
      await sourceLease.release();
      const { outcomes } =
        replay.type === "ran"
          ? replay.report
          : panic("Expected the adapter to replay");
      return Object.entries(outcomes).flatMap(([outcome, count]) =>
        count === 0 ? [] : [outcome],
      );
    };

    const whole = read.sourceRaw ?? panic("Expected the stored envelope");
    const damaged = await damagedCopies(whole);
    const seen: Record<string, unknown> = {};
    for (const [name, copy] of Object.entries(damaged)) {
      const outcomes = await replayCopy(copy);
      const kept = Bun.deepEquals(await readRow(sourceId), before);
      seen[name] = { outcomes, kept };
    }
    expect(seen).toEqual(
      Object.fromEntries(
        Object.keys(damaged).map((name) => [
          name,
          { outcomes: [REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH], kept: true },
        ]),
      ),
    );
    expect(heldObjects()).toEqual(objects);

    // The same row from its whole copy: only the damage was refused above.
    expect(await replayCopy(whole)).toEqual([REPLAY_ROW_OUTCOME.UNCHANGED]);
    expect((await readRow(sourceId)).row.fulltext).toBe(read.fulltext ?? "");
  },
);
