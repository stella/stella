import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { dbClock } from "@stll/test-kit/db";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  coalescedCorpusProjectionDeleteBatch,
  type CorpusProjectionDeleteRequest,
} from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { legislationProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  censusCorpusProjectionRevisions,
  corpusIndexAppendPublishDelayMs,
  corpusProjectionRevisionsQuery,
  deleteCorpusProjectionRevisions,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { drainCorpusProjectionProofs } from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import { corpusProjectionAppendPublishBarrier } from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import { CORPUS_PROJECTION_GENERATION_SCOPE } from "@/api/lib/legal-search/corpus-index-projection-scope";
import { writeCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import { ingestOutcomeOf } from "@/api/tests/helpers/corpus-index-ingest-outcome";
import { unpacedCorpusProjectionAppendPacer } from "@/api/tests/helpers/corpus-projection-append-pacer";
import { caughtUpShardPositions } from "@/api/tests/helpers/corpus-projection-publication";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const TARGET = { family: "legislation", generation: "legislation_v2" } as const;
const MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v2;
const PUBLISH_DELAY_MS = corpusIndexAppendPublishDelayMs(MANIFEST);
const SOURCE_ID = "0198e331-e578-7000-8000-0000000000c1";
const DOCUMENT_ID = "0198e331-e578-7000-8000-0000000000c2";
const EPOCH = 5n;
/** Large enough for three requests at the 8 MiB request cap. */
const TEXT = Array.from(
  { length: 19 },
  (_, index) => `${index}\n${"a".repeat(980_000)}\n\n`,
).join("");
const APPEND_START_IMMUTABLE =
  "corpus index append start is immutable once recorded";

const errorMessageChain = (error: unknown): string => {
  const messages: string[] = [];
  let current = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join(" | ");
};

const rejectionMessage = async (run: PromiseLike<unknown>): Promise<string> => {
  const [outcome] = await Promise.allSettled([run]);
  return outcome.status === "rejected"
    ? errorMessageChain(outcome.reason)
    : "no rejection";
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let fake: FakeS3;

const runInTransaction = async <TResult>(
  operation: (tx: Transaction) => Promise<TResult>,
): Promise<TResult> =>
  await db.transaction(async (tx) => await operation(testTransaction(tx)));

/**
 * One cycle, and the documents per revision its accepted parts queued: the
 * engine as a census after the barrier sees it, every queued part published.
 */
const runCycle = async (
  ingestQueuedBatch: (
    indexId: string,
    ndjson: string,
  ) => Promise<Result<void, CorpusIndexError>>,
) => {
  const published = new Map<string, number>();
  const result = await executeCorpusProjectionAppendCycle({
    runInTransaction,
    client: {
      ingestQueuedBatch: async ({ indexId, ndjson }) => {
        const ingested = await ingestQueuedBatch(indexId, ndjson);
        if (ingested.isErr()) {
          return ingestOutcomeOf(ingested);
        }
        for (const line of ndjson.split("\n")) {
          const { projection_revision } = JSON.parse(line);
          if (typeof projection_revision !== "string") {
            panic("Accepted document has no projection revision");
          }
          published.set(
            projection_revision,
            (published.get(projection_revision) ?? 0) + 1,
          );
        }
        return ingestOutcomeOf(ingested);
      },
    },
    pacer: unpacedCorpusProjectionAppendPacer(),
    family: TARGET.family,
    generation: TARGET.generation,
    scope: CORPUS_PROJECTION_GENERATION_SCOPE,
    limit: 1,
    fillWindowMs: 600_000,
    payloadReadConcurrency: 1,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
  });
  return { result, published };
};

/** The proof drain once every barrier recorded so far has passed. */
const drainPastBarrier = async (published: ReadonlyMap<string, number>) => {
  const row = (
    await db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM ${dbClock.fromNow(PUBLISH_DELAY_MS + 1000)}) * 1000)::float8 AS ms`,
    )
  ).rows.at(0);
  return await drainCorpusProjectionProofs({
    runInTransaction,
    client: {
      aggregate: async ({ query }) =>
        Result.ok({
          projection_revisions: {
            buckets: Array.from(published, ([key, doc_count]) => ({
              key,
              doc_count,
            })).filter(({ key }) => query.includes(`"${key}"`)),
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 0,
          },
        }),
      readIngestShardPositions: caughtUpShardPositions,
    },
    log: createCorpusProjectionPublicationLog(),
    family: TARGET.family,
    generation: TARGET.generation,
    scope: CORPUS_PROJECTION_GENERATION_SCOPE,
    testNow: new Date(row?.ms ?? panic("The database returned no clock")),
  });
};

beforeAll(
  async () => {
    fake = startFakeS3();
    client = await createTestPglite();
    await optOutOfCorpusProjectionSeedingGuard(client, {
      reason:
        "Exercises the projection store, executor and serving pipeline on canonical rows and desired states this suite stands up as fixtures; no desired writer runs here, and the writer suites keep the guard.",
    });
    db = drizzle({ client });
    await db.insert(corpusIndexGenerations).values({
      ...TARGET,
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(MANIFEST),
      status: "building",
    });
    await db.insert(legislationSources).values({
      id: toSafeId<"legislationSource">(SOURCE_ID),
      adapterKey: "multipart-test",
      name: "Multipart test",
      descriptor: null,
    });
    const written = (
      await writeCorpusDocument({
        documentId: DOCUMENT_ID,
        jurisdiction: "CZE",
        text: TEXT,
        sections: null,
        ast: null,
        stored: null,
      })
    ).unwrap();
    if (written.type !== "written") {
      panic("Seeded corpus payload was not written");
    }
    const row = {
      id: toSafeId<"legislationDocument">(DOCUMENT_ID),
      sourceId: toSafeId<"legislationSource">(SOURCE_ID),
      eli: "eli/cz/sb/2015/100",
      title: "Zákon č. 100/2015 Sb.",
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: "current",
      effectiveDate: "2016-01-01",
      versionValidFrom: "2016-01-01",
      versionValidTo: null,
      contentHash: written.written.contentHash,
      textS3Key: written.written.textKey,
      normalizedS3Key: written.written.sectionsKey,
      astS3Key: null,
      projectionEpoch: EPOCH,
    };
    expect(row.astS3Key).toBeNull();
    await db.insert(legislationDocuments).values(row);
    const descriptor = deriveCorpusIndexProjectionDescriptor(
      MANIFEST,
      legislationProjectionInputFromCanonical({
        documentId: row.id,
        sourceId: row.sourceId,
        jurisdiction: row.country,
        language: row.language,
        documentType: row.documentType,
        contentHash: row.contentHash,
        title: row.title,
        status: row.status,
        effectiveDate: row.effectiveDate,
        versionValidFrom: row.versionValidFrom,
        versionValidTo: row.versionValidTo,
        eli: row.eli,
        sourceDescriptor: null,
        ...EFFECTIVE_CONSOLIDATION,
      }),
    );
    if (descriptor.action !== "upsert") {
      panic("Seeded legislation row is not projectable");
    }
    await db.insert(corpusIndexProjectionStates).values({
      family: TARGET.family,
      generation: TARGET.generation,
      entityId: String(row.id),
      desiredAction: "upsert",
      desiredEpoch: EPOCH,
      desiredFingerprint: descriptor.fingerprint,
      desiredIndexId: descriptor.indexId,
    });
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
  fake.stop();
});

test("an oversized act without an AST commits all text passages after the last part", async () => {
  const accepted: Record<string, unknown>[][] = [];
  const partStarts: number[] = [];
  const { result, published } = await runCycle(async (_indexId, ndjson) => {
    accepted.push(
      ndjson.split("\n").map((line) => {
        const doc: Record<string, unknown> = JSON.parse(line);
        return doc;
      }),
    );
    const intent = await db
      .select({
        status: corpusIndexProjectionIntents.status,
        appendStartedAt: corpusIndexProjectionIntents.appendStartedAt,
      })
      .from(corpusIndexProjectionIntents);
    expect(intent.map(({ status }) => status)).toEqual(["append_started"]);
    partStarts.push(
      intent.at(0)?.appendStartedAt?.getTime() ??
        panic("A sent part has no recorded start"),
    );
    return Result.ok();
  });

  const documents = accepted.flat();
  expect(result.requestCount).toBeGreaterThanOrEqual(3);
  // Each part's start was recorded before it was sent, strictly later than
  // the part before it: the barrier always covers the last part sent.
  expect(partStarts).toHaveLength(result.requestCount);
  expect(partStarts).toEqual(
    partStarts.toSorted((left, right) => left - right),
  );
  expect(new Set(partStarts).size).toBe(partStarts.length);
  expect(result.accepted).toBe(1);
  expect(documents.length).toBeGreaterThan(1);
  expect(documents.map(({ text }) => text).join("")).toBe(TEXT);
  expect(documents.filter(({ is_opening }) => is_opening)).toHaveLength(1);
  expect(
    new Set(documents.map(({ projection_revision }) => projection_revision))
      .size,
  ).toBe(1);
  const readIntents = async () =>
    await db
      .select({
        status: corpusIndexProjectionIntents.status,
        expectedDocumentCount:
          corpusIndexProjectionIntents.expectedDocumentCount,
      })
      .from(corpusIndexProjectionIntents);
  // Recorded once, after the last part, with every part's documents.
  expect(await readIntents()).toEqual([
    { status: "append_committed", expectedDocumentCount: documents.length },
  ]);

  const proved = await drainPastBarrier(published);
  expect(proved).toMatchObject({ claimed: 1, applied: 1, censusFailures: [] });
  expect(await readIntents()).toEqual([
    { status: "applied", expectedDocumentCount: documents.length },
  ]);
});

/** Another law with the seeded text and its upsert state, queued for the next cycle. */
const queueLaw = async (id: string, eli: string) => {
  const original = await db
    .select()
    .from(legislationDocuments)
    .where(
      eq(legislationDocuments.id, toSafeId<"legislationDocument">(DOCUMENT_ID)),
    );
  const row = original.at(0) ?? panic("Missing seeded legislation row");
  await db.insert(legislationDocuments).values({
    ...row,
    id: toSafeId<"legislationDocument">(id),
    eli,
  });
  const descriptor = deriveCorpusIndexProjectionDescriptor(
    MANIFEST,
    legislationProjectionInputFromCanonical({
      documentId: toSafeId<"legislationDocument">(id),
      sourceId: row.sourceId,
      jurisdiction: row.country,
      language: row.language,
      documentType: row.documentType,
      contentHash: row.contentHash,
      title: row.title,
      status: row.status,
      effectiveDate: row.effectiveDate,
      versionValidFrom: row.versionValidFrom,
      versionValidTo: row.versionValidTo,
      eli,
      sourceDescriptor: null,
      ...EFFECTIVE_CONSOLIDATION,
    }),
  );
  if (descriptor.action !== "upsert") {
    return panic("Queued legislation row is not projectable");
  }
  await db.insert(corpusIndexProjectionStates).values({
    family: TARGET.family,
    generation: TARGET.generation,
    entityId: id,
    desiredAction: "upsert",
    desiredEpoch: EPOCH,
    desiredFingerprint: descriptor.fingerprint,
    desiredIndexId: descriptor.indexId,
  });
  return descriptor;
};

test.each([
  { failAt: 2, suffix: "c3" },
  { failAt: 3, suffix: "c4" },
])(
  "a failure at part $failAt sends the whole revision to cleanup behind that part's barrier",
  async ({ failAt, suffix }) => {
    // Each fixture is added only after the earlier revisions have left the
    // work queue, keeping this test's accepted rows distinct.
    const nextId = `0198e331-e578-7000-8000-0000000000${suffix}`;
    const eli = `eli/cz/sb/2015/10${failAt}`;
    const nextDescriptor = await queueLaw(nextId, eli);
    let accepted: Record<string, unknown>[] = [];
    const partStarts: Date[] = [];
    let calls = 0;
    const { result } = await runCycle(async (_indexId, ndjson) => {
      calls += 1;
      const started = await db
        .select({
          appendStartedAt: corpusIndexProjectionIntents.appendStartedAt,
        })
        .from(corpusIndexProjectionIntents)
        .where(eq(corpusIndexProjectionIntents.entityId, nextId));
      const start = started.at(0)?.appendStartedAt;
      if (start === null || start === undefined) {
        panic("Multipart request has no durable start");
      }
      partStarts.push(start);
      if (calls === failAt) {
        return Result.err(
          new CorpusIndexError({ message: `part ${failAt} failed` }),
        );
      }
      accepted.push(
        ...ndjson.split("\n").map((line) => {
          const doc: Record<string, unknown> = JSON.parse(line);
          return doc;
        }),
      );
      return Result.ok();
    });

    expect(calls).toBe(failAt);
    // Every part's start is strictly later than the one before it.
    for (const [index, start] of partStarts.entries()) {
      expect(start.getTime()).toBeGreaterThan(
        partStarts[index - 1]?.getTime() ?? -Infinity,
      );
    }
    expect(accepted.length).toBeGreaterThan(0);
    expect(result.status).toBe("append_unknown");
    expect(result.unknownCleanupPending).toBe(1);
    const intents = await db
      .select({
        entityId: corpusIndexProjectionIntents.entityId,
        status: corpusIndexProjectionIntents.status,
        expectedDocumentCount:
          corpusIndexProjectionIntents.expectedDocumentCount,
        appendStartedAt: corpusIndexProjectionIntents.appendStartedAt,
        cleanupNotBefore: corpusIndexProjectionIntents.cleanupNotBefore,
      })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.entityId, nextId));
    expect(intents).toHaveLength(1);
    expect(intents[0]?.status).toBe("cleanup_pending");
    expect(intents[0]?.expectedDocumentCount).toBeNull();
    // The barrier follows the last part sent, the one whose outcome is unknown.
    const lastSent = partStarts.at(-1) ?? panic("Missing last part start");
    expect(intents[0]?.appendStartedAt).toEqual(lastSent);
    expect(intents[0]?.cleanupNotBefore).toEqual(
      corpusProjectionAppendPublishBarrier(
        { type: "unknown", appendStartedAt: lastSent },
        MANIFEST,
      ),
    );

    const revision = toSafeId<"corpusIndexProjectionIntent">(
      String(accepted.at(0)?.["projection_revision"]),
    );
    const indexId = nextDescriptor.indexId;
    const indexed = {
      aggregate: async ({ query }: { query: string }) => {
        expect(query).toBe(corpusProjectionRevisionsQuery([revision]));
        return Result.ok({
          projection_revisions: {
            buckets:
              accepted.length === 0
                ? []
                : [{ key: revision, doc_count: accepted.length }],
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 0,
          },
        });
      },
      deleteByQuery: async (request: CorpusProjectionDeleteRequest) => {
        expect(request.indexId).toBe(indexId);
        expect(request.revisions).toEqual([revision]);
        expect(request.query).toBe(corpusProjectionRevisionsQuery([revision]));
        accepted = accepted.filter(
          ({ projection_revision }) => projection_revision !== revision,
        );
        return Result.ok({ opstamp: 1, createdAt: Temporal.Now.instant() });
      },
    };
    const beforeCleanup = await censusCorpusProjectionRevisions({
      client: indexed,
      indexId,
      revisions: [revision],
    });
    expect(
      beforeCleanup.isOk() && beforeCleanup.value.present[0]?.documentCount,
    ).toBeGreaterThan(0);
    const deleted = await deleteCorpusProjectionRevisions({
      client: indexed,
      request: coalescedCorpusProjectionDeleteBatch(indexId, [revision]),
    });
    expect(deleted.isOk()).toBe(true);
    const afterCleanup = await censusCorpusProjectionRevisions({
      client: indexed,
      indexId,
      revisions: [revision],
    });
    expect(afterCleanup).toEqual(
      Result.ok({ present: [], missing: [revision] }),
    );
  },
);

// Only the next part of a live multipart ingest revision moves its start, and
// only forward to the transaction's clock. Each refused write below is one
// statement on its own, run while the revision really is between parts.
test("no other write moves a recorded append start", async () => {
  const id = "0198e331-e578-7000-8000-0000000000c5";
  await queueLaw(id, "eli/cz/sb/2015/105");
  const refusals: Record<string, string> = {};
  let calls = 0;
  const { result } = await runCycle(async () => {
    calls += 1;
    if (calls > 1) {
      return Result.ok();
    }
    const attempt = async (name: string, set: ReturnType<typeof sql>) => {
      refusals[name] = await rejectionMessage(
        db.execute(
          sql`UPDATE corpus_index_projection_intents SET ${set} WHERE entity_id = ${id}`,
        ),
      );
    };
    await attempt(
      "backward",
      sql`append_started_at = append_started_at - interval '1 second'`,
    );
    await attempt("cleared", sql`append_started_at = NULL`);
    await attempt(
      "future",
      sql`append_started_at = clock_timestamp() + interval '1 hour'`,
    );
    await attempt(
      "another lease",
      sql`append_started_at = clock_timestamp(), lease_token = gen_random_uuid()`,
    );
    await attempt(
      "leaving the started state",
      sql`append_started_at = clock_timestamp(), status = 'cleanup_pending', lease_token = NULL, lease_expires_at = NULL, cleanup_not_before = clock_timestamp()`,
    );
    // A lease that ended before the new instant: shorten it, try, restore it
    // at its own precision.
    const { rows } = await db.execute<{ expiresAt: string | null }>(
      sql`SELECT lease_expires_at::text AS "expiresAt" FROM corpus_index_projection_intents WHERE entity_id = ${id}`,
    );
    const expiresAt =
      rows.at(0)?.expiresAt ?? panic("Started revision has no lease");
    await db.execute(
      sql`UPDATE corpus_index_projection_intents SET lease_expires_at = append_started_at + interval '1 millisecond' WHERE entity_id = ${id}`,
    );
    await attempt(
      "an expired lease",
      sql`append_started_at = clock_timestamp()`,
    );
    await db.execute(
      sql`UPDATE corpus_index_projection_intents SET lease_expires_at = ${expiresAt}::timestamptz WHERE entity_id = ${id}`,
    );
    return Result.ok();
  });
  expect(calls).toBeGreaterThanOrEqual(3);
  expect(result.accepted).toBe(1);
  for (const [name, message] of Object.entries(refusals)) {
    expect({ name, refused: message.includes(APPEND_START_IMMUTABLE) }).toEqual(
      { name, refused: true },
    );
  }
  expect(Object.keys(refusals)).toHaveLength(6);

  // A committed revision's start never moves again, under any lease.
  expect(
    await rejectionMessage(
      db.execute(
        sql`UPDATE corpus_index_projection_intents SET append_started_at = clock_timestamp() WHERE entity_id = ${id}`,
      ),
    ),
  ).toContain(APPEND_START_IMMUTABLE);
});
