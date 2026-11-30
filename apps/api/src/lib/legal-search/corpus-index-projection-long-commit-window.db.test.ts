/**
 * A generation with a long commit window still fills its append requests,
 * driven through the exported cycle rather than a replica of its loop.
 *
 * A reservation lease shorter than the flush margin puts every tail inside
 * it from the moment it is reserved, so the cycle would flush its first
 * revision and stop: one revision per request, each paying a batch start and
 * an ingest round trip. The cycle derives its lease from the margin plus the
 * caller's fill window, so even the shortest fill window lets one request
 * carry every revision it reserved.
 *
 * Payloads are served by the in-process object store, so the reads, the
 * decode and the build are the real ones.
 */

import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { dbClock } from "@stll/test-kit/db";

import type { Transaction } from "@/api/db/root";
import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { legislationProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { corpusIndexAppendPublishDelayMs } from "@/api/lib/legal-search/corpus-index-projection-engine";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { drainCorpusProjectionProofs } from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import { CORPUS_PROJECTION_GENERATION_SCOPE } from "@/api/lib/legal-search/corpus-index-projection-scope";
import { CORPUS_PROJECTION_LEASE_MIN_MS } from "@/api/lib/legal-search/corpus-index-projection-store";
import { writeCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import { committedIngest } from "@/api/tests/helpers/corpus-index-ingest-outcome";
import { unpacedCorpusProjectionAppendPacer } from "@/api/tests/helpers/corpus-projection-append-pacer";
import { caughtUpShardPositions } from "@/api/tests/helpers/corpus-projection-publication";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const TARGET = {
  family: "legislation",
  generation: "legislation_v3",
} as const;
const MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v3;
const PUBLISH_DELAY_MS = corpusIndexAppendPublishDelayMs(MANIFEST);
const SOURCE_ID = "0198e331-e578-7000-8000-0000000000b1";
const REVISIONS = 6;
const EPOCH = 4n;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let fake: FakeS3;
const ingested: number[] = [];

const runInTransaction = async <TResult>(
  operation: (tx: Transaction) => Promise<TResult>,
): Promise<TResult> =>
  await db.transaction(
    async (tx) => await operation(asTestRaw<Transaction>(tx)),
  );

const documentId = (index: number): string =>
  `0198e331-e578-7000-8000-0000000002${String(index).padStart(2, "0")}`;

/**
 * A row whose payload really is in the object store, so the cycle's read,
 * decode and build are the production ones.
 */
const seedDocumentRow = async (index: number) => {
  const id = documentId(index);
  const written = (
    await writeCorpusDocument({
      documentId: id,
      jurisdiction: "CZE",
      text: `Zákon číslo ${index}. `.repeat(40),
      sections: null,
      ast: null,
      stored: null,
    })
  ).unwrap();
  if (written.type !== "written") {
    return panic("Seeded corpus payload was not written");
  }
  return {
    id: toSafeId<"legislationDocument">(id),
    sourceId: toSafeId<"legislationSource">(SOURCE_ID),
    eli: `eli/cz/sb/2013/${100 + index}`,
    title: `Zákon č. ${100 + index}/2013 Sb.`,
    country: "CZE",
    language: "cs",
    documentType: "act",
    status: "current",
    effectiveDate: "2014-01-01",
    versionValidFrom: "2014-01-01",
    versionValidTo: null,
    contentHash: written.written.contentHash,
    textS3Key: written.written.textKey,
    normalizedS3Key: written.written.sectionsKey,
    astS3Key: written.written.astKey,
    projectionEpoch: EPOCH,
  };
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
      adapterKey: "long-window-collection",
      name: "Long commit window collection",
      descriptor: null,
    });

    const rows = [];
    for (const index of Array.from({ length: REVISIONS }, (_u, i) => i)) {
      rows.push(await seedDocumentRow(index));
    }
    await db.insert(legislationDocuments).values(rows);

    await db.insert(corpusIndexProjectionStates).values(
      rows.map((row) => {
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
          return panic("Seeded legislation row is not projectable");
        }
        return {
          family: TARGET.family,
          generation: TARGET.generation,
          entityId: String(row.id),
          desiredAction: "upsert" as const,
          desiredEpoch: EPOCH,
          desiredFingerprint: descriptor.fingerprint,
          desiredIndexId: descriptor.indexId,
        };
      }),
    );
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
  fake.stop();
});

/** The database clock past every barrier recorded so far. */
const pastBarrier = async () => {
  const row = (
    await db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM ${dbClock.fromNow(PUBLISH_DELAY_MS + 1000)}) * 1000)::float8 AS ms`,
    )
  ).rows.at(0);
  return new Date(row?.ms ?? panic("The database returned no clock"));
};

test("a long commit window fills one request with every reserved revision", async () => {
  // The engine as the proof sees it after the barrier: every queued
  // document published.
  const revisionCounts = new Map<string, number>();
  const result = await executeCorpusProjectionAppendCycle({
    runInTransaction,
    client: {
      ingestQueuedBatch: async ({ ndjson }) => {
        const lines = ndjson.split("\n");
        ingested.push(lines.length);
        for (const line of lines) {
          const { projection_revision } = JSON.parse(line);
          if (typeof projection_revision !== "string") {
            panic("Accepted document has no projection revision");
          }
          revisionCounts.set(
            projection_revision,
            (revisionCounts.get(projection_revision) ?? 0) + 1,
          );
        }
        return await Promise.resolve(committedIngest());
      },
    },
    pacer: unpacedCorpusProjectionAppendPacer(),
    family: TARGET.family,
    generation: TARGET.generation,
    scope: CORPUS_PROJECTION_GENERATION_SCOPE,
    limit: REVISIONS,
    // The shortest fill window: the lease still covers the flush margin, so
    // buffering is not margin-led from the first revision.
    fillWindowMs: CORPUS_PROJECTION_LEASE_MIN_MS,
    payloadReadConcurrency: 2,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
  });

  expect(result.reserved).toBe(REVISIONS);
  // One request carrying every revision, not one request per revision.
  expect(result.requestCount).toBe(1);
  expect(ingested).toEqual([REVISIONS]);
  expect(result.accepted).toBe(REVISIONS);
  expect(result.cancelled).toBe(0);
  expect(
    (
      await db
        .select({ status: corpusIndexProjectionIntents.status })
        .from(corpusIndexProjectionIntents)
    ).map(({ status }) => status),
  ).toEqual(Array.from({ length: REVISIONS }, () => "append_committed"));

  const proved = await drainCorpusProjectionProofs({
    runInTransaction,
    client: {
      aggregate: async ({ query }) =>
        Result.ok({
          projection_revisions: {
            buckets: Array.from(revisionCounts, ([key, doc_count]) => ({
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
    testNow: await pastBarrier(),
  });
  expect(proved).toMatchObject({
    status: "idle",
    claimed: REVISIONS,
    applied: REVISIONS,
    censusFailures: [],
  });
});
