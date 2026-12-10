import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  OBSERVATION_DETAIL,
  PARTIAL_OBSERVATION_KEY,
} from "@stll/case-law-ingestion-core/partial-observation";
import { toPlainText } from "@stll/case-law-ingestion-core/plain-text";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { CITATION_SCOPE_METADATA_KEY } from "@stll/case-law-parsers/citation-scopes";
import { compareCodeUnit } from "@stll/collation";
import { createTestClock } from "@stll/test-kit";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCitations,
  caseLawDecisionReviews,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { CASE_LAW_CITATION_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import { STORED_DERIVATION_REFUSAL } from "@/api/handlers/case-law/ingestion/pipeline/decision-stored-derivations";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_ROW_OUTCOME,
  REPLAY_UNWRITTEN,
  replayCaseLawSource,
  replayLeftWork,
  replayResultLine,
  UNVISITED_NAMED_REASON,
} from "@/api/handlers/case-law/ingestion/replay";
import type {
  ReplayRowReport,
  ReplayRunReport,
  ReplayUnwritten,
} from "@/api/handlers/case-law/ingestion/replay";
import {
  REPLAY_CITATION_LOSS_POLICY,
  type ReplayCitationLossPolicy,
} from "@/api/handlers/case-law/ingestion/replay-citations";
import { CASE_LAW_REVIEW_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/review-outcomes";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { splitStoredDecisionTextMetadata } from "@/api/lib/case-law/decision-text";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

// A replay's write rewrites the row's outgoing citations from the re-parsed
// document. These runs go through the real writer, so what a run reports it
// would drop is what the writer would have deleted.

let fake: FakeS3;

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: { ...relations, ...authRelationsPart } });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

// The replay's reads and writes run as the deployment's ingestion role.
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

const BOTH_REFERENCES =
  "The court follows C-283/81 and recalls C-26/62 on direct effect.";
const ONE_REFERENCE = "The court follows C-283/81.";

/** A parser at `parserVersion` that reads `text` out of every payload. */
const parserReading = (
  text: string,
  parserVersion: number,
  {
    country = "EU",
    courtId,
  }: { country?: SourceAdapter["country"]; courtId?: string } = {},
): SourceAdapter => ({
  key: ADAPTER_KEYS.EU_ECJ,
  documentStage: "inline",
  observeDocumentStage: async ({ fetchPage }) => await fetchPage(),
  sourceFields: { status: "declared", fields: {}, listSourceFields: () => [] },
  sourceSurfaces: { surfaces: {} },
  name: "replay citation stub",
  country,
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
      ...(courtId === undefined ? {} : { courtId }),
      country,
      language: stored.language,
      ...splitStoredDecisionTextMetadata(stored.metadata),
      rawHash: `hash-of-parser-${parserVersion}`,
      parserVersion,
      fulltext: text,
      documentAst: EMPTY_AST,
    }),
  }),
});

// A Czech judgment whose header names the judgment it reviews: its write
// plans one appeal review.
const CZECH_REVIEW_HEADER =
  "Nejvyšší správní soud rozhodl v řízení o kasační stížnosti žalobců proti rozsudku Krajského soudu v Ostravě ze dne 16. 1. 2025, č. j. 25 A 20/2024-35, takto:";
const CZECH_RULING = "Kasační stížnost se zamítá.";

/** A Czech parser at `parserVersion` whose reading names one appeal review. */
/**
 * A Czech parser at `parserVersion`. Without the header naming the reviewed
 * judgment, the write plans no appeal review at all.
 */
const czechAppealParser = (
  parserVersion: number,
  { header = true }: { header?: boolean } = {},
): SourceAdapter => ({
  ...parserReading(CZECH_RULING, parserVersion),
  key: ADAPTER_KEYS.CZ_NSS,
  name: "replay review stub",
  country: "CZE",
  language: "cs",
  reparseStoredRaw: (stored) => ({
    type: "parsed",
    result: plainTextIngestionResult({
      caseNumber: stored.caseNumber,
      court: stored.court,
      country: "CZE",
      language: stored.language,
      ...splitStoredDecisionTextMetadata(stored.metadata),
      rawHash: `hash-of-parser-${parserVersion}`,
      parserVersion,
      fulltext: header
        ? `${CZECH_REVIEW_HEADER}\n\n${CZECH_RULING}`
        : CZECH_RULING,
      documentAst: EMPTY_AST,
      sections: [
        ...(header
          ? [
              {
                index: 0,
                type: "header",
                title: null,
                text: CZECH_REVIEW_HEADER,
              } as const,
            ]
          : []),
        {
          index: header ? 1 : 0,
          type: "ruling",
          title: null,
          text: CZECH_RULING,
        },
      ],
    }),
  }),
});

type Fixture = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  sourceLease: CaseLawSourceIngestionLease;
};

const EU_DECISION = {
  caseNumber: "C-9/26",
  court: "Court of Justice",
  country: "EU",
  language: "en",
  metadata: { celex: "62026CJ0009" },
};

const CZECH_DECISION = {
  caseNumber: "1 As 23/2025-40",
  court: "Nejvyšší správní soud",
  country: "CZE",
  language: "cs",
  metadata: {},
};

const US_DECISION = {
  caseNumber: "No. 23-100",
  court: "Supreme Court of the United States",
  courtId: "scotus",
  country: "USA",
  language: "en",
  metadata: {},
};

const US_REFERENCE = "The court follows 410 U.S. 113 on this point.";

const storeDecision = async (
  decision:
    | typeof EU_DECISION
    | typeof CZECH_DECISION
    | typeof US_DECISION = EU_DECISION,
): Promise<Fixture> => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-citations-${sourceId}`,
    name: "replay citation fixture",
  });
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    ...decision,
    sourceRawS3Key: "case-law/raw/legacy/placeholder",
    sourceRawContentType: "application/xhtml+xml",
    sourceHash: "hash-before-any-replay",
  });
  const sourceLease = await acquireCaseLawSourceIngestionLease({
    scopedDb,
    sourceId,
  });
  if (sourceLease === null) {
    return panic("Expected the source ingestion lease to be free");
  }
  return { id, sourceId, sourceLease };
};

type ReplayRun = { report: ReplayRunReport; row: ReplayRowReport };

const replay = async (
  { sourceId, sourceLease }: Fixture,
  {
    adapter,
    apply,
    citationLossPolicy,
    afterWalk,
  }: {
    adapter: SourceAdapter;
    apply: boolean;
    citationLossPolicy?: ReplayCitationLossPolicy;
    /** Runs once the walk has read the row, before it is re-parsed. */
    afterWalk?: () => Promise<void>;
  },
): Promise<ReplayRun> => {
  const rows: ReplayRowReport[] = [];
  const ran = await replayCaseLawSource({
    adapter,
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () => {
      await afterWalk?.();
      return new TextEncoder().encode(STORED_PAYLOAD);
    },
    sourceLease: apply ? sourceLease : null,
    fieldPreview: !apply,
    bound: { type: "at-most", limit: 10 },
    pageSize: 10,
    ...(citationLossPolicy === undefined ? {} : { citationLossPolicy }),
    onRow: ({ report }) => {
      rows.push(report);
    },
  });
  if (ran.type !== "ran") {
    return panic("Expected the stub adapter to replay");
  }
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    return panic("Expected exactly one replayed row");
  }
  return { report: ran.report, row };
};

const storedCitationKeys = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ key: caseLawCitations.normalizedIdentifierValue })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, id))
  )
    .map(({ key }) => key)
    .toSorted((left, right) => compareCodeUnit(left ?? "", right ?? ""));

const storedDecision = async (id: SafeId<"caseLawDecision">) => {
  const [row] = await db
    .select({
      fulltext: caseLawDecisions.fulltext,
      parserVersion: caseLawDecisions.parserVersion,
      citationExtractionVersion: caseLawDecisions.citationExtractionVersion,
      reviewExtractionVersion: caseLawDecisions.reviewExtractionVersion,
      redactedAt: caseLawDecisions.redactedAt,
      updatedAt: caseLawDecisions.updatedAt,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  return row;
};

const storedReviewedCaseNumbers = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ caseNumber: caseLawDecisionReviews.reviewedCaseNumber })
      .from(caseLawDecisionReviews)
      .where(eq(caseLawDecisionReviews.reviewingDecisionId, id))
  ).map(({ caseNumber }) => caseNumber);

/** The report of a run that started; any other outcome fails the test. */
const reportOf = (
  ran: Awaited<ReturnType<typeof replayCaseLawSource>>,
): ReplayRunReport =>
  ran.type === "ran"
    ? ran.report
    : panic("Expected the stub adapter to replay");

test("a write that would drop a stored reference is held unless the run accepts the loss", async () => {
  const fixture = await storeDecision();
  const first = await replay(fixture, {
    adapter: parserReading(BOTH_REFERENCES, 5),
    apply: true,
  });
  expect(first.row.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  // What the replay counted is what the writer stored.
  const written = await storedCitationKeys(fixture.id);
  expect(written).toHaveLength(2);
  expect(first.row.citations).toEqual({
    type: "compared",
    before: 0,
    after: written.length,
    lost: 0,
    gained: written.length,
    keyless: { before: 0, after: 0 },
  });

  const dropsOne = parserReading(ONE_REFERENCE, 6);
  const lost = {
    type: "compared",
    before: 2,
    after: 1,
    lost: 1,
    gained: 0,
    keyless: { before: 0, after: 0 },
  } as const;

  // The dry run says so before any apply.
  const preview = await replay(fixture, { adapter: dropsOne, apply: false });
  expect(preview.row.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_APPLY);
  expect(preview.row.citations).toEqual(lost);
  expect(preview.report.citations).toMatchObject({
    compared: 1,
    losing: 1,
    lost: 1,
    gained: 0,
  });
  // The provision references are re-read after a write that changes the
  // document: counted, never compared.
  expect(
    preview.row.fieldPreview?.type === "previewed"
      ? preview.row.fieldPreview.lawLinks
      : null,
  ).toEqual({ type: "re-extracted", stored: 0 });
  expect(preview.report.lawLinks).toEqual({ reextracted: 1, stored: 0 });
  expect(preview.row.notCompared).toContain("provision-citation-rows");

  const held = await replay(fixture, { adapter: dropsOne, apply: true });
  expect(held.row).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS,
    failure: { code: "lost-citations", scope: "row" },
    citations: lost,
  });
  expect(held.row.citationLossAccepted).toBeUndefined();
  expect(held.report.outcomes[REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS]).toBe(1);
  expect(held.report.rowFailure?.code).toBe("lost-citations");
  // Held, not halted: the walk goes on past it.
  expect(held.report.haltReason).toBeNull();
  expect(held.report.resumeAfter).toBe(fixture.id);
  // Nothing was written: the row keeps its document, its parser version and
  // both references.
  expect(await storedDecision(fixture.id)).toMatchObject({
    fulltext: BOTH_REFERENCES,
    parserVersion: 5,
  });
  expect(await storedCitationKeys(fixture.id)).toEqual(written);

  const accepted = await replay(fixture, {
    adapter: dropsOne,
    apply: true,
    citationLossPolicy: REPLAY_CITATION_LOSS_POLICY.ACCEPT,
  });
  expect(accepted.row).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.APPLIED,
    citations: lost,
    citationLossAccepted: true,
  });
  expect(accepted.report.citations).toMatchObject({ losing: 1, accepted: 1 });
  expect(accepted.report.rowFailure).toBeUndefined();
  expect(await storedDecision(fixture.id)).toMatchObject({
    fulltext: ONE_REFERENCE,
    parserVersion: 6,
  });
  expect(await storedCitationKeys(fixture.id)).toHaveLength(1);
});

test("a write that only adds references applies", async () => {
  const fixture = await storeDecision();
  await replay(fixture, {
    adapter: parserReading(ONE_REFERENCE, 5),
    apply: true,
  });
  const gains = await replay(fixture, {
    adapter: parserReading(BOTH_REFERENCES, 6),
    apply: true,
  });
  expect(gains.row).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.APPLIED,
    citations: { type: "compared", before: 1, after: 2, lost: 0, gained: 1 },
  });
  expect(gains.row.citationLossAccepted).toBeUndefined();
  expect(gains.report.citations).toMatchObject({
    compared: 1,
    losing: 0,
    accepted: 0,
  });
  expect(await storedCitationKeys(fixture.id)).toHaveLength(2);
});

test("an unchanged row the write still reaches is held when it would drop a reference", async () => {
  const fixture = await storeDecision();
  const parser = parserReading(ONE_REFERENCE, 5);
  await replay(fixture, { adapter: parser, apply: true });
  // A reference the current extraction no longer reads out of the same
  // document, and an input proof the parser has to establish again: the
  // payload reads unchanged, and the write would still rewrite the rows.
  await db.insert(caseLawCitations).values({
    id: createSafeId<"caseLawCitation">(),
    citingDecisionId: fixture.id,
    citationText: "C-26/62",
    citationKey: citationFixtureKeyOf("C-26/62"),
    identifierType: "case-number",
    normalizedIdentifierValue: "C-26/62",
  });
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: 1 })
    .where(eq(caseLawDecisions.id, fixture.id));

  // The write changes the row's references, so the row would apply.
  const preview = await replay(fixture, { adapter: parser, apply: false });
  expect(preview.row).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.WOULD_APPLY,
    citations: { type: "compared", before: 2, after: 1, lost: 1, gained: 0 },
  });

  const held = await replay(fixture, { adapter: parser, apply: true });
  expect(held.row.outcome).toBe(REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(2);
  expect((await storedDecision(fixture.id))?.parserVersion).toBe(1);

  const accepted = await replay(fixture, {
    adapter: parser,
    apply: true,
    citationLossPolicy: REPLAY_CITATION_LOSS_POLICY.ACCEPT,
  });
  expect(accepted.row).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.APPLIED,
    citationLossAccepted: true,
  });
  expect(await storedCitationKeys(fixture.id)).toHaveLength(1);

  // Proved and holding what it reads: nothing left to write.
  const settled = await replay(fixture, { adapter: parser, apply: true });
  expect(settled.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
});

test("a row proved under an older citation derivation is written again, and a current one is not", async () => {
  const fixture = await storeDecision();
  const parser = parserReading(BOTH_REFERENCES, 5);
  await replay(fixture, { adapter: parser, apply: true });
  const proved = await replay(fixture, { adapter: parser, apply: true });
  expect(proved.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(2);
  expect((await storedDecision(fixture.id))?.citationExtractionVersion).toBe(
    CASE_LAW_CITATION_EXTRACTION_VERSION,
  );

  // The graph an older extractor stored: it missed a reference the current
  // one reads out of the same document.
  await db
    .delete(caseLawCitations)
    .where(sql`${caseLawCitations.citationText} LIKE '%26/62%'`);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(1);

  // Stamped at the current derivation, the proof holds: the row is read and
  // not written, whatever its graph holds.
  const before = await storedDecision(fixture.id);
  const current = await replay(fixture, { adapter: parser, apply: true });
  expect(current.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(1);
  expect((await storedDecision(fixture.id))?.updatedAt).toEqual(
    before?.updatedAt,
  );

  // Stamped by none (a row written before derivations were versioned), the
  // proof is stale at the same parser version: the row is written again,
  // its graph derived by the current extractor, and the version recorded.
  await db
    .update(caseLawDecisions)
    .set({ citationExtractionVersion: null })
    .where(eq(caseLawDecisions.id, fixture.id));
  const stale = await replay(fixture, { adapter: parser, apply: true });
  expect(stale.row.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(2);
  const rewritten = await storedDecision(fixture.id);
  expect(rewritten?.citationExtractionVersion).toBe(
    CASE_LAW_CITATION_EXTRACTION_VERSION,
  );
  expect(rewritten?.parserVersion).toBe(5);

  // Unstamped again, its graph already what the current extractor reads:
  // the write leaves the references as they were and still derived them
  // again, so the row reads `rederived`, and a dry run says so first, with
  // or without comparing citations.
  await db
    .update(caseLawDecisions)
    .set({ citationExtractionVersion: null })
    .where(eq(caseLawDecisions.id, fixture.id));
  const previewed = await replay(fixture, { adapter: parser, apply: false });
  expect(previewed.row.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  const uncompared = reportOf(
    await replayCaseLawSource({
      adapter: parser,
      scopedDb,
      sourceId: fixture.sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      sourceLease: null,
      fieldPreview: false,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    }),
  );
  expect(uncompared.outcomes[REPLAY_ROW_OUTCOME.WOULD_REDERIVE]).toBe(1);
  // A complete write: no observation kept over the decision.
  expect(uncompared.keptObservation).toBe(0);
  const rederived = await replay(fixture, { adapter: parser, apply: true });
  expect(rederived.row.outcome).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(rederived.report.keptObservation).toBe(0);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(2);
  expect((await storedDecision(fixture.id))?.citationExtractionVersion).toBe(
    CASE_LAW_CITATION_EXTRACTION_VERSION,
  );

  // Current again: read, and no write. Its graph cut short shows it: a
  // write would derive the missing reference again.
  await db
    .delete(caseLawCitations)
    .where(sql`${caseLawCitations.citationText} LIKE '%26/62%'`);
  const settled = await replay(fixture, { adapter: parser, apply: true });
  expect(settled.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(1);
});

test("a row proved under an older review derivation is written again, and a current one is not", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const parser = czechAppealParser(5);
  const first = await replay(fixture, { adapter: parser, apply: true });
  expect(first.row.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  expect(await storedReviewedCaseNumbers(fixture.id)).toEqual([
    "25 A 20/2024-35",
  ]);
  expect(await storedDecision(fixture.id)).toMatchObject({
    citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION,
    reviewExtractionVersion: CASE_LAW_REVIEW_EXTRACTION_VERSION,
  });
  const proved = await replay(fixture, { adapter: parser, apply: true });
  expect(proved.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);

  // The reviews an older extractor stored: it missed the one the current
  // one reads out of the same header.
  await db
    .delete(caseLawDecisionReviews)
    .where(eq(caseLawDecisionReviews.reviewingDecisionId, fixture.id));

  // Stamped at the current review derivation, the proof holds: the row is
  // read and not written.
  const before = await storedDecision(fixture.id);
  const current = await replay(fixture, { adapter: parser, apply: true });
  expect(current.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  expect(await storedReviewedCaseNumbers(fixture.id)).toEqual([]);
  expect((await storedDecision(fixture.id))?.updatedAt).toEqual(
    before?.updatedAt,
  );

  // Its review stamp stale and its citation stamp current, the proof fails
  // on the review half alone: the row is written again and its reviews
  // derived by the current extractor. Its fields are equal, and it reads
  // `rederived`, not `unchanged`; a dry run says so beforehand.
  await db
    .update(caseLawDecisions)
    .set({ reviewExtractionVersion: null })
    .where(eq(caseLawDecisions.id, fixture.id));
  const dry = await replay(fixture, { adapter: parser, apply: false });
  expect(dry.row.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  expect(await storedReviewedCaseNumbers(fixture.id)).toEqual([]);
  const stale = await replay(fixture, { adapter: parser, apply: true });
  expect(stale.row.outcome).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(stale.report.outcomes[REPLAY_ROW_OUTCOME.REDERIVED]).toBe(1);
  expect(stale.report.writeOutcomes.rewritten).toBe(1);
  expect(await storedReviewedCaseNumbers(fixture.id)).toEqual([
    "25 A 20/2024-35",
  ]);
  const rewritten = await storedDecision(fixture.id);
  expect(rewritten).toMatchObject({
    citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION,
    reviewExtractionVersion: CASE_LAW_REVIEW_EXTRACTION_VERSION,
    parserVersion: 5,
  });

  // Current again: read, and no write. Its reviews removed show it: a write
  // would derive them again.
  await db
    .delete(caseLawDecisionReviews)
    .where(eq(caseLawDecisionReviews.reviewingDecisionId, fixture.id));
  const settled = await replay(fixture, { adapter: parser, apply: true });
  expect(settled.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  expect(await storedReviewedCaseNumbers(fixture.id)).toEqual([]);
});

test("a derivation version below the current one is stale, as none is", async () => {
  const eu = await storeDecision();
  const euParser = parserReading(BOTH_REFERENCES, 5);
  await replay(eu, { adapter: euParser, apply: true });
  await db
    .update(caseLawDecisions)
    .set({
      citationExtractionVersion: CASE_LAW_CITATION_EXTRACTION_VERSION - 1,
    })
    .where(eq(caseLawDecisions.id, eu.id));
  expect(
    (await replay(eu, { adapter: euParser, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect((await storedDecision(eu.id))?.citationExtractionVersion).toBe(
    CASE_LAW_CITATION_EXTRACTION_VERSION,
  );

  const czech = await storeDecision(CZECH_DECISION);
  const czechParser = czechAppealParser(5);
  await replay(czech, { adapter: czechParser, apply: true });
  await db
    .update(caseLawDecisions)
    .set({ reviewExtractionVersion: CASE_LAW_REVIEW_EXTRACTION_VERSION - 1 })
    .where(eq(caseLawDecisions.id, czech.id));
  expect(
    (await replay(czech, { adapter: czechParser, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect((await storedDecision(czech.id))?.reviewExtractionVersion).toBe(
    CASE_LAW_REVIEW_EXTRACTION_VERSION,
  );
});

test("a row whose write restates no derivation is proved without its stamp", async () => {
  // Each run below that reads `unchanged` would read `rederived` if the
  // proof asked for the version the write does not record; once its input
  // proof is recorded, the row is read and not written.
  const provedWithout = async (
    fixture: Fixture,
    adapter: SourceAdapter,
    version: "citationExtractionVersion" | "reviewExtractionVersion",
  ) => {
    expect((await replay(fixture, { adapter, apply: true })).row.outcome).toBe(
      REPLAY_ROW_OUTCOME.APPLIED,
    );
    expect((await storedDecision(fixture.id))?.[version]).toBeNull();
    expect((await replay(fixture, { adapter, apply: true })).row.outcome).toBe(
      REPLAY_ROW_OUTCOME.UNCHANGED,
    );
    const proved = await storedDecision(fixture.id);
    expect((await replay(fixture, { adapter, apply: true })).row.outcome).toBe(
      REPLAY_ROW_OUTCOME.UNCHANGED,
    );
    expect((await storedDecision(fixture.id))?.updatedAt).toEqual(
      proved?.updatedAt,
    );
    expect((await storedDecision(fixture.id))?.[version]).toBeNull();
  };

  // A Czech judgment that names no reviewed judgment: its write plans no
  // appeal review and records no review version.
  await provedWithout(
    await storeDecision(CZECH_DECISION),
    czechAppealParser(5, { header: false }),
    "reviewExtractionVersion",
  );
  // A US decision: its reporter citations are annotations, never a citation
  // graph the write rewrites, so it records no citation version.
  await provedWithout(
    await storeDecision(US_DECISION),
    parserReading(US_REFERENCE, 5, {
      country: "USA",
      courtId: US_DECISION.courtId,
    }),
    "citationExtractionVersion",
  );
});

/** Takes the row down through the real redaction. */
const takeDown = async (id: SafeId<"caseLawDecision">) => {
  const redacted = await redactCaseLawDecision({
    reason: "takedown",
    decisionId: id,
    scopedDb,
  });
  expect(redacted.isOk()).toBe(true);
};

/**
 * A row taken down after the walk read it completes without a write, and
 * reads `not-written` whatever the write would have claimed: it is counted
 * as no rewrite, applied or derived again.
 */
const expectNotWritten = (
  { report, row }: ReplayRun,
  unwritten: ReplayUnwritten,
) => {
  expect(row.outcome).toBe(REPLAY_ROW_OUTCOME.NOT_WRITTEN);
  expect(row.unwritten).toBe(unwritten);
  // The operator's results file says why too.
  expect(JSON.parse(replayResultLine(row))).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.NOT_WRITTEN,
    unwritten,
  });
  expect(report.outcomes[REPLAY_ROW_OUTCOME.NOT_WRITTEN]).toBe(1);
  expect(report.unwritten[unwritten]).toBe(1);
  expect(report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
  expect(report.outcomes[REPLAY_ROW_OUTCOME.REDERIVED]).toBe(0);
  expect(report.writeOutcomes.rewritten).toBe(0);
  // A row taken down is finished; one left standing is work the run left.
  expect(replayLeftWork(report)).toBe(unwritten === REPLAY_UNWRITTEN.STANDING);
};

test("a row taken down before its re-parse is compared reads not written, not applied", async () => {
  const fixture = await storeDecision();
  expect(
    (
      await replay(fixture, {
        adapter: parserReading(BOTH_REFERENCES, 5),
        apply: true,
      })
    ).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  // The write would drop a reference the run accepts losing: unwritten, it
  // counts neither the loss nor its citations.
  const run = await replay(fixture, {
    adapter: parserReading(ONE_REFERENCE, 6),
    apply: true,
    citationLossPolicy: REPLAY_CITATION_LOSS_POLICY.ACCEPT,
    afterWalk: async () => {
      await takeDown(fixture.id);
    },
  });
  expectNotWritten(run, REPLAY_UNWRITTEN.TAKEN_DOWN);
  expect(run.row.citations).toBeUndefined();
  expect(run.row.citationLossAccepted).toBeUndefined();
  expect(run.report.citations).toMatchObject({ losing: 0, accepted: 0 });
  const stored = await storedDecision(fixture.id);
  expect(stored?.redactedAt).not.toBeNull();
  expect(stored?.parserVersion).toBe(5);
});

test("a row a later observation settles as its write starts is left standing, and the run says so", async () => {
  const fixture = await storeDecision();
  expect(
    (
      await replay(fixture, {
        adapter: parserReading(ONE_REFERENCE, 5),
        apply: true,
      })
    ).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  // Another writer stores a later observation of the row as the replay's
  // write marks the source: the write leaves the row as that writer did.
  let marks = 0;
  const settled = await replay(
    {
      ...fixture,
      sourceLease: {
        ...fixture.sourceLease,
        beforeDatabaseMark: async () => {
          marks += 1;
          if (marks === 1) {
            await db
              .update(caseLawDecisions)
              .set({
                sourceObservationOrder: sql`${caseLawDecisions.sourceObservationOrder} + 1000`,
              })
              .where(eq(caseLawDecisions.id, fixture.id));
          }
          await fixture.sourceLease.beforeDatabaseMark();
        },
      },
    },
    { adapter: parserReading(BOTH_REFERENCES, 6), apply: true },
  );
  expectNotWritten(settled, REPLAY_UNWRITTEN.STANDING);
  const stored = await storedDecision(fixture.id);
  expect(stored?.redactedAt).toBeNull();
  expect(stored?.parserVersion).toBe(5);
});

test("a stale row taken down as its write starts reads not written, not rederived", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const parser = czechAppealParser(5);
  expect(
    (await replay(fixture, { adapter: parser, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  await db
    .update(caseLawDecisions)
    .set({ reviewExtractionVersion: null })
    .where(eq(caseLawDecisions.id, fixture.id));

  // The walk reads the row stale and compares it, and it is taken down as
  // its write marks the source: the pipeline completes without writing it.
  let marks = 0;
  const takenDown = await replay(
    {
      ...fixture,
      sourceLease: {
        ...fixture.sourceLease,
        beforeDatabaseMark: async () => {
          marks += 1;
          if (marks === 1) {
            await takeDown(fixture.id);
          }
          await fixture.sourceLease.beforeDatabaseMark();
        },
      },
    },
    { adapter: parser, apply: true },
  );
  expectNotWritten(takenDown, REPLAY_UNWRITTEN.TAKEN_DOWN);
  expect((await storedDecision(fixture.id))?.reviewExtractionVersion).toBe(
    null,
  );
});

test("a stale row withdrawn as its write starts is not derived again from its stored document", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const parser = czechAppealParser(5);
  expect(
    (await replay(fixture, { adapter: parser, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  await db
    .update(caseLawDecisions)
    .set({ reviewExtractionVersion: null })
    .where(eq(caseLawDecisions.id, fixture.id));

  // The mark lands after the walk planned the re-derivation, with the row's
  // update time kept, so the plan's own version check does not refuse it.
  let marks = 0;
  const withdrawn = await replay(
    {
      ...fixture,
      sourceLease: {
        ...fixture.sourceLease,
        beforeDatabaseMark: async () => {
          marks += 1;
          if (marks === 1) {
            await db
              .update(caseLawDecisions)
              .set({
                textWithdrawnAt: new Date("2026-01-01T00:00:00Z"),
                updatedAt: sql`${caseLawDecisions.updatedAt}`,
              })
              .where(eq(caseLawDecisions.id, fixture.id));
          }
          await fixture.sourceLease.beforeDatabaseMark();
        },
      },
    },
    { adapter: parser, apply: true },
  );
  expect(marks).toBeGreaterThan(0);
  expect(withdrawn.row.outcome).not.toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect((await storedDecision(fixture.id))?.reviewExtractionVersion).toBe(
    null,
  );
});

/**
 * The same reading of the stored raw, with only a placeholder case number;
 * `unsegmented` also drops its sections, leaving the fulltext to segment.
 */
const placeholderReading = (
  complete: SourceAdapter,
  { unsegmented = false }: { unsegmented?: boolean } = {},
): SourceAdapter => ({
  ...complete,
  reparseStoredRaw: async (stored) => {
    const outcome = await complete.reparseStoredRaw?.(stored);
    if (outcome?.type !== "parsed") {
      throw new TypeError("Expected the stub to parse");
    }
    const { sections, ...result } = outcome.result;
    return {
      ...outcome,
      result: {
        ...result,
        ...(unsegmented ? {} : { sections }),
        caseNumberIsPlaceholder: true,
      },
    };
  },
});

test("a stale row its write finds more detailed than the walk did is retried, then derived again from its stored document", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const complete = czechAppealParser(5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  // The row read as a placeholder observation, with its reviews stale.
  await db
    .update(caseLawDecisions)
    .set({
      reviewExtractionVersion: null,
      // As the writer records a placeholder observation.
      metadata: sql`coalesce(${caseLawDecisions.metadata}, '{}'::jsonb) || ${JSON.stringify(
        {
          [PARTIAL_OBSERVATION_KEY]: {
            caseNumberIsPlaceholder: true,
            detail: OBSERVATION_DETAIL.COMPLETE,
            isListingOnly: false,
          },
        },
      )}::text::jsonb`,
    })
    .where(eq(caseLawDecisions.id, fixture.id));
  const placeholder = placeholderReading(complete);

  // The walk plans a full write that derives the reviews again; as the
  // write starts, the row records a real case number, so the placeholder
  // observation is less detailed and moves only the watermark.
  expect(
    (await replay(fixture, { adapter: placeholder, apply: false })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  let marks = 0;
  const raced = await replay(
    {
      ...fixture,
      sourceLease: {
        ...fixture.sourceLease,
        beforeDatabaseMark: async () => {
          marks += 1;
          if (marks === 1) {
            await db
              .update(caseLawDecisions)
              .set({
                metadata: sql`${caseLawDecisions.metadata} - ${PARTIAL_OBSERVATION_KEY}::text`,
              })
              .where(eq(caseLawDecisions.id, fixture.id));
          }
          await fixture.sourceLease.beforeDatabaseMark();
        },
      },
    },
    { adapter: placeholder, apply: true },
  );
  // The write moved only the watermark and read the reviews it was to
  // derive still stale. The stored document can derive them, so the row is
  // not held: it was written since the walk read it, and is read again.
  expect(raced.row.outcome).toBe(REPLAY_ROW_OUTCOME.RETRYABLE);
  expect(raced.row.detail).toContain("written since the walk read it");
  expect(replayLeftWork(raced.report)).toBe(true);
  expect((await storedDecision(fixture.id))?.reviewExtractionVersion).toBe(
    null,
  );

  // The next pass reads the row held and derives the reviews again from
  // the document the row stores; the pass after it finds nothing to do.
  expect(
    (await replay(fixture, { adapter: placeholder, apply: false })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  const rederived = await replay(fixture, {
    adapter: placeholder,
    apply: true,
  });
  expect(rederived.row.outcome).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(replayLeftWork(rederived.report)).toBe(false);
  expect((await storedDecision(fixture.id))?.reviewExtractionVersion).toBe(
    CASE_LAW_REVIEW_EXTRACTION_VERSION,
  );
  expect(
    (await replay(fixture, { adapter: placeholder, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
});

test("a complete write that brings a held row's derivations current before the replay's write leaves it unchanged, not held", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const complete = czechAppealParser(5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  await db
    .update(caseLawDecisions)
    .set({ reviewExtractionVersion: null })
    .where(eq(caseLawDecisions.id, fixture.id));
  const placeholder = placeholderReading(complete);
  // Read while the reviews are behind: derived again from the stored
  // document, should the run write.
  expect(
    (await replay(fixture, { adapter: placeholder, apply: false })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  // After the walk read the row, and as the write starts, a complete write
  // derives the reviews again and stamps their version.
  let marks = 0;
  const raced = await replay(
    {
      ...fixture,
      sourceLease: {
        ...fixture.sourceLease,
        beforeDatabaseMark: async () => {
          marks += 1;
          if (marks === 1) {
            await db
              .update(caseLawDecisions)
              .set({
                reviewExtractionVersion: CASE_LAW_REVIEW_EXTRACTION_VERSION,
              })
              .where(eq(caseLawDecisions.id, fixture.id));
          }
          await fixture.sourceLease.beforeDatabaseMark();
        },
      },
    },
    { adapter: placeholder, apply: true },
  );
  expect(marks).toBeGreaterThan(0);
  expect(raced.row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
  expect(raced.report.outcomes[REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE]).toBe(0);
  expect(replayLeftWork(raced.report)).toBe(false);
});

test("a row whose reviews are behind is derived again from its stored sections when its reading states none", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const complete = czechAppealParser(5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  const reviews = await storedReviewedCaseNumbers(fixture.id);
  expect(reviews).toHaveLength(1);
  // An older derivation, which recorded no version and no reviews.
  await db
    .delete(caseLawDecisionReviews)
    .where(eq(caseLawDecisionReviews.reviewingDecisionId, fixture.id));
  await db
    .update(caseLawDecisions)
    .set({ reviewExtractionVersion: null })
    .where(eq(caseLawDecisions.id, fixture.id));
  // The re-parse states no sections; the derivation reads the stored ones,
  // which a complete write of the document read its reviews from.
  const unsegmented = placeholderReading(complete, { unsegmented: true });
  expect(
    (await replay(fixture, { adapter: unsegmented, apply: false })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  const run = await replay(fixture, { adapter: unsegmented, apply: true });
  expect(run.row.outcome).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE]).toBe(0);
  expect(await storedReviewedCaseNumbers(fixture.id)).toEqual(reviews);
  expect((await storedDecision(fixture.id))?.reviewExtractionVersion).toBe(
    CASE_LAW_REVIEW_EXTRACTION_VERSION,
  );
});

/** The citation rows a decision stores, as the writer derived them. */
const storedCitationRows = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({
        citationText: caseLawCitations.citationText,
        citationKey: caseLawCitations.citationKey,
        identifierType: caseLawCitations.identifierType,
        normalizedIdentifierValue: caseLawCitations.normalizedIdentifierValue,
        kind: caseLawCitations.kind,
        sectionIndex: caseLawCitations.sectionIndex,
        polarity: caseLawCitations.polarity,
        doctrinalTreatment: caseLawCitations.doctrinalTreatment,
        citedDecisionId: caseLawCitations.citedDecisionId,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, id))
  ).toSorted((left, right) =>
    compareCodeUnit(left.citationText, right.citationText),
  );

/** A lease whose remote effects are counted, with the object reads in them. */
const countingLease = (lease: CaseLawSourceIngestionLease) => {
  const counts = { effects: 0, getsInside: 0 };
  return {
    counts,
    lease: {
      ...lease,
      beforeRemoteEffect: async <T>(effect: () => Promise<T>) =>
        await lease.beforeRemoteEffect(async () => {
          counts.effects += 1;
          const before = objectGets();
          try {
            return await effect();
          } finally {
            counts.getsInside += objectGets() - before;
          }
        }),
    } satisfies CaseLawSourceIngestionLease,
  };
};

const objectGets = () =>
  fake.requests.filter(({ method }) => method === "GET").length;

/** Make the row's stored citations an older derivation's: none, unversioned. */
const ageStoredCitations = async (id: SafeId<"caseLawDecision">) => {
  await db
    .delete(caseLawCitations)
    .where(eq(caseLawCitations.citingDecisionId, id));
  await db
    .update(caseLawDecisions)
    .set({ citationExtractionVersion: null })
    .where(eq(caseLawDecisions.id, id));
};

test("a held row's citations are derived again from its stored document, equal to a complete write's", async () => {
  const fixture = await storeDecision();
  const complete = parserReading(BOTH_REFERENCES, 5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  // What a complete write derives from the document it stores.
  const derived = await storedCitationRows(fixture.id);
  expect(derived).toHaveLength(2);
  await ageStoredCitations(fixture.id);

  // A placeholder reading moves only the watermark: the citations are read
  // out of the stored sections instead, with no object read for a row that
  // keeps its document in its own columns.
  const placeholder = placeholderReading(complete);
  const gets = objectGets();
  const preview = await replay(fixture, { adapter: placeholder, apply: false });
  expect(preview.row.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  // Counted within its outcome and on its own, never as a rejection.
  expect(preview.report.keptObservation).toBe(1);
  expect(await storedCitationRows(fixture.id)).toEqual([]);
  const { counts, lease } = countingLease(fixture.sourceLease);
  const run = await replay(
    { ...fixture, sourceLease: lease },
    { adapter: placeholder, apply: true },
  );
  expect(run.row.outcome).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(run.report.keptObservation).toBe(1);
  expect(run.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(0);
  expect(replayLeftWork(run.report)).toBe(false);
  expect(await storedCitationRows(fixture.id)).toEqual(derived);
  expect((await storedDecision(fixture.id))?.citationExtractionVersion).toBe(
    CASE_LAW_CITATION_EXTRACTION_VERSION,
  );
  expect(objectGets()).toBe(gets);
  expect(counts.getsInside).toBe(0);
});

test("a held row withdrawn as its write starts keeps its watermark and its derivations", async () => {
  const fixture = await storeDecision();
  const complete = parserReading(BOTH_REFERENCES, 5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  await ageStoredCitations(fixture.id);
  const watermark = async () =>
    (
      await db
        .select({
          order: caseLawDecisions.sourceObservationOrder,
          hash: caseLawDecisions.sourceObservationHash,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, fixture.id))
    ).at(0);
  const before = await watermark();

  // The mark lands as the kept observation's write starts, with the row's
  // update time kept: neither the watermark nor a derivation reaches it.
  let marks = 0;
  const run = await replay(
    {
      ...fixture,
      sourceLease: {
        ...fixture.sourceLease,
        beforeDatabaseMark: async () => {
          marks += 1;
          if (marks === 1) {
            await db
              .update(caseLawDecisions)
              .set({
                textWithdrawnAt: new Date("2026-01-01T00:00:00Z"),
                updatedAt: sql`${caseLawDecisions.updatedAt}`,
              })
              .where(eq(caseLawDecisions.id, fixture.id));
          }
          await fixture.sourceLease.beforeDatabaseMark();
        },
      },
    },
    { adapter: placeholderReading(complete), apply: true },
  );
  expect(marks).toBeGreaterThan(0);
  expect(run.row.outcome).not.toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(run.report.keptObservation).toBe(0);
  expect(await watermark()).toEqual(before);
  expect(await storedCitationRows(fixture.id)).toEqual([]);
});

test("a row derived again from its stored document does not cite itself by the stored identity its reading lacks", async () => {
  const fixture = await storeDecision();
  const ecli = "ECLI:EU:C:2026:9";
  const reading = (
    parserVersion: number,
    stated: string | undefined,
  ): SourceAdapter => {
    const adapter = parserReading(
      `The court follows C-283/81 and recalls ${ecli}.`,
      parserVersion,
    );
    return {
      ...adapter,
      reparseStoredRaw: async (stored) => {
        const outcome = await adapter.reparseStoredRaw?.(stored);
        if (outcome?.type !== "parsed") {
          throw new TypeError("Expected the stub to parse");
        }
        if (stated !== undefined) {
          outcome.result.ecli = toPlainText(stated).unwrap();
        }
        return outcome;
      },
    };
  };
  // Stated as the decision's own, the ECLI is no citation.
  expect(
    (await replay(fixture, { adapter: reading(5, ecli), apply: true })).row
      .outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  const derived = await storedCitationRows(fixture.id);
  expect(derived).toHaveLength(1);
  await ageStoredCitations(fixture.id);

  // An observation-only reading that states no ECLI derives the stored
  // document again: the row's stored ECLI still names the decision itself.
  const partial = placeholderReading(reading(5, undefined));
  const run = await replay(fixture, { adapter: partial, apply: true });
  expect(run.row.outcome).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(await storedCitationRows(fixture.id)).toEqual(derived);

  // Only the stored ECLI keeps it out: a row that stores none cites it.
  await db
    .update(caseLawDecisions)
    .set({ ecli: null })
    .where(eq(caseLawDecisions.id, fixture.id));
  await ageStoredCitations(fixture.id);
  expect(
    (await replay(fixture, { adapter: partial, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.REDERIVED);
  expect(await storedCitationRows(fixture.id)).toHaveLength(2);
});

test("a held row whose stored sections object is gone stops typed, naming the row, and derives nothing from the re-parse", async () => {
  const fixture = await storeDecision();
  const complete = parserReading(BOTH_REFERENCES, 5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  await ageStoredCitations(fixture.id);
  // The row keeps its sections in object storage, under a key the store no
  // longer holds.
  await db
    .update(caseLawDecisions)
    .set({ normalizedS3Key: "case-law/corpus/gone/sections.json.zst" })
    .where(eq(caseLawDecisions.id, fixture.id));

  const { counts, lease } = countingLease(fixture.sourceLease);
  const run = await replay(
    { ...fixture, sourceLease: lease },
    { adapter: placeholderReading(complete), apply: true },
  );
  expect(run.row.id).toBe(fixture.id);
  expect(run.row.outcome).toBe(REPLAY_ROW_OUTCOME.MISSING_PAYLOAD);
  expect(run.row.detail).toContain("sections");
  // The object read ran under the run's brake.
  expect(counts.getsInside).toBeGreaterThan(0);
  // Nothing was derived from the re-parse in its place.
  expect(await storedCitationRows(fixture.id)).toEqual([]);
  expect(
    (await storedDecision(fixture.id))?.citationExtractionVersion,
  ).toBeNull();
});

test("a held row whose stored citation scopes do not validate is refused, typed, and stays held", async () => {
  const fixture = await storeDecision();
  const complete = parserReading(BOTH_REFERENCES, 5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  await ageStoredCitations(fixture.id);
  await db
    .update(caseLawDecisions)
    .set({
      metadata: sql`coalesce(${caseLawDecisions.metadata}, '{}'::jsonb) || ${JSON.stringify(
        { [CITATION_SCOPE_METADATA_KEY]: { version: -1 } },
      )}::text::jsonb`,
    })
    .where(eq(caseLawDecisions.id, fixture.id));
  for (const apply of [false, true]) {
    const { report, row } = await replay(fixture, {
      adapter: placeholderReading(complete),
      apply,
    });
    expect(row.outcome).toBe(REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE);
    expect(row.detail).toContain(STORED_DERIVATION_REFUSAL.CITATION_SCOPES);
    expect(replayLeftWork(report)).toBe(true);
  }
  expect(await storedCitationRows(fixture.id)).toEqual([]);
});

test.each([
  ["never written from a document", { fulltext: null, sections: null }],
  ["fetched with nothing in it", { fulltext: "", sections: null }],
  ["stored with no sections", { fulltext: null, sections: [] }],
] as const)(
  "a stale row that stores no document (%s) is refused, typed, and its version stays unrecorded",
  async (_shape, empty) => {
    const fixture = await storeDecision();
    await db
      .update(caseLawDecisions)
      .set({
        fulltext: empty.fulltext,
        sections: empty.sections === null ? null : [],
      })
      .where(eq(caseLawDecisions.id, fixture.id));
    for (const apply of [false, true]) {
      const { report, row } = await replay(fixture, {
        adapter: placeholderReading(parserReading(BOTH_REFERENCES, 5)),
        apply,
      });
      expect(row.outcome).toBe(REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE);
      expect(row.detail).toContain(STORED_DERIVATION_REFUSAL.NO_DOCUMENT);
      expect(replayLeftWork(report)).toBe(true);
    }
    expect(
      (await storedDecision(fixture.id))?.citationExtractionVersion,
    ).toBeNull();
  },
);

test("a stored re-derivation that would drop a stored reference is held unless the run accepts the loss", async () => {
  const fixture = await storeDecision();
  const complete = parserReading(BOTH_REFERENCES, 5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  expect(await storedCitationKeys(fixture.id)).toHaveLength(2);
  // An older derivation stored both references; the document the row
  // stores now cites one of them.
  await db
    .update(caseLawDecisions)
    .set({
      citationExtractionVersion: null,
      fulltext: ONE_REFERENCE,
      sections: null,
    })
    .where(eq(caseLawDecisions.id, fixture.id));
  const lost = {
    type: "compared",
    before: 2,
    after: 1,
    lost: 1,
    gained: 0,
    keyless: { before: 0, after: 0 },
  } as const;
  const placeholder = placeholderReading(complete);

  const preview = await replay(fixture, { adapter: placeholder, apply: false });
  expect(preview.row.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_REDERIVE);
  expect(preview.row.citations).toEqual(lost);

  const held = await replay(fixture, { adapter: placeholder, apply: true });
  expect(held.row).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS,
    citations: lost,
  });
  expect(await storedCitationKeys(fixture.id)).toHaveLength(2);
  expect(
    (await storedDecision(fixture.id))?.citationExtractionVersion,
  ).toBeNull();

  const accepted = await replay(fixture, {
    adapter: placeholder,
    apply: true,
    citationLossPolicy: REPLAY_CITATION_LOSS_POLICY.ACCEPT,
  });
  expect(accepted.row).toMatchObject({
    outcome: REPLAY_ROW_OUTCOME.REDERIVED,
    citations: lost,
    citationLossAccepted: true,
  });
  expect(await storedCitationKeys(fixture.id)).toHaveLength(1);
  expect((await storedDecision(fixture.id))?.citationExtractionVersion).toBe(
    CASE_LAW_CITATION_EXTRACTION_VERSION,
  );
});

test("a stale row whose stored document derives fewer reviews than its reading names is refused alike by a dry run and a write", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  // Stored from a reading whose header names no reviewed judgment.
  expect(
    (
      await replay(fixture, {
        adapter: czechAppealParser(5, { header: false }),
        apply: true,
      })
    ).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  expect(
    (await storedDecision(fixture.id))?.reviewExtractionVersion,
  ).toBeNull();
  // An observation-only reading whose header names one: its complete write
  // would restate a review the stored document cannot derive.
  for (const apply of [false, true]) {
    const { report, row } = await replay(fixture, {
      adapter: placeholderReading(czechAppealParser(5)),
      apply,
    });
    expect(row.outcome).toBe(REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE);
    expect(row.detail).toContain(STORED_DERIVATION_REFUSAL.INCOMPLETE);
    expect(replayLeftWork(report)).toBe(true);
  }
  expect(
    (await storedDecision(fixture.id))?.reviewExtractionVersion,
  ).toBeNull();
});

test("a current row its observation-only write reaches stays unchanged, held by nothing", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const complete = czechAppealParser(5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  const stamped = await storedDecision(fixture.id);
  expect(stamped?.reviewExtractionVersion).toBe(
    CASE_LAW_REVIEW_EXTRACTION_VERSION,
  );
  // A placeholder reading of the row's own raw is less detailed than the
  // row: its write moves only the watermark, over current derivations.
  const placeholder = placeholderReading(complete);
  for (const apply of [false, true]) {
    const { report, row } = await replay(fixture, {
      adapter: placeholder,
      apply,
    });
    expect(row.outcome).toBe(REPLAY_ROW_OUTCOME.UNCHANGED);
    expect(report.outcomes[REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE]).toBe(0);
    // A dry run counts the kept observation as the write does.
    expect(report.keptObservation).toBe(1);
    expect(replayLeftWork(report)).toBe(false);
  }
  const after = await storedDecision(fixture.id);
  expect(after?.reviewExtractionVersion).toBe(stamped?.reviewExtractionVersion);
  expect(after?.parserVersion).toBe(stamped?.parserVersion);
});

test("a less detailed observation of a pending mirror settles it in full, counted by neither run as a kept observation", async () => {
  const fixture = await storeDecision(CZECH_DECISION);
  const complete = czechAppealParser(5);
  expect(
    (await replay(fixture, { adapter: complete, apply: true })).row.outcome,
  ).toBe(REPLAY_ROW_OUTCOME.APPLIED);
  await db
    .update(caseLawDecisions)
    .set({ corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING })
    .where(eq(caseLawDecisions.id, fixture.id));
  // The write settles a pending mirror instead of moving only its watermark,
  // so a dry run says what the write does.
  const placeholder = placeholderReading(complete);
  for (const apply of [false, true]) {
    const { report } = await replay(fixture, { adapter: placeholder, apply });
    expect(report.keptObservation).toBe(0);
  }
});

test("a named decision the run cannot visit is reported with why", async () => {
  const fixture = await storeDecision();
  // Of the same source, but with nothing stored to re-parse.
  const withoutRaw = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: withoutRaw,
    sourceId: fixture.sourceId,
    caseNumber: "C-10/26",
    court: "Court of Justice",
    country: "EU",
    language: "en",
    sourceHash: "hash-of-a-listing",
    metadata: { celex: "62026CJ0010" },
  });
  // Of the same source and stored, but taken down.
  const redacted = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: redacted,
    sourceId: fixture.sourceId,
    caseNumber: "C-11/26",
    court: "Court of Justice",
    country: "EU",
    language: "en",
    sourceRawS3Key: "case-law/raw/legacy/redacted",
    sourceRawContentType: "application/xhtml+xml",
    sourceHash: "hash-of-a-redacted-decision",
    metadata: { celex: "62026CJ0011" },
    redactedAt: new Date(createTestClock().now()),
  });
  const elsewhere = createSafeId<"caseLawDecision">();

  const ran = reportOf(
    await replayCaseLawSource({
      adapter: parserReading(BOTH_REFERENCES, 5),
      scopedDb,
      sourceId: fixture.sourceId,
      scope: {
        type: "decisions",
        decisionIds: [fixture.id, withoutRaw, redacted, elsewhere],
      },
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      sourceLease: null,
      fieldPreview: false,
      bound: { type: "all" },
      pageSize: 10,
    }),
  );
  expect(ran.visited).toBe(1);
  expect(ran.unvisitedNamed).toEqual([
    { id: withoutRaw, reason: UNVISITED_NAMED_REASON.NO_STORED_RAW },
    { id: redacted, reason: UNVISITED_NAMED_REASON.REDACTED },
    { id: elsewhere, reason: UNVISITED_NAMED_REASON.NOT_IN_SOURCE },
  ]);

  // A run resumed past a replayable named decision says so too.
  const capped = reportOf(
    await replayCaseLawSource({
      adapter: parserReading(BOTH_REFERENCES, 5),
      scopedDb,
      sourceId: fixture.sourceId,
      scope: { type: "decisions", decisionIds: [fixture.id] },
      readStoredRaw: async () =>
        await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
      sourceLease: null,
      fieldPreview: false,
      bound: { type: "at-most", limit: 1 },
      pageSize: 10,
      after: fixture.id,
    }),
  );
  expect(capped.unvisitedNamed).toEqual([
    { id: fixture.id, reason: UNVISITED_NAMED_REASON.NOT_REACHED },
  ]);
});
