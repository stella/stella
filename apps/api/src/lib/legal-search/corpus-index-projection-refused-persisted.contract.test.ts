import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { waitFor } from "@stll/test-kit";

import type { Transaction } from "@/api/db/root";
import {
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createCorpusIndexClientForTesting,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import { CORPUS_INDEX_CONFIG_VERSION } from "@/api/lib/legal-search/corpus-index-config";
import { CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE } from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import { requireCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import { censusSettledCorpusProjections } from "@/api/lib/legal-search/corpus-index-projection-census";
import {
  claimCorpusProjectionCleanupSettlementTx,
  claimCorpusProjectionCleanupTx,
  CorpusProjectionCleanupSettlementProof,
  recordCorpusProjectionDeleteTx,
  releaseCorpusProjectionCleanupSettlementTx,
  reopenCorpusProjectionCleanupTx,
  settleCorpusProjectionCleanupTx,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { coalescedCorpusProjectionDeleteBatch } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import {
  censusCorpusProjectionRevisions,
  corpusIndexAppendPublishDelayMs,
  deleteCorpusProjectionRevisions,
  proveCorpusProjectionRevisionsPresent,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  createCorpusProjectionPublicationLog,
  observeCorpusProjectionPublication,
} from "@/api/lib/legal-search/corpus-index-projection-publication";
import {
  abandonCorpusProjectionAppendTx,
  CORPUS_PROJECTION_LEASE_MAX_MS,
  type CorpusProjectionIntentLease,
  proveAcceptedCorpusProjectionAppendsTx,
  recordAcceptedCorpusProjectionAppendsTx,
  reserveCorpusProjectionIntentsTx,
  startCorpusProjectionAppendTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { corpusRevisionClause } from "@/api/lib/legal-search/corpus-index-revision-clause";
import { waitForEveryShardPublished } from "@/api/tests/helpers/corpus-engine-publication";
import {
  createCorpusFlipFixture,
  FLIP_V7 as V7,
  FLIP_V10 as V10,
  flipEntityId as entityId,
  flipRouteOf as routeOf,
} from "@/api/tests/helpers/corpus-flip-fixture";
import { corpusProjectionMigrationDdl } from "@/api/tests/helpers/corpus-projection-migration-ddl";
import { proofTimingAt } from "@/api/tests/helpers/corpus-projection-publication";
import { polledSettlement } from "@/api/tests/helpers/corpus-settlement-verdict";
import { installTestRefusal } from "@/api/tests/helpers/test-fetch";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * A refusal the engine's word got wrong, against the engine itself. The
 * transport delivers the request, the engine persists it, and the client is
 * answered with the engine's own refusal: the revision is withdrawn with no
 * delete owed, as a refusal is. Then:
 *
 * - the entity's next revision is appended and applied beside the stray
 *   copy, and a reader of the entity is given only the applied copy, never
 *   both;
 * - the absent census finds the withdrawn revision's documents and reopens
 *   its cleanup, whose exact delete settles once its split matures, after
 *   which none of it is left and the applied copy is whole.
 *
 * The generation stores the revision on every hit (`case_law_v10`), the
 * only kind that withdraws. Opt-in like the other engine suites:
 * STELLA_RUN_CORPUS_ENGINE_TESTS=true with the pinned engine at the test
 * endpoints; the suite owns its index.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const INDEX_ID = routeOf(V10);
const ENTITY = 4;
const STRAY = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-b000-000000000001",
);
const APPLIED = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-b000-000000000002",
);
const DOCUMENT_IDS = ["decision-4:0", "decision-4:1"] as const;
/** Short, so the stray split matures and its delete applies in the suite. */
const MATURATION_PERIOD = "30s";
const POLL_MS = 2000;
const SETTLE_TIMEOUT_MS = 360_000;
const TEST_TIMEOUT_MS = 600_000;

const client = getCorpusIndexClient("q09");

/**
 * The client that sends the refused batch. Its fault answers at once, so the
 * refusal arrives inside the engine's persist timeout by construction; on the
 * process clock a loaded runner could stretch that answer past the timeout
 * and the client would read it as a failure. On this virtual clock only the
 * refusal retry's own waits move time, and they move it instead of sleeping.
 */
const refusingClient = (() => {
  let virtualMs = 0;
  return createCorpusIndexClientForTesting("q09", {
    nowMs: () => virtualMs,
    sleep: async (milliseconds) => {
      virtualMs += milliseconds;
      await Promise.resolve();
    },
    random: () => 0.5,
  });
})();
const mutationBase = () =>
  envBase.CORPUS_INDEX_Q09_ENDPOINT ?? panic("engine endpoint is not set");

let pglite: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <T>(
  work: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

const fixture = createCorpusFlipFixture(runInTransaction);

const subject = {
  type: "subjects",
  entityIds: [toSafeId<"caseLawDecision">(entityId(ENTITY))],
} as const;

const ndjsonOf = (revision: string) =>
  `${DOCUMENT_IDS.map((documentId) =>
    JSON.stringify({ document_id: documentId, projection_revision: revision }),
  ).join("\n")}\n`;

const reserveAs = async (
  id: typeof STRAY,
): Promise<CorpusProjectionIntentLease> =>
  (
    await runInTransaction(
      async (tx) =>
        await reserveCorpusProjectionIntentsTx(tx, {
          family: "case_law",
          generation: V10,
          scope: subject,
          limit: 1,
          leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
          newIntentId: () => id,
        }),
    )
  ).at(0) ?? panic(`Expected ${id} to be reserved`);

const startAppend = async (lease: CorpusProjectionIntentLease) => {
  expect(
    await runInTransaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(tx, {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
        }),
    ),
  ).toBe("started");
};

/**
 * The transport fault: the stray revision's batch has already reached the
 * engine, which persisted it (`persistStray`), and every send of it is
 * answered with the engine's own refusal, the way a lost persist response
 * behind a remote ingester reads, so the client's retry ends refused.
 *
 * The answer comes back at once (`installTestRefusal`): the client reads a
 * refusal only inside the engine's persist timeout.
 */
const refuseStray = () =>
  installTestRefusal({
    refuses: ({ url, body }) =>
      url.pathname.endsWith(`/${INDEX_ID}/ingest`) && body.includes(STRAY),
    answer: () =>
      new Response(
        JSON.stringify({ message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE }),
        { status: 503 },
      ),
  });

/** The stray batch, persisted by the engine before the client's request. */
const persistStray = async () => {
  const persisted = await fetch(
    `${mutationBase()}/api/v1/${INDEX_ID}/ingest?commit=auto`,
    {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: ndjsonOf(STRAY),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!persisted.ok) {
    panic(`delivery ${String(persisted.status)}`);
  }
};

const countOf = async (revision: typeof STRAY): Promise<number> => {
  const census = await censusCorpusProjectionRevisions({
    client,
    indexId: INDEX_ID,
    revisions: [revision],
  });
  if (census.isErr()) {
    return panic("census failed", census.error);
  }
  return census.value.present.at(0)?.documentCount ?? 0;
};

/** What a reader of the entity is given: the copy its state names. */
const readerHits = async (revision: typeof STRAY): Promise<number> => {
  const searched = await client.search({
    observer: "unobserved",
    indexId: INDEX_ID,
    query: corpusRevisionClause({
      clause: `document_id:"${DOCUMENT_IDS[0]}"`,
      field: "projection_revision",
      revision,
    }),
    maxHits: 0,
  });
  if (searched.isErr()) {
    return panic("search failed", searched.error);
  }
  return searched.value.numHits;
};

const statusOf = async (revision: typeof STRAY) =>
  (
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, revision))
  ).at(0)?.status ?? panic(`No row for ${revision}`);

describe.skipIf(!runEngineTests)(
  "a refusal the engine's word got wrong, against the pinned engine",
  () => {
    // timeout: builds a PGlite schema and creates the route's index.
    beforeAll(async () => {
      pglite = await createTestPglite();
      db = drizzle({ client: pglite });
      for (const ddl of await corpusProjectionMigrationDdl()) {
        // db-await-in-loop: DDL applies in migration order
        await db.execute(sql.raw(ddl));
      }
      fixture.reset();
      await fixture.readyPair();
      await fixture.seedShown(V7, ENTITY);
      await db.insert(corpusIndexProjectionStates).values({
        family: "case_law",
        generation: V10,
        entityId: entityId(ENTITY),
        desiredAction: "upsert",
        desiredEpoch: 1n,
        desiredFingerprint: "1".padStart(64, "0"),
        desiredIndexId: INDEX_ID,
      });
      const created = await fetch(`${mutationBase()}/api/v1/indexes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: CORPUS_INDEX_CONFIG_VERSION,
          index_id: INDEX_ID,
          doc_mapping: {
            mode: "strict",
            field_mappings: [
              { name: "document_id", type: "text", tokenizer: "raw" },
              {
                name: "projection_revision",
                type: "text",
                tokenizer: "raw",
                fast: true,
              },
            ],
          },
          indexing_settings: {
            commit_timeout_secs: 5,
            merge_policy: {
              type: "stable_log",
              maturation_period: MATURATION_PERIOD,
              merge_factor: 2,
              max_merge_factor: 2,
            },
          },
          search_settings: { default_search_fields: ["document_id"] },
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!created.ok) {
        panic(`create index ${String(created.status)}`);
      }
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      await pglite.close();
    });

    // timeout: the stray copy's delete applies only once its split matures
    // and the engine's delete pipeline polls; `waitFor` bounds the wait.
    test(
      "the stray copy is never given to a reader beside the applied one, and its cleanup leaves none of it",
      async () => {
        // The refused request: persisted all the same.
        const stray = await reserveAs(STRAY);
        await startAppend(stray);
        await persistStray();
        const fault = refuseStray();
        const refused = await refusingClient
          .ingestQueuedBatch({
            indexId: INDEX_ID,
            ndjson: ndjsonOf(STRAY),
            observer: "unobserved",
          })
          .finally(fault.restore);
        expect(refused.type).toBe("refused");
        await waitForEveryShardPublished(INDEX_ID);
        expect(
          await runInTransaction(
            async (tx) =>
              await abandonCorpusProjectionAppendTx(tx, {
                intentId: stray.intentId,
                leaseToken: stray.leaseToken,
                errorMessage: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
                exit: { type: "refused" },
              }),
          ),
        ).toEqual({ status: "withdrawn" });
        expect(await countOf(STRAY)).toBe(DOCUMENT_IDS.length);

        // The next revision is appended beside it and applied, once the
        // entity's uncharged retry is due.
        await db
          .update(corpusIndexProjectionStates)
          .set({ retryNotBefore: new Date(0) })
          .where(
            and(
              eq(corpusIndexProjectionStates.generation, V10),
              eq(corpusIndexProjectionStates.entityId, entityId(ENTITY)),
            ),
          );
        const next = await reserveAs(APPLIED);
        await startAppend(next);
        const ingested = await client.ingestQueuedBatch({
          indexId: INDEX_ID,
          ndjson: ndjsonOf(APPLIED),
          observer: "unobserved",
        });
        expect(ingested.type).toBe("committed");
        await waitForEveryShardPublished(INDEX_ID);
        await runInTransaction(
          async (tx) =>
            await recordAcceptedCorpusProjectionAppendsTx(tx, {
              accepted: [
                {
                  intentId: next.intentId,
                  leaseToken: next.leaseToken,
                  documentCount: DOCUMENT_IDS.length,
                },
              ],
              delivery: { type: "ingest_api" },
            }),
        );
        // Read after the acceptance and before the census: every shard has
        // published what it was written, so the acceptance is final.
        const publication = await observeCorpusProjectionPublication({
          runInTransaction,
          client,
          log: createCorpusProjectionPublicationLog(),
          indexId: INDEX_ID,
          publishDelayMs: corpusIndexAppendPublishDelayMs(
            requireCorpusIndexManifest("case_law", V10),
          ),
        });
        expect(publication.type).toBe("published_through");
        const proof = await proveCorpusProjectionRevisionsPresent({
          client,
          indexId: INDEX_ID,
          expected: [{ revision: APPLIED, documentCount: DOCUMENT_IDS.length }],
        });
        if (proof.isErr()) {
          throw proof.error;
        }
        const applied = await runInTransaction(
          async (tx) =>
            await proveAcceptedCorpusProjectionAppendsTx(tx, {
              indexId: INDEX_ID,
              census: proof.value,
              timing: await proofTimingAt(tx, { publication }),
            }),
        );
        expect(applied.map(({ status }) => status)).toEqual(["applied"]);
        const [state] = await db
          .select({ applied: corpusIndexProjectionStates.appliedRevision })
          .from(corpusIndexProjectionStates)
          .where(
            and(
              eq(corpusIndexProjectionStates.generation, V10),
              eq(corpusIndexProjectionStates.entityId, entityId(ENTITY)),
            ),
          );
        expect(state?.applied).toBe(APPLIED);
        // Both copies are in the index; a reader is given only the one the
        // state names.
        expect(await readerHits(APPLIED)).toBe(1);

        // The absent census sees the withdrawn revision and reopens it.
        const census = await censusSettledCorpusProjections({
          runInTransaction,
          client,
          family: "case_law",
          generation: V10,
          indexId: INDEX_ID,
          after: null,
          limit: 8,
        });
        if (census.isErr()) {
          throw census.error;
        }
        expect(census.value.driftRevisions).toEqual([STRAY]);
        await runInTransaction(
          async (tx) =>
            await reopenCorpusProjectionCleanupTx(tx, {
              intentIds: [STRAY],
              indexId: INDEX_ID,
              errorMessage: "withdrawn revision observed in the index",
            }),
        );
        expect(await statusOf(STRAY)).toBe("cleanup_pending");

        // Its exact delete is issued and settles; nothing of it is left.
        const claimed = await runInTransaction(
          async (tx) =>
            await claimCorpusProjectionCleanupTx(tx, {
              family: "case_law",
              generation: V10,
              scope: subject,
              indexId: INDEX_ID,
              limit: 8,
              leaseMs: 60_000,
            }),
        );
        const lease =
          claimed.leases.find(({ intentId }) => intentId === STRAY) ??
          panic("Expected the stray cleanup to be claimed");
        const task = await deleteCorpusProjectionRevisions({
          client,
          request: coalescedCorpusProjectionDeleteBatch(INDEX_ID, [STRAY]),
        });
        if (task.isErr()) {
          throw task.error;
        }
        await runInTransaction(
          async (tx) =>
            await recordCorpusProjectionDeleteTx(tx, {
              intentIds: [STRAY],
              indexId: INDEX_ID,
              leaseToken: lease.leaseToken,
              deleteOpstamp: task.value.opstamp,
              deleteTaskCreatedAt: task.value.createdAt,
            }),
        );
        await waitFor(
          async () => {
            const leases = await runInTransaction(
              async (tx) =>
                await claimCorpusProjectionCleanupSettlementTx(tx, {
                  family: "case_law",
                  generation: V10,
                  indexId: INDEX_ID,
                  limit: 8,
                  taskLimit: 8,
                  leaseMs: 60_000,
                }),
            );
            const verdicts =
              await CorpusProjectionCleanupSettlementProof.verifyAll({
                client,
                indexId: INDEX_ID,
                leases,
              });
            let settled = false;
            for (const polled of verdicts) {
              const { lease: held } = polled;
              const verdict = polledSettlement(polled);
              if (verdict?.status === "verified") {
                // db-await-in-loop: one settlement per verified lease
                await runInTransaction(
                  async (tx) =>
                    await settleCorpusProjectionCleanupTx(tx, {
                      proof: verdict.proof,
                    }),
                );
                settled = true;
              } else {
                // db-await-in-loop: one release per pending lease
                await runInTransaction(
                  async (tx) =>
                    await releaseCorpusProjectionCleanupSettlementTx(tx, {
                      lease: held,
                    }),
                );
              }
            }
            return settled ? true : undefined;
          },
          {
            description: "the stray copy's delete to settle",
            intervalMs: POLL_MS,
            timeoutMs: SETTLE_TIMEOUT_MS,
          },
        );
        expect(await statusOf(STRAY)).toBe("settled");
        expect(await countOf(STRAY)).toBe(0);
        expect(await countOf(APPLIED)).toBe(DOCUMENT_IDS.length);
        expect(await readerHits(APPLIED)).toBe(1);
      },
      TEST_TIMEOUT_MS,
    );
  },
);
