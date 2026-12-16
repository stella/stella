import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";

import { waitFor } from "@stll/test-kit";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import {
  type CorpusIndexDeleteTask,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_CONFIG_VERSION,
  corpusIndexReplacementGapBoundMs,
} from "@/api/lib/legal-search/corpus-index-config";
import { SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE } from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import {
  type CorpusProjectionCleanupSettlementLease,
  CorpusProjectionCleanupSettlementProof,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { coalescedCorpusProjectionDeleteBatch } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import {
  type CorpusProjectionRevision,
  corpusRevisionClause,
} from "@/api/lib/legal-search/corpus-index-revision-clause";

/**
 * The not-found window of erase, then append, against the engine itself: a
 * generation whose hits do not carry their revision replaces an entity's copy
 * by deleting the old revision, waiting for the delete to settle, and only
 * then appending the new one, so the index never holds two copies.
 *
 * Each sample measures from the old revision's delete request to the new
 * revision being found by a reader narrowed to it, with the settlement judged
 * and readability polled once per loop turn. Half the samples delete a copy
 * whose split is still immature, the worst case; half wait until it matured,
 * as a copy held for days has. The suite prints p50 and p95 for each and holds
 * every sample to the shared bound (`corpusIndexReplacementGapBoundMs`) at the
 * index's own maturation, publish delay and turn, and at a tight delete
 * allowance, so the bound fails well before any wait times out.
 *
 * Opt-in like the other engine suites: STELLA_RUN_CORPUS_ENGINE_TESTS=true
 * with the pinned engine serving its REST API at the test endpoints. The
 * suite creates its own index; the runner gives it an engine and storage of
 * its own and removes both afterwards (`run-corpus-engine-suites.ts`).
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

// The runner gives the suite an engine of its own, so a fixed id is unique.
const INDEX_ID = "replacement_gap_contract";
/** A test-only maturation, so a sample does not wait out the generations' hours. */
const MATURATION_PERIOD = "30s";
const MATURATION_MS = 30_000;
/** A short commit window stands in for the generation's. */
const COMMIT_TIMEOUT_SECS = 5;
/** The commit window plus the projection's margin, as its publish delay. */
const PUBLISH_DELAY_MS = COMMIT_TIMEOUT_SECS * 1000 + 5000;
/** How often the measured loop judges a settlement and polls a reader. */
const LOOP_TURN_MS = 2000;
const SAMPLES_PER_CASE = 6;
const WAIT_TIMEOUT_MS = 480_000;
const TEST_TIMEOUT_MS = 900_000;

/**
 * What this suite allows the engine to apply a delete in once the split has
 * matured: its delete pipeline polls for work about once a minute, so two
 * polls and the split's rewrite, with room. The production allowance
 * (`CORPUS_INDEX_DELETE_APPLY_ALLOWANCE_MS`) is far wider; this one is tight
 * enough that a pipeline minutes slower fails here.
 */
const ENGINE_DELETE_APPLY_ALLOWANCE_MS = 150_000;

const GAP_BOUND_MS = corpusIndexReplacementGapBoundMs({
  // Counted from the delete request, so after any read grace and coalescing.
  readGraceMs: 0,
  deleteCoalesceWindowMs: 0,
  maturationMs: MATURATION_MS,
  deleteApplyAllowanceMs: ENGINE_DELETE_APPLY_ALLOWANCE_MS,
  publishDelayMs: PUBLISH_DELAY_MS,
  loopTurnMs: LOOP_TURN_MS,
});

const client = getCorpusIndexClient("q09");
/** The engine runs on wall time, so the gap is measured on it. */
const clock = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE;
const mutationBase = () =>
  envBase.CORPUS_INDEX_Q09_ENDPOINT ?? panic("engine endpoint is not set");

const revisionOf = (sample: number, copy: "old" | "new") =>
  toSafeId<"corpusIndexProjectionIntent">(
    `0198e331-e578-7000-8000-${String(sample * 2 + (copy === "old" ? 0 : 1)).padStart(12, "0")}`,
  );
const documentOf = (sample: number) => `entity-${String(sample)}:0`;

/**
 * One entity's document at one revision, published as its own split: at once
 * (`force`) for the copies the samples start from, behind the commit window
 * (`wait_for`) for a replacement, as the projection's appends are.
 */
const appendRevision = async (
  sample: number,
  revision: CorpusProjectionRevision,
  commit: "force" | "wait_for",
): Promise<void> => {
  const response = await fetch(
    `${mutationBase()}/api/v1/${INDEX_ID}/ingest?commit=${commit}`,
    {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${JSON.stringify({ document_id: documentOf(sample), projection_revision: revision })}\n`,
      signal: AbortSignal.timeout(60_000),
    },
  );
  if (!response.ok) {
    panic(`ingest ${String(response.status)}`);
  }
};

const hitsOf = async (query: string): Promise<number> => {
  const result = await client.search({
    indexId: INDEX_ID,
    query,
    maxHits: 0,
    observer: "unobserved",
  });
  if (result.isErr()) {
    return panic("search failed", result.error);
  }
  return result.value.numHits;
};

/** The entity's document as a reader of `revision` addresses it. */
const readerHits = async (sample: number, revision: CorpusProjectionRevision) =>
  await hitsOf(
    corpusRevisionClause({
      clause: `document_id:"${documentOf(sample)}"`,
      field: "projection_revision",
      revision,
    }),
  );

const leaseFor = (
  revision: CorpusProjectionRevision,
  { opstamp, createdAt }: CorpusIndexDeleteTask,
): CorpusProjectionCleanupSettlementLease => ({
  family: "legislation",
  generation: "legislation_v2",
  indexId: INDEX_ID,
  intentIds: [revision],
  deleteOpstamp: opstamp,
  deleteTaskCreatedAt: createdAt,
  leaseToken: `0198e331-e578-7000-9000-${String(opstamp).padStart(12, "0")}`,
});

const settled = async (
  revision: CorpusProjectionRevision,
  task: CorpusIndexDeleteTask,
): Promise<boolean> => {
  const verdict = (
    await CorpusProjectionCleanupSettlementProof.verifyAll({
      client,
      indexId: INDEX_ID,
      leases: [leaseFor(revision, task)],
    })
  ).at(0);
  if (verdict === undefined) {
    return panic("Expected one settlement verdict");
  }
  if (verdict.result.isErr()) {
    const { error } = verdict.result;
    if (error.reach !== "listing_changed") {
      return panic(`Settlement read failed: ${error.message}`, error);
    }
    // The engine replaces the samples' splits one after another, and a split
    // list that changes under the read proves nothing yet: ask again. The
    // turn counts towards the gap, so the bound still holds it to account.
    console.info(`settlement not read: ${error.message}`);
    return false;
  }
  return verdict.result.value.status === "verified";
};

/**
 * Erase, then append, for one sample: the gap from the old revision's delete
 * request to a reader finding the new revision, in milliseconds.
 */
const replace = async (sample: number): Promise<number> => {
  const old = revisionOf(sample, "old");
  const fresh = revisionOf(sample, "new");
  const requestedAt = clock.nowMs();
  const task = await client.deleteByQuery(
    coalescedCorpusProjectionDeleteBatch(INDEX_ID, [old]),
    "unobserved",
  );
  if (task.isErr()) {
    throw task.error;
  }
  // timeout: the delete waits for the split to mature and for the engine's
  // delete pipeline; `waitFor` bounds it.
  await waitFor(
    async () => ((await settled(old, task.value)) ? true : undefined),
    {
      description: `the delete of sample ${String(sample)} to settle`,
      intervalMs: LOOP_TURN_MS,
      timeoutMs: WAIT_TIMEOUT_MS,
    },
  );
  expect(await readerHits(sample, old)).toBe(0);
  await appendRevision(sample, fresh, "wait_for");
  await waitFor(
    async () => ((await readerHits(sample, fresh)) === 1 ? true : undefined),
    {
      description: `sample ${String(sample)}'s replacement to be readable`,
      intervalMs: LOOP_TURN_MS,
      timeoutMs: WAIT_TIMEOUT_MS,
    },
  );
  const gapMs = clock.nowMs() - requestedAt;
  // Never two copies: the entity's document is in the index once.
  expect(await hitsOf(`document_id:"${documentOf(sample)}"`)).toBe(1);
  return gapMs;
};

/** The nearest-rank percentile of `values`. */
const percentile = (values: readonly number[], p: number): number => {
  const sorted = values.toSorted((left, right) => left - right);
  return (
    sorted.at(Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)) ??
    panic("No samples to rank")
  );
};

const report = (label: string, gaps: readonly number[]) =>
  `${label}: p50 ${String(Math.round(percentile(gaps, 50)))} ms, p95 ${String(Math.round(percentile(gaps, 95)))} ms over ${String(gaps.length)} samples`;

describe.skipIf(!runEngineTests)(
  "a query_only replacement's not-found window, erase then append, against the pinned engine",
  () => {
    // timeout: creating an index on a cold engine has no signal to await.
    beforeAll(async () => {
      const response = await fetch(`${mutationBase()}/api/v1/indexes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: CORPUS_INDEX_CONFIG_VERSION,
          index_id: INDEX_ID,
          doc_mapping: {
            mode: "strict",
            field_mappings: [
              { name: "document_id", type: "text", tokenizer: "raw" },
              // Indexed for exact deletes and reads, not stored: hits do not
              // carry their revision, as in a query_only generation.
              {
                name: "projection_revision",
                type: "text",
                tokenizer: "raw",
                stored: false,
              },
            ],
          },
          indexing_settings: {
            commit_timeout_secs: COMMIT_TIMEOUT_SECS,
            // No merges, so each sample's delete waits on its own split's
            // maturity alone.
            merge_policy: {
              type: "stable_log",
              maturation_period: MATURATION_PERIOD,
              merge_factor: 100,
              max_merge_factor: 100,
            },
          },
          search_settings: { default_search_fields: ["document_id"] },
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        panic(`create index ${String(response.status)}`);
      }
    }, TEST_TIMEOUT_MS);

    // timeout: every sample waits for its delete to settle against the engine
    // (split maturation plus its delete pipeline); `waitFor` bounds each wait.
    test(
      "the gap from a delete request to a readable replacement stays within the bound, and the index never holds two copies",
      async () => {
        const immature = Array.from(
          { length: SAMPLES_PER_CASE },
          (_, index) => index,
        );
        const mature = Array.from(
          { length: SAMPLES_PER_CASE },
          (_, index) => SAMPLES_PER_CASE + index,
        );
        for (const sample of [...mature, ...immature]) {
          // db-await-in-loop: one published split per sample, in order
          await appendRevision(sample, revisionOf(sample, "old"), "force");
        }
        // Immature copies are replaced at once; mature ones once their split
        // matured, as a copy held for days is.
        const immatureGaps = Promise.all(immature.map(replace));
        await clock.sleep(MATURATION_MS);
        const matureGaps = await Promise.all(mature.map(replace));
        const gaps = { immature: await immatureGaps, mature: matureGaps };
        console.info(
          [
            report("immature split", gaps.immature),
            report("mature split", gaps.mature),
            report("all", [...gaps.immature, ...gaps.mature]),
            `bound ${String(GAP_BOUND_MS)} ms at a ${MATURATION_PERIOD} maturation, ${String(ENGINE_DELETE_APPLY_ALLOWANCE_MS)} ms delete allowance, ${String(PUBLISH_DELAY_MS)} ms publish delay and ${String(LOOP_TURN_MS)} ms turn`,
          ].join("\n"),
        );
        for (const gap of [...gaps.immature, ...gaps.mature]) {
          expect(gap).toBeLessThanOrEqual(GAP_BOUND_MS);
        }
      },
      TEST_TIMEOUT_MS,
    );
  },
);
