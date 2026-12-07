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

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { compareCodeUnit } from "@stll/collation";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
} from "@/api/handlers/case-law/ingestion/replay";
import type {
  ReplayRowReport,
  ReplayRunReport,
} from "@/api/handlers/case-law/ingestion/replay";
import {
  REPLAY_CITATION_LOSS_POLICY,
  type ReplayCitationLossPolicy,
} from "@/api/handlers/case-law/ingestion/replay-citations";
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
const parserReading = (text: string, parserVersion: number): SourceAdapter => ({
  key: ADAPTER_KEYS.EU_ECJ,
  documentStage: "inline",
  observeDocumentStage: async ({ fetchPage }) => await fetchPage(),
  sourceFields: { status: "declared", fields: {}, listSourceFields: () => [] },
  sourceSurfaces: { surfaces: {} },
  name: "replay citation stub",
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
      rawHash: `hash-of-parser-${parserVersion}`,
      parserVersion,
      fulltext: text,
      documentAst: EMPTY_AST,
    }),
  }),
});

type Fixture = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  sourceLease: CaseLawSourceIngestionLease;
};

const storeDecision = async (): Promise<Fixture> => {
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
    caseNumber: "C-9/26",
    court: "Court of Justice",
    country: "EU",
    language: "en",
    sourceRawS3Key: "case-law/raw/legacy/placeholder",
    sourceRawContentType: "application/xhtml+xml",
    sourceHash: "hash-before-any-replay",
    metadata: { celex: "62026CJ0009" },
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
  }: {
    adapter: SourceAdapter;
    apply: boolean;
    citationLossPolicy?: ReplayCitationLossPolicy;
  },
): Promise<ReplayRun> => {
  const rows: ReplayRowReport[] = [];
  const ran = await replayCaseLawSource({
    adapter,
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    readStoredRaw: async () =>
      await Promise.resolve(new TextEncoder().encode(STORED_PAYLOAD)),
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
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, id));
  return row;
};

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
  expect(await storedDecision(fixture.id)).toEqual({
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
  expect(await storedDecision(fixture.id)).toEqual({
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
