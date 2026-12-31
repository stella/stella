import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  SourceAdapter,
  StoredRawReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { RTF_RESIDUE_RULE_ID } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { czUsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-us";
import {
  CASE_LAW_REPLAY_SCOPE,
  countReplayability,
  REPLAY_LISTED_PROBLEMS_PER_OUTCOME,
  REPLAY_REJECTION_POLICY,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
  replayResultLine,
  selectReplayPage,
  selectScopeEnd,
} from "@/api/handlers/case-law/ingestion/replay";
import type {
  CaseLawReplayScope,
  ReplayRowReport,
  ReplayVisitBound,
} from "@/api/handlers/case-law/ingestion/replay";
import {
  replayFailure,
  ReplayStageError,
} from "@/api/handlers/case-law/ingestion/replay-failure";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  presentTextField,
  splitStoredDecisionTextMetadata,
  storeDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { zstdCompress } from "@/api/lib/compression";
import { pgTimestampCursorBoundary } from "@/api/lib/db-pagination";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { encodePack } from "@/api/lib/legal-search/corpus-pack";
import {
  RAW_SOURCE_FAMILY,
  sourceBinaryRef,
} from "@/api/lib/legal-search/raw-source-storage";
import { CASE_LAW_CONFORMANCE_FIXTURES } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { storeIngestedProjection } from "@/api/tests/helpers/case-law-ingested-row";
import { buildCaseLawFixture } from "@/api/tests/helpers/case-law-parity";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// The walk's boundary is the thing under test. Postgres stores `timestamptz`
// at microsecond precision and a JS `Date` carries milliseconds, so a cursor
// that leaves the database as a `Date` compares against a truncated value:
// an ascending keyset then re-admits every row inside the boundary's
// millisecond, and the walk never terminates. Every row below is written
// inside ONE millisecond, differing only in its sub-millisecond digits, so
// nothing but exact precision can page through them.

// Relations are wired in because the pipeline's own reads use the relational
// query API; without them `tx.query` is undefined and the apply path below
// would fail for a reason that has nothing to do with replaying.
const connect = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
  });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;

const scopedDb: ScopedDb = async (callback) =>
  await transactionScopedDb(db)(callback);

/** A preflight for a run over the whole scope from its start. */
const WHOLE_RUN = { after: null, bound: { type: "all" } } as const;

/** Same millisecond for every row; only the last three digits differ. */
const SHARED_MILLISECOND = "2026-03-01 12:00:00.000";

const microsecondTimestamp = (sub: number): string =>
  `${SHARED_MILLISECOND}${String(sub).padStart(3, "0")}+00`;

type InsertDecisionOptions = {
  sourceId: SafeId<"caseLawSource">;
  id: SafeId<"caseLawDecision">;
  /** Sub-millisecond digits, 0-999. */
  sub: number;
  caseNumber: string;
  court?: string | undefined;
  storedRaw: boolean;
  sourceHash: string;
  /** The publisher document the row is keyed by, where it has one. */
  sourceDocumentId?: string | undefined;
};

/**
 * Written through raw SQL because a Drizzle insert would carry `created_at`
 * as a JS `Date` and lose exactly the precision under test.
 */
const insertDecision = async ({
  sourceId,
  id,
  sub,
  caseNumber,
  court = "Court of Justice",
  storedRaw,
  sourceHash,
  sourceDocumentId,
}: InsertDecisionOptions): Promise<void> => {
  // `document_ast` is the empty AST rather than SQL NULL, which is what an
  // ingest writes for a source whose parser produced no structure. A null
  // there is a different stored payload, and the replay would rightly call
  // it a change. The metadata carries the text-field markers an ingest
  // stores for the fields these stubs state as not published.
  const metadata = storeDecisionTextFields({
    metadata: { celex: `celex-${caseNumber}` },
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  });
  await db.execute(sql`
    insert into case_law_decisions
      (id, source_id, case_number, court, country, language,
       source_document_id,
       source_raw_s3_key, source_raw_content_type, source_hash,
       document_ast, metadata, created_at)
    values (
      ${id}, ${sourceId}, ${caseNumber}, ${court}, 'EU', 'en',
      ${sourceDocumentId ?? null},
      ${storedRaw ? `case-law/raw/${sourceId}/${id}` : null},
      ${storedRaw ? "application/xhtml+xml" : null},
      ${sourceHash},
      '{}'::jsonb,
      ${JSON.stringify(metadata)}::text::jsonb,
      ${microsecondTimestamp(sub)}::timestamptz
    )`);
  // And what the write stores beside them for what these stubs state.
  await storeIngestedProjection({
    id,
    result: plainTextIngestionResult({
      caseNumber,
      court,
      country: "EU",
      language: "en",
      metadata: { celex: `celex-${caseNumber}` },
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      rawHash: sourceHash,
      documentAst: EMPTY_AST,
      fulltext: "",
    }),
    scopedDb,
    sourceId,
  });
};

const createSource = async (): Promise<SafeId<"caseLawSource">> => {
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `replay-${sourceId}`,
    name: "replay walk fixture",
  });
  return sourceId;
};

/** Bound the walk so a boundary that re-serves its own row fails loudly. */
const WALK_STEP_BUDGET = 200;

const walkIds = async (
  sourceId: SafeId<"caseLawSource">,
  pageSize: number,
): Promise<SafeId<"caseLawDecision">[]> => {
  const seen: SafeId<"caseLawDecision">[] = [];
  const until = await selectScopeEnd({
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
  });
  if (until === null) {
    return seen;
  }
  let after: SafeId<"caseLawDecision"> | null = null;
  for (let step = 0; step < WALK_STEP_BUDGET; step += 1) {
    const page = await selectReplayPage({
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      after,
      until,
      limit: pageSize,
    });
    if (page.length === 0) {
      return seen;
    }
    for (const row of page) {
      seen.push(row.id);
      after = row.id;
    }
  }
  throw new Error(
    `Walk did not terminate within ${WALK_STEP_BUDGET} pages: the boundary re-served its own rows`,
  );
};

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
}, propertyTestTimeout(120_000));

afterAll(async () => {
  await client.close();
});

describe("replay walk boundary", () => {
  test(
    "every stored decision is served exactly once, at any page size",
    async () => {
      await assertProperty(
        "every stored decision is served exactly once, at any page size",
        fc.property(
          fc.uniqueArray(fc.integer({ min: 0, max: 999 }), {
            minLength: 2,
            maxLength: 6,
          }),
          fc.integer({ min: 1, max: 3 }),
          async (subMicroseconds, pageSize) => {
            const sourceId = await createSource();
            const inserted = await Promise.all(
              subMicroseconds.map(async (sub, index) => {
                const id = createSafeId<"caseLawDecision">();
                await insertDecision({
                  sourceId,
                  id,
                  sub,
                  caseNumber: `C-${index}/26`,
                  storedRaw: true,
                  sourceHash: `hash-${index}`,
                });
                return { id, sub };
              }),
            );

            const seen = await walkIds(sourceId, pageSize);

            // Each row exactly once...
            expect(seen).toHaveLength(inserted.length);
            expect(new Set(seen).size).toBe(inserted.length);
            // ...in the order the keyset claims: ascending sub-millisecond
            // timestamp, id breaking a tie that cannot occur here.
            expect(seen).toEqual(
              [...inserted]
                .toSorted((left, right) => left.sub - right.sub)
                .map(({ id }) => id),
            );
          },
        ),
        { numRuns: 12 },
      );
    },
    propertyTestTimeout(60_000),
  );

  test("a millisecond-truncated boundary re-serves the row it stopped on", async () => {
    const sourceId = await createSource();
    const ids = await Promise.all(
      [1, 2, 3].map(async (sub) => {
        const id = createSafeId<"caseLawDecision">();
        await insertDecision({
          sourceId,
          id,
          sub,
          caseNumber: `C-${sub}/26`,
          storedRaw: true,
          sourceHash: `hash-${sub}`,
        });
        return id;
      }),
    );
    const boundaryId = ids[0];
    if (boundaryId === undefined) {
      throw new TypeError("Expected a boundary row");
    }

    const scopeEnd = await selectScopeEnd({
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    });
    if (scopeEnd === null) {
      throw new TypeError("Expected the scope to hold replayable rows");
    }

    // The shape the walk uses: the boundary never leaves the database.
    const exact = await selectReplayPage({
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      after: boundaryId,
      until: scopeEnd,
      limit: 10,
    });
    expect(exact.map((row) => row.id)).not.toContain(boundaryId);
    expect(exact).toHaveLength(2);

    // The shape it must not use. `created_at` is read into a JS `Date`,
    // which drops the sub-millisecond digits; casting the truncated value
    // back to `timestamptz` cannot restore them, so the boundary row is
    // strictly greater than its own cursor and comes back forever.
    const [stored] = await db
      .select({ createdAt: caseLawDecisions.createdAt })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, boundaryId));
    const truncatedBoundary =
      stored?.createdAt.toISOString() ?? panic("boundary row missing");

    const truncated = await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        sql`${caseLawDecisions.sourceId} = ${sourceId} and (${caseLawDecisions.createdAt}, ${caseLawDecisions.id}) > (${pgTimestampCursorBoundary({ type: "pgTimestampCursor", value: truncatedBoundary, precision: "milliseconds" })}, ${boundaryId})`,
      );
    expect(truncated.map((row) => row.id)).toContain(boundaryId);
    expect(truncated).toHaveLength(3);
  });
});

const storedRawReader =
  (reads: string[]): StoredRawReader =>
  async (key) => {
    reads.push(key);
    return await Promise.resolve(
      new TextEncoder().encode("<html><body>stored</body></html>"),
    );
  };

/**
 * The stored metadata as a re-parse states it: without the text-field
 * markers, which a result carries as its `textFields` instead.
 */
const reparsedMetadata = (
  stored: Record<string, unknown>,
): Record<string, unknown> => splitStoredDecisionTextMetadata(stored).metadata;

type StubAdapterOptions = {
  reparse: NonNullable<SourceAdapter["reparseStoredRaw"]>;
};

/**
 * A replay stub that does not implement the re-parse seam.
 *
 * The refusal has to be checked against an adapter that lacks the seam, and
 * naming a real one dates the test: every enrolment gives another adapter the
 * seam, and the case then passes while testing nothing.
 */
const stubAdapterWithoutReparse = (): SourceAdapter => ({
  key: ADAPTER_KEYS.EU_ECJ,
  documentStage: "inline",
  observeDocumentStage: async ({ fetchPage }) => await fetchPage(),
  sourceFields: { status: "declared", fields: {}, listSourceFields: () => [] },
  sourceSurfaces: { surfaces: {} },
  name: "replay stub",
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
});

const stubAdapter = ({ reparse }: StubAdapterOptions): SourceAdapter => ({
  ...stubAdapterWithoutReparse(),
  reparseStoredRaw: reparse,
});

describe("replay of a source", () => {
  test("stored document replay confines detached reads to standalone objects named by the envelope", async () => {
    const sourceId = await createSource();
    const id = createSafeId<"caseLawDecision">();
    const caseNumber = "C-objects/26";
    await insertDecision({
      sourceId,
      id,
      sub: 1,
      caseNumber,
      storedRaw: true,
      sourceHash: "stored-metadata-hash",
    });
    await db
      .update(caseLawDecisions)
      .set({
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      })
      .where(eq(caseLawDecisions.id, id));
    const envelopeKey = `case-law/raw/${sourceId}/${id}`;
    const document = new TextEncoder().encode("stored document text");
    const reference = sourceBinaryRef({
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId,
      documentId: id,
      bytes: document,
      contentType: "application/pdf",
    });
    const undeclared = sourceBinaryRef({
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId,
      documentId: id,
      bytes: new TextEncoder().encode("unlisted document text"),
      contentType: reference.contentType,
    });
    const pack = await encodePack({
      jurisdiction: "EU",
      members: [
        {
          kind: "raw",
          documentId: id,
          contentHash: reference.sha256,
          bytes: zstdCompress(document),
        },
      ],
    });
    const packed = {
      ...reference,
      location: formatCorpusLocation(
        (pack.entries.at(0) ?? expect.unreachable()).location,
      ),
    };
    const envelope = new TextEncoder().encode(
      encodeSourceRawEnvelope(
        { listing: JSON.stringify({ caseNumber }) },
        { "document-pdf": reference, packed },
      ),
    );
    const objects = new Map([
      [envelopeKey, envelope],
      [reference.location, document],
      [undeclared.location, document],
      [packed.location, document],
    ]);
    const reads: string[] = [];
    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: async (stored) => {
          if (stored.readObject === undefined) {
            return {
              type: "rejected",
              rejection: "incomplete-metadata",
              detail: "The driver supplied no stored-object reader",
            };
          }
          const documentRef = decodeSourceRawEnvelopeObjects(
            new TextDecoder().decode(stored.raw),
          )["document-pdf"];
          if (documentRef === undefined) {
            return {
              type: "rejected",
              rejection: "incomplete-metadata",
              detail: "The stored envelope did not name its document",
            };
          }
          expect((await stored.readObject(undeclared.location)).isErr()).toBe(
            true,
          );
          expect((await stored.readObject(packed.location)).isErr()).toBe(true);
          const read = await stored.readObject(documentRef.location);
          if (Result.isError(read) || read.value === null) {
            return {
              type: "rejected",
              rejection: "incomplete-metadata",
              detail:
                "The configured reader did not return the stored document",
            };
          }
          return {
            type: "parsed",
            result: plainTextIngestionResult({
              caseNumber: stored.caseNumber,
              court: stored.court,
              country: "EU",
              language: stored.language,
              metadata: reparsedMetadata(stored.metadata),
              textFields: absentDecisionTextFields(
                TEXT_ABSENCE_REASON.NOT_PUBLISHED,
              ),
              rawHash: "stored-metadata-hash",
              documentAst: EMPTY_AST,
              fulltext: new TextDecoder().decode(read.value),
            }),
          };
        },
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: async (key) => {
        reads.push(key);
        return await Promise.resolve(objects.get(key) ?? null);
      },
      sourceLease: null,
      bound: { type: "at-most", limit: 1 },
      pageSize: 1,
    });
    if (ran.type !== "ran") {
      throw new TypeError("Expected the stored-document adapter to run");
    }
    expect(reads).toEqual([envelopeKey, reference.location]);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
    expect(ran.report.haltReason).toBeNull();
    expect(
      await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: { fulltext: true },
      }),
    ).toEqual({ fulltext: null });
  });

  test("an adapter that cannot re-parse a stored payload is refused, not run", async () => {
    const sourceId = await createSource();
    for (const sub of [1, 2, 3]) {
      await insertDecision({
        sourceId,
        id: createSafeId<"caseLawDecision">(),
        sub,
        caseNumber: `C-${sub}/26`,
        storedRaw: true,
        sourceHash: `hash-${sub}`,
      });
    }

    const refusedReads: string[] = [];
    const withoutReparse = stubAdapterWithoutReparse();
    const refused = await replayCaseLawSource({
      fieldPreview: false,
      adapter: withoutReparse,
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader(refusedReads),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });

    expect(refused).toEqual({
      type: "unsupported",
      adapterKey: withoutReparse.key,
    });
    expect(refusedReads).toEqual([]);

    // The same rows, through an adapter that does implement the seam: the
    // refusal above was a refusal, not an empty source.
    const capableReads: string[] = [];
    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: () => ({
          type: "rejected",
          rejection: "no-document",
          detail: "stub",
        }),
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader(capableReads),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 2,
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ran.report.visited).toBe(3);
    expect(capableReads).toHaveLength(3);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(3);
    expect(ran.report.rejections["no-document"]).toBe(3);
  });

  test.each(["current", "superseded"] as const)(
    "a %s reserved input is checked before reading or parsing raw bytes",
    async (state) => {
      const sourceId = await createSource();
      const id = createSafeId<"caseLawDecision">();
      await insertDecision({
        sourceId,
        id,
        sub: 17,
        caseNumber: "C-17/26",
        storedRaw: true,
        sourceHash: "reserved-input",
      });
      const expectedRawS3Key = `case-law/raw/${sourceId}/${id}`;
      const selectedRawS3Key =
        state === "current"
          ? expectedRawS3Key
          : `${expectedRawS3Key}/new-generation`;
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: selectedRawS3Key })
        .where(eq(caseLawDecisions.id, id));
      const before = await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id));
      const reads: string[] = [];
      const parsed: string[] = [];
      const ran = await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter({
          reparse: (stored) => {
            parsed.push(stored.caseNumber);
            return {
              type: "rejected",
              rejection: "no-document",
              detail: "fixture",
            };
          },
        }),
        scopedDb,
        sourceId,
        scope: { type: "decision", decisionId: id },
        readStoredRaw: storedRawReader(reads),
        expectedRawS3Key,
        sourceLease: null,
        bound: { type: "at-most", limit: 1 },
        pageSize: 1,
      });
      if (ran.type !== "ran") {
        throw new TypeError("Expected the reserved-input replay to run");
      }
      const current = state === "current";
      expect(reads).toEqual(current ? [expectedRawS3Key] : []);
      expect(parsed).toEqual(current ? ["C-17/26"] : []);
      expect(ran.report.visited).toBe(current ? 1 : 0);
      expect(ran.report.resumeAfter).toBe(current ? id : null);
      expect(ran.report.failure?.code ?? null).toBe(
        current ? null : "writer-retryable",
      );
      expect(ran.report.haltReason).toBe(
        current
          ? null
          : "C-17/26 (en) could not be replayed: The replay input changed after reservation",
      );
      expect(
        await db
          .select()
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id)),
      ).toEqual(before);
    },
  );

  test("a payload read that fails halts the run without stepping over the row", async () => {
    const sourceId = await createSource();
    const ids: SafeId<"caseLawDecision">[] = [];
    for (const sub of [1, 2, 3]) {
      const id = createSafeId<"caseLawDecision">();
      ids.push(id);
      await insertDecision({
        sourceId,
        id,
        sub,
        caseNumber: `C-${sub}/26`,
        storedRaw: true,
        sourceHash: `hash-${sub}`,
      });
    }
    const [firstId, secondId] = ids;
    if (firstId === undefined || secondId === undefined) {
      throw new TypeError("Expected three fixture rows");
    }

    const adapter = stubAdapter({
      reparse: () => ({
        type: "rejected",
        rejection: "no-document",
        detail: "stub",
      }),
    });
    const run = async (readStoredRaw: StoredRawReader) =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter,
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw,
        sourceLease: null,
        bound: { type: "at-most", limit: 10 },
        pageSize: 10,
      });

    // A transport failure on the second row: it says nothing about that
    // decision, so it must not be recorded against it and the resume cursor
    // must stay behind it.
    const failing = await run(async (key) =>
      key.endsWith(secondId)
        ? Promise.reject(new Error("connection reset"))
        : await Promise.resolve(new TextEncoder().encode("<html></html>")),
    );
    if (failing.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(failing.report.visited).toBe(1);
    expect(failing.report.resumeAfter).toBe(firstId);
    expect(failing.report.haltReason).toContain("C-2/26");
    expect(failing.report.haltReason).toContain("connection reset");
    expect(failing.report.outcomes[REPLAY_ROW_OUTCOME.MISSING_PAYLOAD]).toBe(0);

    // A store that confirms it holds no such object is the opposite: a fact
    // about the row, recorded as one, and the walk carries on past it.
    const absent = await run(async () => await Promise.resolve(null));
    if (absent.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(absent.report.visited).toBe(3);
    expect(absent.report.outcomes[REPLAY_ROW_OUTCOME.MISSING_PAYLOAD]).toBe(3);
    expect(absent.report.haltReason).toBeNull();
  });

  test.each(["read", "adapter"] as const)(
    "operator %s diagnostics retain nested stage causes while failure metadata stays closed",
    async (stage) => {
      const sourceId = await createSource();
      const id = createSafeId<"caseLawDecision">();
      await insertDecision({
        sourceId,
        id,
        sub: 1,
        caseNumber: "C-1/26",
        storedRaw: true,
        sourceHash: "fixture-diagnostic-source-hash",
      });
      const classified = replayFailure(
        stage === "read" ? "stored-raw-read" : "adapter-exception",
      );
      const message = `fixture underlying ${stage} failure`;
      const nested = new ReplayStageError({
        message: "fixture nested stage wrapper",
        failure: classified,
        cause: new ReplayStageError({
          message: "fixture inner stage wrapper",
          failure: classified,
          cause: new Error(message),
        }),
      });
      const ran = await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter({
          reparse: () => {
            if (stage === "adapter") {
              throw nested;
            }
            return {
              type: "rejected",
              rejection: "no-document",
              detail: "fixture",
            };
          },
        }),
        scopedDb,
        sourceId,
        scope: { type: "decision", decisionId: id },
        readStoredRaw: async () => {
          if (stage === "read") {
            throw nested;
          }
          return new TextEncoder().encode("<html></html>");
        },
        sourceLease: null,
        bound: { type: "at-most", limit: 1 },
        pageSize: 1,
      });
      if (ran.type !== "ran") {
        throw new TypeError("Expected the capable adapter to run");
      }
      // A read that did not confirm absence says nothing about the row and
      // stops the run; the adapter's failure is the row's, recorded on it.
      const reported =
        stage === "read" ? ran.report.failure : ran.report.rowFailure;
      if (stage === "read") {
        expect(ran.report.haltReason).toBe(
          `C-1/26 (en) could not be replayed: ${message}`,
        );
        expect(ran.report.rowFailure).toBeUndefined();
      } else {
        expect(ran.report.haltReason).toBeNull();
        expect(ran.report.failure).toBeUndefined();
        expect(ran.report.problems).toEqual([
          expect.objectContaining({
            id,
            outcome: REPLAY_ROW_OUTCOME.FAILED,
            failure: classified,
            detail: message,
          }),
        ]);
      }
      expect(reported).toEqual(classified);
      expect(Object.keys(reported ?? {}).toSorted()).toEqual([
        "code",
        "messageClass",
        "scope",
      ]);
    },
  );

  test("a resume boundary from another source is refused, not silently empty", async () => {
    const sourceId = await createSource();
    const otherSourceId = await createSource();
    await insertDecision({
      sourceId,
      id: createSafeId<"caseLawDecision">(),
      sub: 1,
      caseNumber: "C-1/26",
      storedRaw: true,
      sourceHash: "hash-1",
    });
    const foreignId = createSafeId<"caseLawDecision">();
    await insertDecision({
      sourceId: otherSourceId,
      id: foreignId,
      sub: 2,
      caseNumber: "C-2/26",
      storedRaw: true,
      sourceHash: "hash-2",
    });

    const reads: string[] = [];
    const adapter = stubAdapter({
      reparse: () => ({
        type: "rejected",
        rejection: "no-document",
        detail: "stub",
      }),
    });
    const resume = async (after: SafeId<"caseLawDecision">) =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter,
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: storedRawReader(reads),
        sourceLease: null,
        bound: { type: "at-most", limit: 10 },
        pageSize: 10,
        after,
      });

    // Positioned by a row of another source, the keyset would silently skip
    // whatever sorts before that row; unknown ids make the comparison null
    // and return nothing at all. Both read as "no work to do".
    expect(await resume(foreignId)).toEqual({
      type: "unknown-boundary",
      after: foreignId,
    });
    const unknownId = createSafeId<"caseLawDecision">();
    expect(await resume(unknownId)).toEqual({
      type: "unknown-boundary",
      after: unknownId,
    });
    expect(reads).toEqual([]);
  });

  test("a court scope selects, counts, and resumes inside that court only", async () => {
    const sourceId = await createSource();
    const matchingId = createSafeId<"caseLawDecision">();
    const matchingWithoutRawId = createSafeId<"caseLawDecision">();
    const otherCourtId = createSafeId<"caseLawDecision">();
    const court = "Nejvyšší správní soud";
    await insertDecision({
      sourceId,
      id: matchingId,
      sub: 11,
      caseNumber: "4 As 3/2008",
      court,
      storedRaw: true,
      sourceHash: "nss-stored",
    });
    await insertDecision({
      sourceId,
      id: matchingWithoutRawId,
      sub: 12,
      caseNumber: "5 As 4/2009",
      court,
      storedRaw: false,
      sourceHash: "nss-refetch",
    });
    await insertDecision({
      sourceId,
      id: otherCourtId,
      sub: 13,
      caseNumber: "30 Cdo 1/2010",
      court: "Nejvyšší soud",
      storedRaw: true,
      sourceHash: "ns-stored",
    });
    const scope = {
      type: "court",
      court,
    } as const satisfies CaseLawReplayScope;

    const courtEnd = await selectScopeEnd({ scopedDb, sourceId, scope });
    if (courtEnd === null) {
      throw new TypeError("Expected the court scope to hold a replayable row");
    }
    const selected = await selectReplayPage({
      scopedDb,
      sourceId,
      scope,
      after: null,
      until: courtEnd,
      limit: 10,
    });
    expect(selected.map(({ id }) => id)).toEqual([matchingId]);
    expect(
      await countReplayability({ ...WHOLE_RUN, scopedDb, sourceId, scope }),
    ).toEqual({
      type: "split",
      storedLocally: 1,
      // The court's payload-less row comes after its last stored row, so no
      // walk of this scope steps over it.
      needsRefetch: 0,
      storedAtLeast: false,
      refetchAtLeast: false,
    });

    const reads: string[] = [];
    const adapter = stubAdapter({
      reparse: () => ({
        type: "rejected",
        rejection: "no-document",
        detail: "stub",
      }),
    });
    const outsideBoundary = await replayCaseLawSource({
      fieldPreview: false,
      adapter,
      scopedDb,
      sourceId,
      scope,
      readStoredRaw: storedRawReader(reads),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
      after: otherCourtId,
    });
    expect(outsideBoundary).toEqual({
      type: "unknown-boundary",
      after: otherCourtId,
    });
    expect(reads).toEqual([]);

    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter,
      scopedDb,
      sourceId,
      scope,
      readStoredRaw: storedRawReader(reads),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });
    if (ran.type !== "ran") {
      throw new TypeError("Expected the court-scoped adapter to run");
    }
    expect(ran.report.visited).toBe(1);
    expect(ran.report.resumeAfter).toBe(matchingId);
    expect(reads).toHaveLength(1);
  });

  test("a parser-version scope selects only the decisions that version wrote", async () => {
    const sourceId = await createSource();
    const writtenId = createSafeId<"caseLawDecision">();
    const earlierId = createSafeId<"caseLawDecision">();
    const laterId = createSafeId<"caseLawDecision">();
    for (const [index, id] of [writtenId, earlierId, laterId].entries()) {
      await insertDecision({
        sourceId,
        id,
        sub: 21 + index,
        caseNumber: `III. ÚS ${String(index + 1)}/2026`,
        storedRaw: true,
        sourceHash: `version-${String(index)}`,
      });
    }
    for (const [id, version] of [
      [writtenId, 12],
      [earlierId, 11],
      [laterId, 13],
    ] as const) {
      await db
        .update(caseLawDecisions)
        .set({ parserVersion: version })
        .where(eq(caseLawDecisions.id, id));
    }
    const scope = {
      type: "parser-version",
      parserVersion: 12,
    } as const satisfies CaseLawReplayScope;

    const end = await selectScopeEnd({ scopedDb, sourceId, scope });
    if (end === null) {
      throw new TypeError("Expected the version scope to hold a row");
    }
    const selected = await selectReplayPage({
      scopedDb,
      sourceId,
      scope,
      after: null,
      until: end,
      limit: 10,
    });
    expect(selected.map(({ id }) => id)).toEqual([writtenId]);
    expect(
      await countReplayability({ ...WHOLE_RUN, scopedDb, sourceId, scope }),
    ).toEqual({
      type: "split",
      storedLocally: 1,
      needsRefetch: 0,
      storedAtLeast: false,
      refetchAtLeast: false,
    });
  });

  test("a preflight counts only the stretch its run walks", async () => {
    const sourceId = await createSource();
    // Stored, missing, stored, missing, stored, missing: in walk order.
    const ids = Array.from({ length: 6 }, () =>
      createSafeId<"caseLawDecision">(),
    );
    for (const [index, id] of ids.entries()) {
      await insertDecision({
        sourceId,
        id,
        sub: index + 1,
        caseNumber: `C-${index + 1}/26`,
        storedRaw: index % 2 === 0,
        sourceHash: `stretch-${index}`,
      });
    }
    const scope = CASE_LAW_REPLAY_SCOPE.SOURCE;
    const preflight = async (
      after: SafeId<"caseLawDecision"> | null,
      bound: ReplayVisitBound,
    ) => await countReplayability({ scopedDb, sourceId, scope, after, bound });

    const exact = (storedLocally: number, needsRefetch: number) =>
      ({
        type: "split",
        storedLocally,
        needsRefetch,
        storedAtLeast: false,
        refetchAtLeast: false,
      }) as const;

    // Two rows walked end on the third row: one missing row lies before it.
    expect(await preflight(null, { type: "at-most", limit: 2 })).toEqual(
      exact(2, 1),
    );
    // A walk that runs out of rows ends on its last stored row: the missing
    // row after it is never read.
    expect(await preflight(null, { type: "at-most", limit: 5 })).toEqual(
      exact(3, 2),
    );
    // A resumed run counts from where it resumes.
    const [, second] = ids;
    expect(
      await preflight(second ?? null, { type: "at-most", limit: 1 }),
    ).toEqual(exact(1, 0));
    // A boundary of no row in the scope is refused, as the run refuses it.
    const stranger = createSafeId<"caseLawDecision">();
    expect(await preflight(stranger, { type: "all" })).toEqual({
      type: "unknown-boundary" as const,
      after: stranger,
    });
    // And the walk visits exactly the rows the preflight counted.
    const until = await selectScopeEnd({ scopedDb, sourceId, scope });
    const walked = await selectReplayPage({
      scopedDb,
      sourceId,
      scope,
      after: null,
      until: until ?? panic("Expected a replayable row"),
      limit: 2,
    });
    expect(walked.map(({ id }) => id)).toEqual(
      ids.filter((_, index) => index % 2 === 0).slice(0, 2),
    );
  });

  test("a dry run classifies each row by its re-parsed hash and writes nothing", async () => {
    const sourceId = await createSource();
    const unchangedId = createSafeId<"caseLawDecision">();
    const changedId = createSafeId<"caseLawDecision">();
    await insertDecision({
      sourceId,
      id: unchangedId,
      sub: 1,
      caseNumber: "C-1/26",
      storedRaw: true,
      sourceHash: "stored-hash-1",
    });
    await insertDecision({
      sourceId,
      id: changedId,
      sub: 2,
      caseNumber: "C-2/26",
      storedRaw: true,
      sourceHash: "stored-hash-2",
    });

    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        // The first row re-parses to what is stored (the fixed point a
        // re-run converges to); the second to something new.
        reparse: (stored) => ({
          type: "parsed",
          result: plainTextIngestionResult({
            caseNumber: stored.caseNumber,
            court: stored.court,
            country: "EU",
            language: stored.language,
            metadata: reparsedMetadata(stored.metadata),
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash:
              stored.caseNumber === "C-1/26" ? "stored-hash-1" : "new-hash-2",
            documentAst: EMPTY_AST,
          }),
        }),
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(1);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.APPLIED]).toBe(0);
    expect(ran.report.resumeAfter).toBe(changedId);

    const rows = await db
      .select({
        id: caseLawDecisions.id,
        sourceHash: caseLawDecisions.sourceHash,
        fulltext: caseLawDecisions.fulltext,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    expect(rows.map(({ sourceHash }) => String(sourceHash)).toSorted()).toEqual(
      ["stored-hash-1", "stored-hash-2"],
    );
    expect(rows.every(({ fulltext }) => fulltext === null)).toBe(true);
  });

  test("a reparse cannot redirect a replay to another decision identity", async () => {
    const sourceId = await createSource();
    const id = createSafeId<"caseLawDecision">();
    await insertDecision({
      sourceId,
      id,
      sub: 41,
      caseNumber: "C-41/26",
      storedRaw: true,
      sourceHash: "stored-hash-41",
    });

    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: (stored) => ({
          type: "parsed",
          result: plainTextIngestionResult({
            caseNumber: "C-42/26",
            court: stored.court,
            country: "EU",
            language: stored.language,
            metadata: reparsedMetadata(stored.metadata),
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash: "new-hash-41",
            documentAst: EMPTY_AST,
          }),
        }),
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ran.report.rejections["identity-mismatch"]).toBe(1);
    expect(ran.report.problems).toEqual([
      expect.objectContaining({ id, outcome: REPLAY_ROW_OUTCOME.REJECTED }),
    ]);
  });

  test("a pending corpus mirror is reported as work even when content matches", async () => {
    const sourceId = await createSource();
    const id = createSafeId<"caseLawDecision">();
    await insertDecision({
      sourceId,
      id,
      sub: 42,
      caseNumber: "C-42/26",
      storedRaw: true,
      sourceHash: "stored-hash-42",
    });
    await db
      .update(caseLawDecisions)
      .set({ corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING })
      .where(eq(caseLawDecisions.id, id));

    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: (stored) => ({
          type: "parsed",
          result: plainTextIngestionResult({
            caseNumber: stored.caseNumber,
            court: stored.court,
            country: "EU",
            language: stored.language,
            metadata: reparsedMetadata(stored.metadata),
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash: "stored-hash-42",
            documentAst: EMPTY_AST,
          }),
        }),
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(0);
  });

  test("a current-stamped pending corpus mirror remains work in the reserved decision scope", async () => {
    const sourceId = await createSource();
    const id = createSafeId<"caseLawDecision">();
    await insertDecision({
      sourceId,
      id,
      sub: 42,
      caseNumber: "C-42/26",
      storedRaw: true,
      sourceHash: "stored-hash-42",
    });
    await db
      .update(caseLawDecisions)
      .set({
        corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
        parserVersion: 4,
      })
      .where(eq(caseLawDecisions.id, id));

    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: (stored) => ({
          type: "parsed",
          result: plainTextIngestionResult({
            caseNumber: stored.caseNumber,
            court: stored.court,
            country: "EU",
            language: stored.language,
            metadata: reparsedMetadata(stored.metadata),
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash: "stored-hash-42",
            documentAst: EMPTY_AST,
            parserVersion: 4,
          }),
        }),
      }),
      scopedDb,
      sourceId,
      scope: { type: "decision", decisionId: id },
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "at-most", limit: 10 },
      pageSize: 10,
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(1);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.UNCHANGED]).toBe(0);
  });

  test("every skipped row is listed or counted, and the listing stays bounded", async () => {
    const sourceId = await createSource();
    const inserted = await Promise.all(
      Array.from({ length: 55 }, async (_, index) => {
        const id = createSafeId<"caseLawDecision">();
        await insertDecision({
          sourceId,
          id,
          sub: 100 + index,
          caseNumber: `C-${100 + index}/26`,
          storedRaw: true,
          sourceHash: `stored-hash-${100 + index}`,
        });
        return id;
      }),
    );

    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: () => ({
          type: "rejected",
          rejection: "no-document",
          detail: "fixture rejection",
        }),
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "at-most", limit: inserted.length },
      pageSize: 13,
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    // The count is exact and every problem row is accounted for, but the
    // listing is capped: a run over a whole source holds this report in
    // memory until it ends.
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(
      inserted.length,
    );
    expect(ran.report.problems).toHaveLength(
      REPLAY_LISTED_PROBLEMS_PER_OUTCOME,
    );
    expect(ran.report.problems.length + ran.report.omittedProblems).toBe(
      inserted.length,
    );
    const listed = new Set(ran.report.problems.map(({ id }) => id));
    expect(listed.size).toBe(REPLAY_LISTED_PROBLEMS_PER_OUTCOME);
    expect(inserted.filter((id) => listed.has(id))).toHaveLength(listed.size);
    expect(ran.report.resumeAfter).not.toBeNull();
  });

  test("the row sink receives every visited row, past the listing cap, in walk order", async () => {
    const sourceId = await createSource();
    const rowCount = 45;
    for (let index = 0; index < rowCount; index += 1) {
      await insertDecision({
        sourceId,
        id: createSafeId<"caseLawDecision">(),
        sub: 300 + index,
        caseNumber: `C-${300 + index}/26`,
        storedRaw: true,
        sourceHash: `stored-hash-${300 + index}`,
      });
    }
    // Every third docket re-parses to a new document; the rest are rejected,
    // which is more rejections than the report lists.
    const reparsesToDocument = (caseNumber: string): boolean =>
      Number.parseInt(caseNumber.slice(2), 10) % 3 === 0;

    const recorded: ReplayRowReport[] = [];
    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: (stored) =>
          reparsesToDocument(stored.caseNumber)
            ? {
                type: "parsed",
                result: plainTextIngestionResult({
                  caseNumber: stored.caseNumber,
                  court: stored.court,
                  country: "EU",
                  language: stored.language,
                  metadata: reparsedMetadata(stored.metadata),
                  textFields: absentDecisionTextFields(
                    TEXT_ABSENCE_REASON.NOT_PUBLISHED,
                  ),
                  rawHash: `new-${stored.caseNumber}`,
                  documentAst: EMPTY_AST,
                }),
              }
            : {
                type: "rejected",
                rejection: "no-document",
                detail: "fixture rejection",
              },
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "all" },
      pageSize: 7,
      recordRow: async (row) => {
        recorded.push(row);
        await Promise.resolve();
      },
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(recorded.map(({ id }) => id)).toEqual(await walkIds(sourceId, 7));
    expect(recorded).toHaveLength(ran.report.visited);

    const rejected = recorded.filter(
      ({ outcome }) => outcome === REPLAY_ROW_OUTCOME.REJECTED,
    );
    expect(rejected).toHaveLength(30);
    expect(rejected).toHaveLength(
      ran.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED],
    );
    expect(ran.report.problems.length).toBeLessThan(rejected.length);
    for (const row of recorded) {
      if (reparsesToDocument(row.caseNumber)) {
        expect(row.outcome).toBe(REPLAY_ROW_OUTCOME.WOULD_APPLY);
        expect(row.rejection).toBeUndefined();
      } else {
        expect(row).toMatchObject({
          outcome: REPLAY_ROW_OUTCOME.REJECTED,
          rejection: "no-document",
          detail: "fixture rejection",
        });
      }
    }
  });

  test("a row whose text layer the text rules refuse is recorded, and the walk goes on past it", async () => {
    const sourceId = await createSource();
    const rows = [61, 62, 63].map((n) => ({
      id: createSafeId<"caseLawDecision">(),
      sub: n,
      caseNumber: `C-${n}/26`,
      sourceDocumentId: `https://publisher.example/decisions/${n}`,
    }));
    for (const row of rows) {
      await insertDecision({
        sourceId,
        ...row,
        storedRaw: true,
        sourceHash: `stored-hash-${row.sub}`,
      });
    }
    const [first, refused, last] = rows;
    if (first === undefined || refused === undefined || last === undefined) {
      throw new TypeError("Expected three fixture rows");
    }

    const recorded: ReplayRowReport[] = [];
    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        // The middle row's stored document yields a text layer carrying a
        // control character. The adapter quarantines it under a placeholder
        // docket and vouches for the stored one, as a source keyed by its
        // publisher document does; the refusal surfaces where the write
        // reads the observation.
        reparse: (stored) => {
          const result = plainTextIngestionResult({
            caseNumber: stored.caseNumber,
            court: stored.court,
            country: "EU",
            language: stored.language,
            ...(stored.sourceDocumentId === null
              ? {}
              : { sourceDocumentId: stored.sourceDocumentId }),
            metadata: reparsedMetadata(stored.metadata),
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash: `new-${stored.caseNumber}`,
            documentAst: EMPTY_AST,
            fulltext:
              stored.caseNumber === refused.caseNumber
                ? "Rozhodnut\u0001 \u0002 from an encoded text layer"
                : "",
          });
          return {
            type: "parsed",
            result,
            ...(result.caseNumber === stored.caseNumber
              ? {}
              : { legacyCaseNumber: stored.caseNumber }),
          };
        },
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "all" },
      pageSize: 10,
      // Withdrawal is asked for: the refusal must still keep the document.
      rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
      recordRow: async (row) => {
        recorded.push(row);
        await Promise.resolve();
      },
    });

    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ran.report.haltReason).toBeNull();
    expect(ran.report.visited).toBe(3);
    expect(ran.report.resumeAfter).toBe(last.id);
    expect(recorded.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(2);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(1);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]).toBe(0);
    expect(ran.report.rejections["no-document"]).toBe(1);
    const refusal = recorded.find(({ id }) => id === refused.id);
    expect(refusal).toMatchObject({
      outcome: REPLAY_ROW_OUTCOME.REJECTED,
      rejection: "no-document",
      refusedTextRule: RTF_RESIDUE_RULE_ID,
      detail:
        "Plain text contains a control character from an encoded text layer",
    });
    if (refusal === undefined) {
      throw new TypeError("Expected the refused row to be recorded");
    }
    expect(JSON.parse(replayResultLine(refusal))).toMatchObject({
      id: refused.id,
      outcome: REPLAY_ROW_OUTCOME.REJECTED,
      rejection: "no-document",
      refusedTextRule: RTF_RESIDUE_RULE_ID,
    });
  });

  test("an adapter that throws a plain-text refusal has the row recorded, with or without a shared rule", async () => {
    const sourceId = await createSource();
    const rows = [81, 82, 83].map((n) => ({
      id: createSafeId<"caseLawDecision">(),
      sub: n,
      caseNumber: `C-${n}/26`,
    }));
    for (const row of rows) {
      await insertDecision({
        sourceId,
        ...row,
        storedRaw: true,
        sourceHash: `stored-hash-${row.sub}`,
      });
    }
    const [, refused, last] = rows;
    if (refused === undefined || last === undefined) {
      throw new TypeError("Expected three fixture rows");
    }
    const walkThrowing = async (reason: PlainTextError["reason"]) =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter({
          reparse: (stored) => {
            if (stored.caseNumber === refused.caseNumber) {
              throw new PlainTextError({
                message: `refused: ${reason}`,
                reason,
              });
            }
            return {
              type: "parsed",
              result: plainTextIngestionResult({
                caseNumber: stored.caseNumber,
                court: stored.court,
                country: "EU",
                language: stored.language,
                metadata: reparsedMetadata(stored.metadata),
                textFields: absentDecisionTextFields(
                  TEXT_ABSENCE_REASON.NOT_PUBLISHED,
                ),
                rawHash: `new-${stored.caseNumber}`,
                documentAst: EMPTY_AST,
              }),
            };
          },
        }),
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: storedRawReader([]),
        sourceLease: null,
        bound: { type: "all" },
        pageSize: 10,
      });

    const ruled = await walkThrowing("control-character");
    if (ruled.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ruled.report.haltReason).toBeNull();
    expect(ruled.report.resumeAfter).toBe(last.id);
    expect(ruled.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(2);
    expect(ruled.report.problems).toEqual([
      expect.objectContaining({
        id: refused.id,
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: "no-document",
        refusedTextRule: RTF_RESIDUE_RULE_ID,
      }),
    ]);

    // A refusal no shared text rule makes is still the row's: recorded as
    // its adapter failure, and the rows after it replay.
    const unruled = await walkThrowing("unsupported-metadata");
    if (unruled.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(unruled.report.haltReason).toBeNull();
    expect(unruled.report.visited).toBe(3);
    expect(unruled.report.resumeAfter).toBe(last.id);
    expect(unruled.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(2);
    expect(unruled.report.rowFailure?.code).toBe("adapter-exception");
    expect(unruled.report.problems).toEqual([
      expect.objectContaining({
        id: refused.id,
        outcome: REPLAY_ROW_OUTCOME.FAILED,
        failure: expect.objectContaining({ code: "adapter-exception" }),
        detail: "refused: unsupported-metadata",
      }),
    ]);
  });

  test("a row whose adapter throws unexpectedly is recorded as failed, and the rows after it replay", async () => {
    const sourceId = await createSource();
    const rows = [101, 102, 103].map((n) => ({
      id: createSafeId<"caseLawDecision">(),
      sub: n,
      caseNumber: `C-${n}/26`,
    }));
    for (const row of rows) {
      await insertDecision({
        sourceId,
        ...row,
        storedRaw: true,
        sourceHash: `stored-hash-${row.sub}`,
      });
    }
    const [, broken, last] = rows;
    if (broken === undefined || last === undefined) {
      throw new TypeError("Expected three fixture rows");
    }
    const recorded: ReplayRowReport[] = [];
    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: (stored) => {
          if (stored.caseNumber === broken.caseNumber) {
            throw new TypeError("payload has no judgment body");
          }
          return {
            type: "parsed",
            result: plainTextIngestionResult({
              caseNumber: stored.caseNumber,
              court: stored.court,
              country: "EU",
              language: stored.language,
              metadata: reparsedMetadata(stored.metadata),
              textFields: absentDecisionTextFields(
                TEXT_ABSENCE_REASON.NOT_PUBLISHED,
              ),
              rawHash: `new-${stored.caseNumber}`,
              documentAst: EMPTY_AST,
            }),
          };
        },
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "all" },
      pageSize: 10,
      recordRow: async (row) => {
        recorded.push(row);
        await Promise.resolve();
      },
    });
    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(ran.report.haltReason).toBeNull();
    expect(ran.report.failure).toBeUndefined();
    expect(ran.report.visited).toBe(3);
    expect(ran.report.resumeAfter).toBe(last.id);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(2);
    expect(ran.report.outcomes[REPLAY_ROW_OUTCOME.FAILED]).toBe(1);
    expect(ran.report.rowFailure).toEqual(replayFailure("adapter-exception"));
    expect(recorded.map(({ caseNumber }) => caseNumber)).toEqual(
      rows.map(({ caseNumber }) => caseNumber),
    );
    const failedReport = recorded.find(({ id }) => id === broken.id);
    if (failedReport === undefined) {
      throw new TypeError("Expected the failed row to be recorded");
    }
    expect(failedReport).toMatchObject({
      outcome: REPLAY_ROW_OUTCOME.FAILED,
      failure: replayFailure("adapter-exception"),
      detail: "payload has no judgment body",
    });
    expect(JSON.parse(replayResultLine(failedReport))).toMatchObject({
      outcome: "failed",
      failure: "adapter-exception",
    });
  });

  test("an adapter's read that got no answer stops the walk; a result that fails validation is the row's", async () => {
    const sourceId = await createSource();
    const rows = [111, 112, 113].map((n) => ({
      id: createSafeId<"caseLawDecision">(),
      sub: n,
      caseNumber: `C-${n}/26`,
    }));
    for (const row of rows) {
      await insertDecision({
        sourceId,
        ...row,
        storedRaw: true,
        sourceHash: `stored-hash-${row.sub}`,
      });
    }
    const [first, middle, last] = rows;
    if (first === undefined || middle === undefined || last === undefined) {
      throw new TypeError("Expected three fixture rows");
    }
    const walk = async (fault: "unanswered-read" | "invalid-result") =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter({
          reparse: (stored) => {
            const isMiddle = stored.caseNumber === middle.caseNumber;
            if (isMiddle && fault === "unanswered-read") {
              throw new StoredRawReadError({
                message: "document object read failed",
                key: "fixture/document",
                cause: new Error("service unavailable"),
                permanent: false,
              });
            }
            return {
              type: "parsed",
              result: plainTextIngestionResult({
                caseNumber: stored.caseNumber,
                // A printed court name the directory cannot place.
                court: isMiddle ? "No court this source knows" : stored.court,
                country: isMiddle ? "CZE" : "EU",
                language: stored.language,
                metadata: reparsedMetadata(stored.metadata),
                textFields: absentDecisionTextFields(
                  TEXT_ABSENCE_REASON.NOT_PUBLISHED,
                ),
                rawHash: `new-${stored.caseNumber}`,
                documentAst: EMPTY_AST,
              }),
            };
          },
        }),
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: storedRawReader([]),
        sourceLease: null,
        bound: { type: "all" },
        pageSize: 10,
      });

    // The store did not answer: nothing is known about the row, so the run
    // stops with the cursor behind it.
    const unanswered = await walk("unanswered-read");
    if (unanswered.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(unanswered.report.failure).toEqual(replayFailure("stored-raw-read"));
    expect(unanswered.report.haltReason).toContain(middle.caseNumber);
    expect(unanswered.report.resumeAfter).toBe(first.id);
    expect(unanswered.report.outcomes[REPLAY_ROW_OUTCOME.FAILED]).toBe(0);

    // A re-parsed result the writer cannot accept is the row's own failure.
    const invalid = await walk("invalid-result");
    if (invalid.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(invalid.report.haltReason).toBeNull();
    expect(invalid.report.resumeAfter).toBe(last.id);
    expect(invalid.report.outcomes[REPLAY_ROW_OUTCOME.WOULD_APPLY]).toBe(2);
    expect(invalid.report.problems).toEqual([
      expect.objectContaining({
        id: middle.id,
        outcome: REPLAY_ROW_OUTCOME.FAILED,
        failure: replayFailure("adapter-exception"),
        detail: expect.stringContaining("unknown-name"),
      }),
    ]);
  });

  test.each([
    {
      stage: "reparse",
      origin: { stage: "reparse", errorName: "TypeError" },
    },
    {
      stage: "validate",
      origin: { stage: "validate", errorName: "DecisionCourtIdentityError" },
    },
    {
      stage: "text",
      origin: {
        stage: "text",
        errorName: "PlainTextError",
        plainTextReason: "unsupported-metadata",
      },
    },
  ] as const)(
    "a row the adapter fails at the $stage stage says so beside its report, never in it",
    async ({ stage, origin }) => {
      const sourceId = await createSource();
      const id = createSafeId<"caseLawDecision">();
      await insertDecision({
        sourceId,
        id,
        sub: 121,
        caseNumber: "C-121/26",
        storedRaw: true,
        sourceHash: "stored-hash-121",
      });
      const told: unknown[] = [];
      const ran = await replayCaseLawSource({
        fieldPreview: true,
        adapter: stubAdapter({
          reparse: (stored) => {
            if (stage === "reparse") {
              throw new TypeError("payload has no judgment body");
            }
            return {
              type: "parsed",
              result: plainTextIngestionResult({
                caseNumber: stored.caseNumber,
                court:
                  stage === "validate"
                    ? "No court this source knows"
                    : stored.court,
                country: stage === "validate" ? "CZE" : "EU",
                language: stored.language,
                metadata: {
                  ...reparsedMetadata(stored.metadata),
                  ...(stage === "text"
                    ? { score: Number.POSITIVE_INFINITY }
                    : {}),
                },
                textFields: absentDecisionTextFields(
                  TEXT_ABSENCE_REASON.NOT_PUBLISHED,
                ),
                rawHash: "new-hash-121",
                documentAst: EMPTY_AST,
              }),
            };
          },
        }),
        scopedDb,
        sourceId,
        scope: { type: "decision", decisionId: id },
        readStoredRaw: storedRawReader([]),
        sourceLease: null,
        bound: { type: "all" },
        pageSize: 1,
        onAdapterFailure: (failure) => {
          told.push(failure);
        },
      });
      if (ran.type !== "ran") {
        throw new TypeError("Expected the capable adapter to run");
      }
      expect(told).toEqual([origin]);
      expect(ran.report.rowFailure).toEqual(replayFailure("adapter-exception"));
      expect(ran.report.problems).toHaveLength(1);
      expect(JSON.stringify(ran.report)).not.toContain(origin.errorName);
    },
  );

  describe("a held text beside what the re-parse reads", () => {
    const HELD_ABSTRACT = "The abstract as the row holds it.";

    test.each([
      {
        name: "is kept where the stored payload does not deliver one",
        abstractState: "unavailable",
        delivers: false,
        change: "kept",
      },
      {
        name: "is counted as replaced where the court published none",
        abstractState: "absent",
        delivers: false,
        change: "replaced",
      },
      {
        name: "is counted as replaced where the payload words it otherwise",
        abstractState: "read",
        delivers: true,
        change: "replaced",
      },
    ] as const)("$name", async ({ abstractState, delivers, change }) => {
      const decision = await buildCaseLawFixture(
        CASE_LAW_CONFORMANCE_FIXTURES[ADAPTER_KEYS.CZ_US](),
      );
      const { abstract, ...parts } =
        decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
        panic("The fixture stores an envelope");
      const raw = encodeSourceRawEnvelope(
        delivers && abstract !== undefined ? { ...parts, abstract } : parts,
      );
      const sourceId = await createSource();
      const id = createSafeId<"caseLawDecision">();
      const metadata = { ...decision.metadata, abstractState };
      await db.insert(caseLawDecisions).values({
        id,
        sourceId,
        caseNumber: decision.caseNumber,
        court: decision.court,
        country: decision.country,
        language: decision.language,
        ecli: decision.ecli,
        decisionDate: decision.decisionDate,
        decisionType: decision.decisionType,
        sourceUrl: decision.sourceUrl,
        sourceDocumentId: decision.sourceDocumentId,
        sourceRawS3Key: `case-law/raw/${sourceId}/${id}`,
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        sourceHash: "stored-hash",
        documentAst: EMPTY_AST,
        metadata: storeDecisionTextFields({
          metadata,
          textFields: {
            ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
            abstract: presentTextField(HELD_ABSTRACT),
          },
        }),
      });
      const rows: ReplayRowReport[] = [];
      const ran = await replayCaseLawSource({
        fieldPreview: true,
        adapter: czUsAdapter,
        scopedDb,
        sourceId,
        scope: { type: "decision", decisionId: id },
        readStoredRaw: async () =>
          await Promise.resolve(new TextEncoder().encode(raw)),
        sourceLease: null,
        bound: { type: "all" },
        pageSize: 1,
        recordRow: async (row) => {
          rows.push(row);
          await Promise.resolve();
        },
      });

      expect(ran.type === "ran" ? ran.report.problems : ran).toEqual([]);
      expect(rows.map(({ outcome }) => outcome)).toEqual([
        REPLAY_ROW_OUTCOME.WOULD_APPLY,
      ]);
      expect(rows.at(0)?.fieldPreview).toMatchObject({
        type: "previewed",
        textFields: { abstract: change },
      });
    });
  });

  test.each([
    {
      fault: "an unexpected error",
      error: () => new TypeError("adapter interrupted"),
    },
    {
      fault: "a shared-rule refusal",
      error: () =>
        new PlainTextError({
          message: "refused: control-character",
          reason: "control-character",
        }),
    },
  ])(
    "a row whose adapter throws $fault once the run was told to stop is not recorded",
    async ({ error }) => {
      const sourceId = await createSource();
      const rows = [121, 122, 123].map((n) => ({
        id: createSafeId<"caseLawDecision">(),
        sub: n,
        caseNumber: `C-${n}/26`,
      }));
      for (const row of rows) {
        await insertDecision({
          sourceId,
          ...row,
          storedRaw: true,
          sourceHash: `stored-hash-${row.sub}`,
        });
      }
      const [first, middle] = rows;
      if (first === undefined || middle === undefined) {
        throw new TypeError("Expected three fixture rows");
      }
      const controller = new AbortController();
      const recorded: ReplayRowReport[] = [];
      const run = await replayCaseLawSource({
        fieldPreview: false,
        signal: controller.signal,
        adapter: stubAdapter({
          reparse: (stored) => {
            if (stored.caseNumber === middle.caseNumber) {
              // The tick's deadline passes while the adapter works.
              controller.abort();
              throw error();
            }
            return {
              type: "parsed",
              result: plainTextIngestionResult({
                caseNumber: stored.caseNumber,
                court: stored.court,
                country: "EU",
                language: stored.language,
                metadata: reparsedMetadata(stored.metadata),
                textFields: absentDecisionTextFields(
                  TEXT_ABSENCE_REASON.NOT_PUBLISHED,
                ),
                rawHash: `new-${stored.caseNumber}`,
                documentAst: EMPTY_AST,
              }),
            };
          },
        }),
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: storedRawReader([]),
        sourceLease: null,
        bound: { type: "all" },
        pageSize: 10,
        recordRow: async (row) => {
          recorded.push(row);
          await Promise.resolve();
        },
      });
      if (run.type !== "ran") {
        throw new TypeError("Expected the capable adapter to run");
      }
      // The run stops behind the row; the row is left to the next run.
      expect(run.report.haltReason).toContain(middle.caseNumber);
      expect(run.report.resumeAfter).toBe(first.id);
      expect(run.report.outcomes[REPLAY_ROW_OUTCOME.FAILED]).toBe(0);
      expect(recorded.map(({ id }) => id)).toEqual([first.id]);
    },
  );

  test("a quarantined text is recorded as the row's before the identity check", async () => {
    const sourceId = await createSource();
    // Keyed by docket, with no publisher document the adapter could vouch
    // a stored spelling for: the placeholder docket would fail the identity.
    const rows = [91, 92, 93].map((n) => ({
      id: createSafeId<"caseLawDecision">(),
      sub: n,
      caseNumber: `C-${n}/26`,
    }));
    for (const row of rows) {
      await insertDecision({
        sourceId,
        ...row,
        storedRaw: true,
        sourceHash: `stored-hash-${row.sub}`,
      });
    }
    const [, refused, last] = rows;
    if (refused === undefined || last === undefined) {
      throw new TypeError("Expected three fixture rows");
    }
    // What the assembly made of the refused row's text, read after each walk.
    const refusedReasons: string[] = [];
    const walk = async (ruled: boolean) =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter({
          reparse: (stored) => {
            const isRefused = stored.caseNumber === refused.caseNumber;
            const result = plainTextIngestionResult({
              caseNumber: stored.caseNumber,
              court: stored.court,
              country: "EU",
              language: stored.language,
              // A non-finite number is no JSON value: refused, under no
              // shared text rule.
              metadata: {
                ...reparsedMetadata(stored.metadata),
                ...(isRefused && !ruled
                  ? { score: Number.POSITIVE_INFINITY }
                  : {}),
              },
              textFields: absentDecisionTextFields(
                TEXT_ABSENCE_REASON.NOT_PUBLISHED,
              ),
              rawHash: `new-${stored.caseNumber}`,
              documentAst: EMPTY_AST,
              fulltext: isRefused && ruled ? "Rozhodnut\u0001 \u0002" : "",
            });
            if (isRefused) {
              const outcome = result.plainTextOutcome;
              refusedReasons.push(
                outcome.type === "item_build_failed"
                  ? outcome.error.reason
                  : outcome.type,
              );
            }
            return { type: "parsed", result };
          },
        }),
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: storedRawReader([]),
        sourceLease: null,
        bound: { type: "all" },
        pageSize: 10,
      });

    const ruled = await walk(true);
    if (ruled.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(refusedReasons).toEqual(["control-character"]);
    expect(ruled.report.haltReason).toBeNull();
    expect(ruled.report.resumeAfter).toBe(last.id);
    expect(ruled.report.problems).toEqual([
      expect.objectContaining({
        id: refused.id,
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: "no-document",
        refusedTextRule: RTF_RESIDUE_RULE_ID,
      }),
    ]);

    // No shared rule makes this refusal: the row is recorded with the same
    // adapter failure as an adapter that throws it, and the walk goes on.
    const unruled = await walk(false);
    if (unruled.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(refusedReasons).toEqual([
      "control-character",
      "unsupported-metadata",
    ]);
    expect(unruled.report.haltReason).toBeNull();
    expect(unruled.report.resumeAfter).toBe(last.id);
    expect(unruled.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(0);
    expect(unruled.report.problems).toEqual([
      expect.objectContaining({
        id: refused.id,
        outcome: REPLAY_ROW_OUTCOME.FAILED,
        failure: expect.objectContaining({ code: "adapter-exception" }),
        detail: "Plain-text metadata must contain only JSON values",
      }),
    ]);
  });

  test("a refusal that first surfaces once the decision is sanitized is recorded as the row's", async () => {
    const sourceId = await createSource();
    const rows = [95, 96, 97].map((n) => ({
      id: createSafeId<"caseLawDecision">(),
      sub: n,
      caseNumber: `C-${n}/26`,
    }));
    for (const row of rows) {
      await insertDecision({
        sourceId,
        ...row,
        storedRaw: true,
        sourceHash: `stored-hash-${row.sub}`,
      });
    }
    const [, refused, last] = rows;
    if (refused === undefined || last === undefined) {
      throw new TypeError("Expected three fixture rows");
    }
    const assembled: string[] = [];
    const ran = await replayCaseLawSource({
      fieldPreview: false,
      adapter: stubAdapter({
        reparse: (stored) => {
          const isRefused = stored.caseNumber === refused.caseNumber;
          const result = plainTextIngestionResult({
            caseNumber: stored.caseNumber,
            court: stored.court,
            country: "EU",
            language: stored.language,
            // No entity while the zero-width space splits it; sanitizing
            // strips that space, and the projection then decodes a control
            // character.
            metadata: {
              ...reparsedMetadata(stored.metadata),
              ...(isRefused ? { note: "&#\u200B1;" } : {}),
            },
            textFields: absentDecisionTextFields(
              TEXT_ABSENCE_REASON.NOT_PUBLISHED,
            ),
            rawHash: `new-${stored.caseNumber}`,
            documentAst: EMPTY_AST,
          });
          if (isRefused) {
            assembled.push(result.plainTextOutcome.type);
          }
          return { type: "parsed", result };
        },
      }),
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      readStoredRaw: storedRawReader([]),
      sourceLease: null,
      bound: { type: "all" },
      pageSize: 10,
    });
    if (ran.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(assembled).not.toContain("item_build_failed");
    expect(ran.report.haltReason).toBeNull();
    expect(ran.report.resumeAfter).toBe(last.id);
    expect(ran.report.problems).toEqual([
      expect.objectContaining({
        id: refused.id,
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: "no-document",
        refusedTextRule: RTF_RESIDUE_RULE_ID,
      }),
    ]);
  });

  test("a row the sink cannot record halts the run with its result, and a resume continues after it", async () => {
    const sourceId = await createSource();
    const ids: SafeId<"caseLawDecision">[] = [];
    for (const sub of [1, 2, 3]) {
      const id = createSafeId<"caseLawDecision">();
      ids.push(id);
      await insertDecision({
        sourceId,
        id,
        sub,
        caseNumber: `C-${sub}/26`,
        storedRaw: true,
        sourceHash: `hash-${sub}`,
      });
    }
    const [firstId, secondId, thirdId] = ids;
    if (
      firstId === undefined ||
      secondId === undefined ||
      thirdId === undefined
    ) {
      throw new TypeError("Expected three fixture rows");
    }

    const recorded: SafeId<"caseLawDecision">[] = [];
    const run = async (
      after: SafeId<"caseLawDecision"> | null,
      failOn: SafeId<"caseLawDecision"> | null,
    ) =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter({
          reparse: () => ({
            type: "rejected",
            rejection: "no-document",
            detail: "stub",
          }),
        }),
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: storedRawReader([]),
        sourceLease: null,
        bound: { type: "at-most", limit: 10 },
        pageSize: 10,
        after,
        recordRow: async (row) => {
          if (row.id === failOn) {
            throw new Error("disk full");
          }
          recorded.push(row.id);
          await Promise.resolve();
        },
      });

    const failing = await run(null, secondId);
    if (failing.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    // An applying run has already written the row by the time the sink
    // fails, so a resume would see it as done. The row counts as finished
    // and its result travels in the halt reason instead.
    expect(failing.report.visited).toBe(2);
    expect(failing.report.resumeAfter).toBe(secondId);
    expect(failing.report.outcomes[REPLAY_ROW_OUTCOME.REJECTED]).toBe(2);
    expect(failing.report.haltReason).toContain("could not be recorded");
    expect(failing.report.haltReason).toContain("disk full");
    expect(failing.report.haltReason).toContain(secondId);
    expect(failing.report.haltReason).toContain('"outcome":"rejected"');
    expect(recorded).toEqual([firstId]);

    const resumed = await run(failing.report.resumeAfter, null);
    if (resumed.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(resumed.report.haltReason).toBeNull();
    expect(resumed.report.visited).toBe(1);
    expect(recorded).toEqual([firstId, thirdId]);
  });

  test("a row ingested after the run's end was read is not visited by it", async () => {
    const sourceId = await createSource();
    await insertDecision({
      sourceId,
      id: createSafeId<"caseLawDecision">(),
      sub: 300,
      caseNumber: "C-300/26",
      storedRaw: true,
      sourceHash: "stored-hash-300",
    });

    const until = await selectScopeEnd({
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    });
    if (until === null) {
      throw new TypeError("Expected the scope to hold a replayable row");
    }

    // What a standing ingestion does while an unleased run walks: without a
    // frozen end the walk would follow the source as it grows.
    const arrived = createSafeId<"caseLawDecision">();
    await insertDecision({
      sourceId,
      id: arrived,
      sub: 301,
      caseNumber: "C-301/26",
      storedRaw: true,
      sourceHash: "stored-hash-301",
    });

    const page = await selectReplayPage({
      scopedDb,
      sourceId,
      scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      after: null,
      until,
      limit: 10,
    });
    expect(page.map(({ id }) => id)).toEqual([until]);
    expect(page.map(({ id }) => id)).not.toContain(arrived);
  });

  test("an unbounded run visits the whole scope, a bounded one stops at its cap", async () => {
    const sourceId = await createSource();
    const rows = 12;
    await Promise.all(
      Array.from({ length: rows }, async (_, index) => {
        await insertDecision({
          sourceId,
          id: createSafeId<"caseLawDecision">(),
          sub: 200 + index,
          caseNumber: `C-${200 + index}/26`,
          storedRaw: true,
          sourceHash: `stored-hash-${200 + index}`,
        });
      }),
    );

    const replay = async (bound: ReplayVisitBound) =>
      await replayCaseLawSource({
        fieldPreview: false,
        adapter: stubAdapter({
          reparse: () => ({
            type: "rejected",
            rejection: "no-document",
            detail: "fixture rejection",
          }),
        }),
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
        readStoredRaw: storedRawReader([]),
        sourceLease: null,
        bound,
        // Smaller than the scope, so an unbounded run has to page.
        pageSize: 5,
      });

    const all = await replay({ type: "all" });
    const capped = await replay({ type: "at-most", limit: 4 });
    if (all.type !== "ran" || capped.type !== "ran") {
      throw new TypeError("Expected the capable adapter to run");
    }
    expect(all.report.visited).toBe(rows);
    expect(capped.report.visited).toBe(4);
  });

  test("the replayable split counts stored payloads against re-fetches", async () => {
    const sourceId = await createSource();
    // Every payload-less row lies before the last stored one, so a whole
    // run's walk steps over all three.
    for (const [index, storedRaw] of [
      false,
      true,
      false,
      false,
      true,
    ].entries()) {
      await insertDecision({
        sourceId,
        id: createSafeId<"caseLawDecision">(),
        sub: index,
        caseNumber: `C-${index}/26`,
        storedRaw,
        sourceHash: `hash-${index}`,
      });
    }

    expect(
      await countReplayability({
        ...WHOLE_RUN,
        scopedDb,
        sourceId,
        scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
      }),
    ).toEqual({
      type: "split",
      storedLocally: 2,
      needsRefetch: 3,
      storedAtLeast: false,
      refetchAtLeast: false,
    });
  });
});
