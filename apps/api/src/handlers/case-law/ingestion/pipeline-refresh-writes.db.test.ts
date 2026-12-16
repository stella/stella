import { Result } from "better-result";
/**
 * What a refresh that brings nothing new writes: nothing it does not have to.
 *
 * A publisher's page moves for reasons of its own (a counter, a banner, a
 * re-render), which changes the source hash and makes the crawl refresh the
 * decision. The row must then take the new observation and nothing else: its
 * payload is not copied back in and trimmed out again, its citations are not
 * deleted and re-inserted, and `updated_at`, which the recent-activity reads
 * and the search refresh order by, does not move. The same holds for a
 * decision the publisher serves without a document.
 *
 * Each case first shows the refresh did apply (the observation advanced), so
 * the stillness that follows is not a skipped write.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_LANGUAGE_IDENTITY,
  STATED_ECLI_IDENTITY,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import {
  guardRetainedFailureEvidenceCorpusDb,
  guardRetainedFailureEvidenceDb,
} from "@/api/handlers/case-law/ingestion/failure-evidence-retry-runner";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { sourceRetentionForAdapter } from "@/api/handlers/case-law/ingestion/retention/retention-sources";
import { createSafeId } from "@/api/lib/branded-types";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import { isRecord } from "@/api/lib/type-guards";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const sourceId = createSafeId<"caseLawSource">();

/** Every pack the canonical batches of this file handed to the transfer. */
const transferred: EncodedPack[] = [];

const canonical = {
  mode: "canonical",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: async ({ packs }) => {
      transferred.push(...packs);
      return await Promise.resolve(Result.ok(undefined));
    },
  },
  // A write that replaces a document reads the one it replaces, to record
  // where its anchors went.
  readBytes: {
    readRange: async ({ key, offset, length }) => {
      const pack = transferred.find(({ packKey }) => packKey === key);
      if (pack === undefined) {
        throw new Error(`Pack not found: ${key}`);
      }
      return await Promise.resolve(pack.bytes.slice(offset, offset + length));
    },
  },
} satisfies CaseLawCorpusDependencies;

/** Settles into the corpus like canonical, but keeps the row's payload. */
const dualWrite = {
  mode: "dual-write",
  transfer: canonical.transfer,
} satisfies CaseLawCorpusDependencies;

const postgresOnly = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("a postgres-only plan must not transfer packs");
    },
  },
} satisfies CaseLawCorpusDependencies;

const PRECEDENT =
  "K výkladu § 1765 občanského zákoníku srov. rozsudek Nejvyššího soudu " +
  "ze dne 3. 2. 2020, sp. zn. 21 Cdo 1234/2020, z něhož soud vycházel.";

const withDocument = (
  caseNumber: string,
  rawHash: string,
  metadata: Record<string, unknown> = {},
): IngestionResult =>
  plainTextIngestionResult({
    caseNumber,
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    decisionDate: "2024-03-01",
    decisionType: "rozsudek",
    fulltext: PRECEDENT,
    metadata,
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash,
    documentAst: {},
  });

/** A decision the publisher lists and serves inline, with no document. */
const withoutDocument = (
  caseNumber: string,
  rawHash: string,
): IngestionResult =>
  plainTextIngestionResult({
    caseNumber,
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    decisionDate: "2024-03-01",
    decisionType: "rozsudek",
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash,
    documentAst: {},
  });

type StoredRow = {
  id: string;
  updatedAt: string;
  observationOrder: string | null;
  mirrorStatus: string;
  sourceHash: string | null;
  sourceHashVersion: number;
  contentHash: string | null;
  textKey: string | null;
  holdsInlineText: boolean;
  metadata: unknown;
};

const storedRow = async (caseNumber: string): Promise<StoredRow> => {
  const result = await db.execute(sql`
    SELECT id::text AS id,
           updated_at::text AS updated_at,
           source_observation_order::text AS observation_order,
           corpus_mirror_status,
           source_hash,
           source_hash_version,
           content_hash,
           text_s3_key,
           fulltext IS NOT NULL AS holds_inline_text,
           metadata
      FROM case_law_decisions
     WHERE source_id = ${sourceId}::uuid
       AND case_number = ${caseNumber}
  `);
  const record = result.rows.at(0);
  if (!isRecord(record)) {
    throw new TypeError(`expected a stored decision ${caseNumber}`);
  }
  return {
    id: String(record["id"]),
    updatedAt: String(record["updated_at"]),
    observationOrder:
      typeof record["observation_order"] === "string"
        ? record["observation_order"]
        : null,
    mirrorStatus: String(record["corpus_mirror_status"]),
    sourceHash:
      typeof record["source_hash"] === "string" ? record["source_hash"] : null,
    sourceHashVersion: Number(record["source_hash_version"]),
    contentHash:
      typeof record["content_hash"] === "string"
        ? record["content_hash"]
        : null,
    textKey:
      typeof record["text_s3_key"] === "string" ? record["text_s3_key"] : null,
    holdsInlineText: record["holds_inline_text"] === true,
    metadata: record["metadata"],
  };
};

/** Every citation tuple's header for one citing decision. */
const citationHeaders = async (decisionId: string): Promise<unknown> =>
  (
    await db.execute(sql`
      SELECT id::text AS id, xmin::text AS xmin, xmax::text AS xmax,
             resolution_status
        FROM case_law_citations
       WHERE citing_decision_id = ${decisionId}::uuid
       ORDER BY id
    `)
  ).rows;

/**
 * Wrap a query builder so that awaiting it first runs `before`. Every call
 * on the chain returns a wrapped builder, so the hook fires when the whole
 * statement is sent, not when it starts being built.
 */
/** Narrows a proxied member to a callable that can be bound to its owner. */
const isCallable = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === "function";

const runningFirst = <T extends object>(
  target: T,
  before: () => Promise<void>,
): T =>
  new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key);
      if (typeof value !== "function") {
        return value;
      }
      if (key === "then") {
        return async (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ): Promise<unknown> => {
          await before();
          return await Reflect.apply(value, object, [onFulfilled, onRejected]);
        };
      }
      return (...args: unknown[]) => {
        const out: unknown = Reflect.apply(value, object, args);
        return typeof out === "object" && out !== null
          ? runningFirst(out, before)
          : out;
      };
    },
  });

/**
 * A scoped db on which `race` runs once, in the writer's own transaction,
 * just before its first update of a decision row: what another worker
 * committing between the writer's read and its row lock would leave.
 */
const racingScopedDb = (
  race: (
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  ) => Promise<void>,
): ScopedDb => {
  let pending = true;
  return async (callback) =>
    await db.transaction(async (tx) => {
      const racing = new Proxy(tx, {
        get(object, key) {
          const value: unknown = Reflect.get(object, key);
          if (key === "update" && typeof value === "function") {
            return (table: unknown) => {
              const builder: unknown = Reflect.apply(value, object, [table]);
              if (
                table !== caseLawDecisions ||
                !pending ||
                typeof builder !== "object" ||
                builder === null
              ) {
                return builder;
              }
              return runningFirst(builder, async () => {
                if (pending) {
                  pending = false;
                  await race(tx);
                }
              });
            };
          }
          return isCallable(value) ? value.bind(object) : value;
        },
      });
      return await callback(testTransaction(racing));
    });
};

let order = 0n;
const ingest = async (
  input: IngestionResult,
  corpus: CaseLawCorpusDependencies,
  writer: ScopedDb = scopedDb,
) => {
  order += 1n;
  const outcome = (
    await processDecision({
      input,
      observationOrder: order,
      sourceId,
      scopedDb: writer,
      observedAt: new Date(Date.UTC(2026, 8, 23, 12, 0, Number(order))),
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      corpus,
    })
  ).unwrap();
  expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  return order;
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "refresh-writes-test",
    name: "Refresh writes test",
  });
});

afterAll(async () => {
  await client.close();
});

test("a moved page over the same document rewrites neither payload, citations nor updated_at", async () => {
  const caseNumber = "30 Cdo 100/2024";
  await ingest(withDocument(caseNumber, "page-v1"), canonical);
  const first = await storedRow(caseNumber);
  // The fixture reaches the boundary: settled into the corpus, trimmed out of
  // the row, and carrying a citation the refresh could rewrite.
  expect(first.mirrorStatus).toBe("settled");
  expect(first.contentHash).not.toBeNull();
  expect(first.holdsInlineText).toBe(false);
  const citations = await citationHeaders(first.id);
  expect(citations).toHaveLength(1);
  const packsBefore = transferred.length;

  const refreshed = await ingest(
    withDocument(caseNumber, "page-v2"),
    canonical,
  );
  const second = await storedRow(caseNumber);
  // The refresh applied: the row now carries this observation.
  expect(second.observationOrder).toBe(String(refreshed));

  expect(second.updatedAt).toBe(first.updatedAt);
  expect(second.contentHash).toBe(first.contentHash);
  expect(second.textKey).toBe(first.textKey);
  expect(second.holdsInlineText).toBe(false);
  expect(transferred.length).toBe(packsBefore);
  expect(await citationHeaders(first.id)).toEqual(citations);
});

test("a refresh that changes what the decision says moves updated_at", async () => {
  // The other half of the rule above: without it, a row that never moves
  // would pass the first test too.
  const caseNumber = "30 Cdo 101/2024";
  await ingest(withDocument(caseNumber, "page-v1"), canonical);
  const first = await storedRow(caseNumber);
  await ingest(
    withDocument(caseNumber, "page-v2", { chamber: "grand" }),
    canonical,
  );
  const second = await storedRow(caseNumber);
  expect(second.updatedAt).not.toBe(first.updatedAt);
  expect(second.metadata).toMatchObject({ chamber: "grand" });
});

test("a refresh that rewrites the decision's identifier rows moves updated_at", async () => {
  // The identifier rows are replaced with the row and read into its search
  // document, which is refreshed by `updated_at`. Rows an earlier write left
  // differently from what this refresh derives are a change of their own,
  // even when nothing else the decision says moved.
  const caseNumber = "30 Cdo 102/2024";
  const reporter = {
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: "R 12/2021 civ",
  } as const;
  await ingest(
    plainTextIngestionResult({
      ...withDocument(caseNumber, "page-v1"),
      identifiers: [reporter],
    }),
    canonical,
  );
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    UPDATE case_law_decision_identifiers
       SET value = 'R 12/2021 CIV'
     WHERE decision_id = ${first.id}::uuid
       AND type = ${reporter.type}
  `);

  await ingest(
    plainTextIngestionResult({
      ...withDocument(caseNumber, "page-v2"),
      identifiers: [reporter],
    }),
    canonical,
  );
  const rewritten = await storedRow(caseNumber);
  expect(rewritten.updatedAt).not.toBe(first.updatedAt);
  const values = await db.execute(sql`
    SELECT value FROM case_law_decision_identifiers
     WHERE decision_id = ${first.id}::uuid AND type = ${reporter.type}
  `);
  expect(values.rows).toEqual([{ value: reporter.value }]);

  // The rows now match, so the next refresh of the same page leaves it.
  await ingest(
    plainTextIngestionResult({
      ...withDocument(caseNumber, "page-v3"),
      identifiers: [reporter],
    }),
    canonical,
  );
  expect((await storedRow(caseNumber)).updatedAt).toBe(rewritten.updatedAt);
});

test("a declared alias outlives refreshes and is no change of the decision", async () => {
  const caseNumber = "30 Cdo 103/2024";
  await ingest(withDocument(caseNumber, "page-v1"), canonical);
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    INSERT INTO case_law_decision_identifiers
      (decision_id, type, value, normalized_value, declared_at)
    VALUES (${first.id}::uuid, 'ecli', 'ECLI:CZ:NS:2024:30.CDO.103.2024', 'czns202430cdo1032024', now())
  `);

  await ingest(withDocument(caseNumber, "page-v2"), canonical);
  const refreshed = await storedRow(caseNumber);
  const declared = async () =>
    (
      await db.execute(sql`
        SELECT value FROM case_law_decision_identifiers
         WHERE decision_id = ${first.id}::uuid AND declared_at IS NOT NULL
      `)
    ).rows;
  expect(await declared()).toEqual([
    { value: "ECLI:CZ:NS:2024:30.CDO.103.2024" },
  ]);

  // The same page again: the alias is not a difference the refresh acts on.
  await ingest(withDocument(caseNumber, "page-v2"), canonical);
  expect((await storedRow(caseNumber)).updatedAt).toBe(refreshed.updatedAt);
  expect(await declared()).toHaveLength(1);
});

test.each([
  ["canonical", canonical],
  ["postgres-only", postgresOnly],
] as const)(
  "a document-less decision refreshed without one is not rewritten (%s)",
  async (_mode, corpus) => {
    const caseNumber = `30 Cdo 200/2024 ${_mode}`;
    await ingest(withoutDocument(caseNumber, "page-v1"), corpus);
    const first = await storedRow(caseNumber);
    // Stored unpublished: an inline source that served no document.
    expect(
      partialObservationFromMetadata(first.metadata).detail === "listing-only",
    ).toBe(true);
    expect(first.mirrorStatus).toBe("settled");
    const packsBefore = transferred.length;

    const refreshed = await ingest(
      withoutDocument(caseNumber, "page-v2"),
      corpus,
    );
    const second = await storedRow(caseNumber);
    expect(second.observationOrder).toBe(String(refreshed));

    expect(second.updatedAt).toBe(first.updatedAt);
    expect(second.mirrorStatus).toBe("settled");
    expect(second.contentHash).toBe(first.contentHash);
    expect(second.metadata).toEqual(first.metadata);
    expect(transferred.length).toBe(packsBefore);
  },
);

/** A retained replay's runners: every write admitted to the graph first. */
const retainedReplayDb = () => {
  const guard = {
    assertSlot: async () => await Promise.resolve(),
    lockSourceLease: async () => await Promise.resolve(),
  };
  return {
    scopedDb: guardRetainedFailureEvidenceDb(scopedDb, guard),
    corpusDb: guardRetainedFailureEvidenceCorpusDb(scopedDb, guard),
  };
};

const ingestRetained = async (
  input: IngestionResult,
  { corpusDb }: { corpusDb: ScopedDb | undefined },
) => {
  order += 1n;
  return (
    await processDecision({
      input,
      observationOrder: order,
      sourceId,
      scopedDb: retainedReplayDb().scopedDb,
      ...(corpusDb === undefined ? {} : { corpusDb }),
      observedAt: new Date(Date.UTC(2026, 8, 23, 12, 0, Number(order))),
      refresh: DECISION_REFRESH.ALWAYS,
      corpus: canonical,
    })
  ).unwrap();
};

test("a replay holding the citation graph settles its own pack through its corpus runner", async () => {
  const caseNumber = "30 Cdo 310/2024";
  const outcome = await ingestRetained(
    withDocument(caseNumber, "retained-v1"),
    {
      corpusDb: retainedReplayDb().corpusDb,
    },
  );
  expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const stored = await storedRow(caseNumber);
  expect(stored.mirrorStatus).toBe("settled");
  expect(
    transferred.some(({ packKey }) =>
      stored.textKey?.startsWith(`pack:${packKey}@`),
    ),
  ).toBe(true);

  // Reserving on the graph-admitted runner would take the pack's address
  // locks after the graph: refused, so the payload never settles.
  const refused = "30 Cdo 311/2024";
  await ingestRetained(withDocument(refused, "retained-v2"), {
    corpusDb: undefined,
  });
  expect((await storedRow(refused)).mirrorStatus).not.toBe("settled");
});

test("a document arriving for a document-less decision is still written", async () => {
  const caseNumber = "30 Cdo 300/2024";
  await ingest(withoutDocument(caseNumber, "page-v1"), canonical);
  const first = await storedRow(caseNumber);
  await ingest(withDocument(caseNumber, "page-v2"), canonical);
  const second = await storedRow(caseNumber);
  expect(second.contentHash).not.toBe(first.contentHash);
  expect(second.updatedAt).not.toBe(first.updatedAt);
  expect(
    partialObservationFromMetadata(second.metadata).detail === "listing-only",
  ).toBe(false);
  const decisionRow = (
    await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          eq(caseLawDecisions.caseNumber, caseNumber),
        ),
      )
  ).at(0);
  expect(await citationHeaders(decisionRow?.id ?? "")).toHaveLength(1);
});

test("a matching source hash refreshes a row whose stored document was removed", async () => {
  const caseNumber = "30 Cdo 301/2024";
  const document = withDocument(caseNumber, "same-page");
  await ingest(document, canonical);
  const first = await storedRow(caseNumber);
  expect(first.sourceHash).toBe(document.rawHash);
  expect(first.contentHash).not.toBeNull();
  await db
    .update(caseLawDecisions)
    .set({
      contentHash: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
    })
    .where(sql`${caseLawDecisions.id} = ${first.id}::uuid`);
  const textless = await storedRow(caseNumber);
  expect(textless.contentHash).toBeNull();
  expect(textless.textKey).toBeNull();
  expect(textless.sourceHash).toBe(document.rawHash);

  const refreshed = await ingest(document, canonical);
  const restored = await storedRow(caseNumber);
  expect(restored.observationOrder).toBe(String(refreshed));
  expect(restored.contentHash).toBe(first.contentHash);
  expect(restored.textKey).toBe(first.textKey);
});

test("a matching source hash restores sections-only content", async () => {
  const caseNumber = "30 Cdo 304/2024";
  const document = plainTextIngestionResult({
    ...withDocument(caseNumber, "sections-only"),
    fulltext: undefined,
    sections: [{ index: 0, type: "ruling", title: null, text: PRECEDENT }],
  }) satisfies IngestionResult;
  await ingest(document, canonical);
  const first = await storedRow(caseNumber);
  expect(first.contentHash).not.toBeNull();
  await db
    .update(caseLawDecisions)
    .set({
      contentHash: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
    })
    .where(sql`${caseLawDecisions.id} = ${first.id}::uuid`);

  const refreshed = await ingest(document, canonical);
  const restored = await storedRow(caseNumber);
  expect(restored.observationOrder).toBe(String(refreshed));
  expect(restored.contentHash).toBe(first.contentHash);
  expect(restored.textKey).toBe(first.textKey);
});

test("a stale equal fingerprint advances its version once without rewriting", async () => {
  const caseNumber = "30 Cdo 305/2024";
  await ingest(withDocument(caseNumber, "old-algorithm"), canonical);
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    UPDATE case_law_decisions
       SET source_raw_s3_key = 'stored/raw', source_hash_version = 0
     WHERE id = ${first.id}::uuid
  `);
  let reads = 0;
  const observe = async () => {
    order += 1n;
    return (
      await processDecision(
        {
          input: withDocument(caseNumber, "new-algorithm"),
          observationOrder: order,
          sourceId,
          scopedDb,
          observedAt: new Date(Date.UTC(2026, 8, 23, 13, 0, Number(order))),
          corpus: canonical,
          sourceFingerprintFromStoredRaw: async () => {
            reads += 1;
            return await Promise.resolve("new-algorithm");
          },
        },
        async () =>
          await Promise.resolve({
            adapterKey: "refresh-writes-fixture",
            metadataUrlSchema: undefined,
            sourceFingerprintVersion: 1,
            statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
            languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
            heldDecisionAttachment: null,
            retention: sourceRetentionForAdapter("refresh-writes-fixture"),
          }),
      )
    ).unwrap();
  };
  expect((await observe()).inserted).toBe(false);
  const upgraded = await storedRow(caseNumber);
  expect(upgraded).toMatchObject({
    sourceHash: "new-algorithm",
    sourceHashVersion: 1,
  });
  expect((await observe()).inserted).toBe(false);
  expect(reads).toBe(1);
});

test("a stale equal hash without stored raw follows the changed path", async () => {
  const caseNumber = "30 Cdo 310/2024";
  const rawHash = "same-fingerprint-output";
  await ingest(withDocument(caseNumber, rawHash), canonical);
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    UPDATE case_law_decisions
       SET source_raw_s3_key = NULL, source_hash_version = 0
     WHERE id = ${first.id}::uuid
  `);
  let reads = 0;
  order += 1n;
  const outcome = (
    await processDecision(
      {
        input: withDocument(caseNumber, rawHash),
        observationOrder: order,
        sourceId,
        scopedDb,
        observedAt: new Date(Date.UTC(2026, 8, 23, 18, 0, Number(order))),
        corpus: canonical,
        sourceFingerprintFromStoredRaw: async () => {
          reads += 1;
          return await Promise.resolve(rawHash);
        },
      },
      async () =>
        await Promise.resolve({
          adapterKey: "refresh-writes-fixture",
          metadataUrlSchema: undefined,
          sourceFingerprintVersion: 1,
          statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
          languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
          heldDecisionAttachment: null,
          retention: sourceRetentionForAdapter("refresh-writes-fixture"),
        }),
    )
  ).unwrap();
  expect(outcome.inserted).toBe(true);
  expect(reads).toBe(0);
  expect(await storedRow(caseNumber)).toMatchObject({
    sourceHash: rawHash,
    sourceHashVersion: 1,
  });
});

test("a stale unequal fingerprint follows the changed path", async () => {
  const caseNumber = "30 Cdo 306/2024";
  await ingest(withDocument(caseNumber, "old-algorithm"), canonical);
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    UPDATE case_law_decisions
       SET source_raw_s3_key = 'stored/raw', source_hash_version = 0
     WHERE id = ${first.id}::uuid
  `);
  order += 1n;
  const outcome = (
    await processDecision(
      {
        input: withDocument(caseNumber, "new-algorithm"),
        observationOrder: order,
        sourceId,
        scopedDb,
        observedAt: new Date(Date.UTC(2026, 8, 23, 14, 0, Number(order))),
        corpus: canonical,
        sourceFingerprintFromStoredRaw: async () =>
          await Promise.resolve("different-document"),
      },
      async () =>
        await Promise.resolve({
          adapterKey: "refresh-writes-fixture",
          metadataUrlSchema: undefined,
          sourceFingerprintVersion: 1,
          statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
          languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
          heldDecisionAttachment: null,
          retention: sourceRetentionForAdapter("refresh-writes-fixture"),
        }),
    )
  ).unwrap();
  expect(outcome.inserted).toBe(true);
  const changed = await storedRow(caseNumber);
  expect(changed).toMatchObject({
    sourceHash: "new-algorithm",
    sourceHashVersion: 1,
  });
});

test("an unavailable stale stored source follows the changed path", async () => {
  const caseNumber = "30 Cdo 307/2024";
  await ingest(withDocument(caseNumber, "old-algorithm"), canonical);
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    UPDATE case_law_decisions
       SET source_raw_s3_key = 'missing/raw', source_hash_version = 0
     WHERE id = ${first.id}::uuid
  `);
  order += 1n;
  const outcome = (
    await processDecision(
      {
        input: withDocument(caseNumber, "new-algorithm"),
        observationOrder: order,
        sourceId,
        scopedDb,
        observedAt: new Date(Date.UTC(2026, 8, 23, 15, 0, Number(order))),
        corpus: canonical,
        sourceFingerprintFromStoredRaw: async () =>
          await Promise.reject(new Error("stored object is missing")),
      },
      async () =>
        await Promise.resolve({
          adapterKey: "refresh-writes-fixture",
          metadataUrlSchema: undefined,
          sourceFingerprintVersion: 1,
          statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
          languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
          heldDecisionAttachment: null,
          retention: sourceRetentionForAdapter("refresh-writes-fixture"),
        }),
    )
  ).unwrap();
  expect(outcome.inserted).toBe(true);
  expect(await storedRow(caseNumber)).toMatchObject({
    sourceHash: "new-algorithm",
    sourceHashVersion: 1,
  });
});

test("a forced refresh does not read a stale stored source", async () => {
  const caseNumber = "30 Cdo 308/2024";
  await ingest(withDocument(caseNumber, "old-algorithm"), canonical);
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    UPDATE case_law_decisions
       SET source_raw_s3_key = 'stored/raw', source_hash_version = 0
     WHERE id = ${first.id}::uuid
  `);
  let reads = 0;
  order += 1n;
  const outcome = (
    await processDecision(
      {
        input: withDocument(caseNumber, "new-algorithm"),
        observationOrder: order,
        sourceId,
        scopedDb,
        observedAt: new Date(Date.UTC(2026, 8, 23, 16, 0, Number(order))),
        corpus: canonical,
        refresh: DECISION_REFRESH.ALWAYS,
        sourceFingerprintFromStoredRaw: async () => {
          reads += 1;
          return await Promise.resolve("old-algorithm");
        },
      },
      async () =>
        await Promise.resolve({
          adapterKey: "refresh-writes-fixture",
          metadataUrlSchema: undefined,
          sourceFingerprintVersion: 1,
          statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
          languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
          heldDecisionAttachment: null,
          retention: sourceRetentionForAdapter("refresh-writes-fixture"),
        }),
    )
  ).unwrap();
  expect(outcome.inserted).toBe(true);
  expect(reads).toBe(0);
});

test("unchanged fixture bytes recompute a stale fingerprint without rewriting", async () => {
  const caseNumber = "30 Cdo 309/2024";
  const sourceRaw = await Bun.file(
    new URL("parsers/__fixtures__/at-ris-vwgh-text.xml", import.meta.url),
  ).text();
  const fingerprint = sourceFingerprint({ sourceRaw });
  await ingest(withDocument(caseNumber, fingerprint), canonical);
  const first = await storedRow(caseNumber);
  await db.execute(sql`
    UPDATE case_law_decisions
       SET source_raw_s3_key = 'fixture/raw', source_hash_version = 0
     WHERE id = ${first.id}::uuid
  `);
  order += 1n;
  const outcome = (
    await processDecision(
      {
        input: withDocument(caseNumber, fingerprint),
        observationOrder: order,
        sourceId,
        scopedDb,
        observedAt: new Date(Date.UTC(2026, 8, 23, 17, 0, Number(order))),
        corpus: canonical,
        sourceFingerprintFromStoredRaw: async () =>
          await Promise.resolve(sourceFingerprint({ sourceRaw })),
      },
      async () =>
        await Promise.resolve({
          adapterKey: "refresh-writes-fixture",
          metadataUrlSchema: undefined,
          sourceFingerprintVersion: 1,
          statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
          languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
          heldDecisionAttachment: null,
          retention: sourceRetentionForAdapter("refresh-writes-fixture"),
        }),
    )
  ).unwrap();
  expect(outcome.inserted).toBe(false);
  expect(await storedRow(caseNumber)).toMatchObject({
    sourceHash: fingerprint,
    sourceHashVersion: 1,
    updatedAt: first.updatedAt,
  });
});

test.each([
  ["canonical", canonical],
  ["postgres-only", postgresOnly],
] as const)(
  "a matching source hash still skips stored text (%s)",
  async (mode, corpus) => {
    const caseNumber =
      mode === "postgres-only" ? "30 Cdo 303/2024" : "30 Cdo 302/2024";
    const document = withDocument(caseNumber, "same-page");
    await ingest(document, corpus);
    const first = await storedRow(caseNumber);
    if (mode === "postgres-only") {
      expect(first.contentHash).toBeNull();
      expect(first.holdsInlineText).toBe(true);
    } else {
      expect(first.contentHash).not.toBeNull();
    }
    const packsBefore = transferred.length;

    const observed = await ingest(document, corpus);
    const unchanged = await storedRow(caseNumber);
    expect(unchanged.observationOrder).toBe(String(observed));
    expect(unchanged.contentHash).toBe(first.contentHash);
    expect(unchanged.textKey).toBe(first.textKey);
    expect(unchanged.updatedAt).toBe(first.updatedAt);
    expect(transferred.length).toBe(packsBefore);
  },
);

test("a refresh that moves the decision's language re-settles its kept citations", async () => {
  // Kept rows keep their answer unless something reopens them, and the citing
  // language is one of the things the answer depends on: it picks which
  // manifestation of a multilingual target an edge lands on.
  const caseNumber = "30 Cdo 400/2024";
  // Identified by the publisher's id, so the language is a field of the
  // decision rather than part of which decision it is.
  const sourceDocumentId = "publisher-400";
  await ingest(
    plainTextIngestionResult({
      ...withDocument(caseNumber, "page-v1"),
      sourceDocumentId,
    }),
    canonical,
  );
  const first = await storedRow(caseNumber);
  const citations = await citationHeaders(first.id);
  expect(citations).toHaveLength(1);

  await ingest(
    plainTextIngestionResult({
      ...withDocument(caseNumber, "page-v2"),
      sourceDocumentId,
      language: "sk",
    }),
    canonical,
  );
  // Still the same decision, now in the other language.
  expect((await storedRow(caseNumber)).id).toBe(first.id);
  expect(await citationHeaders(first.id)).not.toEqual(citations);
});

test("an unchanged refresh converges a retained payload to the trimmed shape", async () => {
  // Settled while the mode kept the payload in the row too; the mode has
  // since moved to canonical, where a settled row holds it only in the corpus.
  const caseNumber = "30 Cdo 500/2024";
  await ingest(withDocument(caseNumber, "page-v1"), dualWrite);
  const first = await storedRow(caseNumber);
  expect(first.mirrorStatus).toBe("settled");
  expect(first.holdsInlineText).toBe(true);
  const packsBefore = transferred.length;

  const refreshed = await ingest(
    withDocument(caseNumber, "page-v2"),
    canonical,
  );
  const second = await storedRow(caseNumber);
  expect(second.observationOrder).toBe(String(refreshed));
  expect(second.holdsInlineText).toBe(false);
  // Nothing about the decision changed, and the corpus already held it.
  expect(second.contentHash).toBe(first.contentHash);
  expect(second.textKey).toBe(first.textKey);
  expect(second.updatedAt).toBe(first.updatedAt);
  expect(transferred.length).toBe(packsBefore);
});

test("a payload replaced between the read and the write is planned again", async () => {
  // Another worker, holding an older observation of a different document,
  // settles it after this refresh read the row. The refresh must not keep
  // that document under its own newer observation.
  const caseNumber = "30 Cdo 600/2024";
  await ingest(withDocument(caseNumber, "page-v1"), canonical);
  const first = await storedRow(caseNumber);
  const packsBefore = transferred.length;

  const refreshed = await ingest(
    withDocument(caseNumber, "page-v2"),
    canonical,
    racingScopedDb(async (tx) => {
      await tx.execute(sql`
        UPDATE case_law_decisions
           SET content_hash = ${"f".repeat(64)},
               text_s3_key = text_s3_key || '.other'
         WHERE id = ${first.id}::uuid
      `);
    }),
  );
  const second = await storedRow(caseNumber);
  expect(second.observationOrder).toBe(String(refreshed));
  expect(second.contentHash).toBe(first.contentHash);
  expect(second.textKey).toBe(first.textKey);
  expect(second.mirrorStatus).toBe("settled");
  // Planned against what the row then held, so the document went back in.
  expect(transferred.length).toBeGreaterThan(packsBefore);
});

test("a directory jurisdiction's decision is written with the court id it states, and a printed-name one with the id its court reads as", async () => {
  const usa = (rawHash: string): IngestionResult =>
    plainTextIngestionResult({
      ...withDocument("No. 19-1392", rawHash),
      court: "Supreme Court of the United States",
      courtId: "scotus",
      country: "USA",
      language: "en",
      // The jurisdiction tells its language versions apart by the publisher's
      // document, so every decision of it names one.
      sourceDocumentId: "scotus-19-1392",
    });
  const courtIdOf = async (caseNumber: string) =>
    (
      await db
        .select({ courtId: caseLawDecisions.courtId })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.caseNumber, caseNumber))
    ).map(({ courtId }) => courtId);

  await ingest(usa("page-v1"), canonical);
  await ingest(withDocument("30 Cdo 900/2024", "page-v1"), canonical);
  expect(await courtIdOf("No. 19-1392")).toEqual(["scotus"]);
  expect(await courtIdOf("30 Cdo 900/2024")).toEqual(["NS"]);
  const usaRow = await storedRow("No. 19-1392");
  const czechRow = await storedRow("30 Cdo 900/2024");
  expect(await citationHeaders(usaRow.id)).toHaveLength(0);
  expect(await citationHeaders(czechRow.id)).toHaveLength(1);

  // A refresh that states the same court id is not a change of the row.
  const first = await storedRow("No. 19-1392");
  await ingest(usa("page-v2"), canonical);
  expect((await storedRow("No. 19-1392")).updatedAt).toBe(first.updatedAt);
  expect(await citationHeaders(usaRow.id)).toHaveLength(0);

  // A result that reaches the write path without its court id is an adapter
  // defect; nothing is written for it.
  const { courtId: _courtId, ...unresolved } = usa("page-v3");
  const rejection: unknown = await processDecision({
    input: plainTextIngestionResult({
      ...unresolved,
      caseNumber: "No. 20-1",
      sourceDocumentId: "scotus-20-1",
    }),
    observationOrder: 1000n,
    sourceId,
    scopedDb,
    observedAt: new Date(Date.UTC(2026, 8, 23, 13)),
    refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
    corpus: canonical,
  })
    .then((outcome) => (outcome.isErr() ? outcome.error : null))
    .catch((error: unknown) => error);
  expect(rejection).toMatchObject({
    message: expect.stringContaining(
      "Decision court identity rejected for USA: missing",
    ),
  });
  expect(await courtIdOf("No. 20-1")).toEqual([]);
});

test("an identity-changing USA refresh leaves its outgoing citation rows untouched", async () => {
  const decision = plainTextIngestionResult({
    ...withDocument("No. 19-1393", "page-v1"),
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: "USA",
    language: "en",
    sourceDocumentId: "scotus-19-1393",
  }) satisfies IngestionResult;
  await ingest(decision, canonical);
  const row =
    (
      await db
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.caseNumber, "No. 19-1393"))
    ).at(0) ?? expect.unreachable();
  const citationId = createSafeId<"caseLawCitation">();
  await db.insert(caseLawCitations).values({
    id: citationId,
    citingDecisionId: row.id,
    citationText: "347 U.S. 483",
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
    resolutionAttemptedAt: new Date("2026-09-23T12:00:00.000Z"),
  });

  await ingest(
    { ...decision, rawHash: "page-v2", decisionDate: "2024-03-02" },
    canonical,
  );

  const citation =
    (
      await db
        .select({
          resolutionStatus: caseLawCitations.resolutionStatus,
          resolutionAttemptedAt: caseLawCitations.resolutionAttemptedAt,
        })
        .from(caseLawCitations)
        .where(eq(caseLawCitations.id, citationId))
    ).at(0) ?? expect.unreachable();
  expect(citation).toEqual({
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
    resolutionAttemptedAt: new Date("2026-09-23T12:00:00.000Z"),
  });
});
