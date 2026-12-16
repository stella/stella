import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";

import { waitFor } from "@stll/test-kit";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import {
  type CorpusIndexDeleteTask,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import { CORPUS_INDEX_CONFIG_VERSION } from "@/api/lib/legal-search/corpus-index-config";
import {
  type CorpusProjectionCleanupSettlementLease,
  CorpusProjectionCleanupSettlementProof,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { coalescedCorpusProjectionDeleteBatch } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import { corpusProjectionRevisionsQuery } from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  type CorpusProjectionRevision,
  corpusRevisionClause,
} from "@/api/lib/legal-search/corpus-index-revision-clause";
import { polledSettlement } from "@/api/tests/helpers/corpus-settlement-verdict";

/**
 * A new revision appended beside an older revision of the same entity whose
 * exact delete the engine has committed but not yet applied, against the
 * engine itself:
 *
 * - while the old revision's split is immature the delete waits, and a read
 *   narrowed to the new revision (`corpusRevisionClause`, as stored-revision
 *   readers address the copy PostgreSQL names) finds only the new copy;
 * - the new revision's split is merged with the old one's, so the merge
 *   output carries the old split's lower delete opstamp and the delete is
 *   applied to a split holding both revisions of the entity;
 * - once applied, the old revision is gone, the new one's exact count is
 *   unchanged, and the delete settles.
 *
 * Opt-in like the other engine suites: STELLA_RUN_CORPUS_ENGINE_TESTS=true
 * with the pinned engine serving its REST API at the test endpoints. The
 * suite creates its own index; the runner gives it an engine and storage of
 * its own and removes both afterwards (`run-corpus-engine-suites.ts`).
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

// The runner gives the suite an engine of its own, so a fixed id is unique.
const INDEX_ID = "append_beside_delete_contract";
const OLD_REVISION = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000501",
);
const NEW_REVISION = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000502",
);
const LEASE_TOKEN = "0198e331-e578-7000-8000-000000000503";
/** One entity's documents; both revisions write the same ids. */
const DOCUMENT_IDS = ["decision-1:0", "decision-1:1", "decision-1:2"] as const;
/**
 * Long enough that the old split is still immature when the new revision is
 * appended and the delete is first judged, short enough for the suite.
 */
const MATURATION_PERIOD = "90s";
const MERGE_TIMEOUT_MS = 120_000;
/** Maturation of the merge output plus a delete pipeline poll or two. */
const SETTLE_TIMEOUT_MS = 360_000;
const POLL_MS = 2000;
const TEST_TIMEOUT_MS = 600_000;

const client = getCorpusIndexClient("q09");
const mutationBase = () =>
  envBase.CORPUS_INDEX_Q09_ENDPOINT ?? panic("engine endpoint is not set");

/** Every document of the entity at one revision, committed as its own split. */
const appendRevision = async (
  revision: CorpusProjectionRevision,
): Promise<void> => {
  const ndjson = DOCUMENT_IDS.map((documentId) =>
    JSON.stringify({ document_id: documentId, projection_revision: revision }),
  ).join("\n");
  const response = await fetch(
    `${mutationBase()}/api/v1/${INDEX_ID}/ingest?commit=force`,
    {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${ndjson}\n`,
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

const revisionHits = async (revision: CorpusProjectionRevision) =>
  await hitsOf(corpusProjectionRevisionsQuery([revision]));

/** The entity's first document as a reader of `revision` addresses it. */
const readerHits = async (revision: CorpusProjectionRevision) =>
  await hitsOf(
    corpusRevisionClause({
      clause: `document_id:"${DOCUMENT_IDS[0]}"`,
      field: "projection_revision",
      revision,
    }),
  );

const leaseFor = ({
  opstamp,
  createdAt,
}: CorpusIndexDeleteTask): CorpusProjectionCleanupSettlementLease => ({
  family: "case_law",
  generation: "case_law_v11",
  indexId: INDEX_ID,
  intentIds: [OLD_REVISION],
  deleteOpstamp: opstamp,
  deleteTaskCreatedAt: createdAt,
  leaseToken: LEASE_TOKEN,
});

/** One poll: undefined when the engine's read is worth asking again. */
const judge = async (task: CorpusIndexDeleteTask) => {
  const [verdict] = await CorpusProjectionCleanupSettlementProof.verifyAll({
    client,
    indexId: INDEX_ID,
    leases: [leaseFor(task)],
  });
  return polledSettlement(verdict);
};

/** Published splits and their document counts, read from the engine. */
const publishedSplitSizes = async (): Promise<number[]> => {
  const response = await fetch(
    `${mutationBase()}/api/v1/indexes/${INDEX_ID}/splits?split_states=Published`,
    { signal: AbortSignal.timeout(10_000) },
  );
  if (!response.ok) {
    return panic(`list splits ${String(response.status)}`);
  }
  const body: unknown = await response.json();
  const splits =
    typeof body === "object" && body !== null && "splits" in body
      ? body.splits
      : panic("split listing has no splits");
  if (!Array.isArray(splits)) {
    return panic("split listing is not a list");
  }
  return splits.map((split: unknown) =>
    typeof split === "object" &&
    split !== null &&
    "num_docs" in split &&
    typeof split.num_docs === "number"
      ? split.num_docs
      : panic("split has no document count"),
  );
};

describe.skipIf(!runEngineTests)(
  "a revision appended beside a committed delete of an older revision, against the pinned engine",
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
              { name: "projection_revision", type: "text", tokenizer: "raw" },
            ],
          },
          indexing_settings: {
            // Two splits of one level merge at once, and every split stays
            // immature for the maturation period, as v11's do for days.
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
      if (!response.ok) {
        panic(`create index ${String(response.status)}`);
      }
    }, TEST_TIMEOUT_MS);

    // timeout: the engine applies the delete only once the merged split
    // matures and its delete pipeline polls; `waitFor` bounds each wait.
    test(
      "the old revision's delete never reaches the new one, readers of the new one see it alone, and the delete settles",
      async () => {
        // A lost append that wrote its documents after all, then its exact
        // delete, committed while the split is immature.
        await appendRevision(OLD_REVISION);
        const task = await client.deleteByQuery(
          coalescedCorpusProjectionDeleteBatch(INDEX_ID, [OLD_REVISION]),
          "unobserved",
        );
        if (task.isErr()) {
          throw task.error;
        }
        const committed = await waitFor(async () => await judge(task.value), {
          description: "the committed delete to be judged",
          intervalMs: POLL_MS,
          timeoutMs: SETTLE_TIMEOUT_MS,
        });
        expect(committed.status).toBe("pending");
        if (committed.status === "pending") {
          expect(committed.reason).toBe("immature_split");
        }

        // The retry appends the same entity as a new revision.
        await appendRevision(NEW_REVISION);
        expect(await revisionHits(NEW_REVISION)).toBe(DOCUMENT_IDS.length);
        // Both copies are in the index; a reader of the new revision is
        // given only the new copy.
        expect(await hitsOf(`document_id:"${DOCUMENT_IDS[0]}"`)).toBe(2);
        expect(await readerHits(NEW_REVISION)).toBe(1);

        // The two splits merge: one split now holds both revisions, and it
        // carries the old split's delete opstamp.
        await waitFor(
          async () =>
            (await publishedSplitSizes()).includes(DOCUMENT_IDS.length * 2)
              ? true
              : undefined,
          {
            description: "the old and new splits to merge",
            intervalMs: POLL_MS,
            timeoutMs: MERGE_TIMEOUT_MS,
          },
        );

        const settled = await waitFor(
          async () => {
            const verdict = await judge(task.value);
            return verdict?.status === "verified" ? verdict : undefined;
          },
          {
            description: "the old revision's delete to settle",
            intervalMs: POLL_MS,
            timeoutMs: SETTLE_TIMEOUT_MS,
          },
        );
        expect(settled.status).toBe("verified");
        expect(await revisionHits(OLD_REVISION)).toBe(0);
        // The new revision's exact count is what it was at its append.
        expect(await revisionHits(NEW_REVISION)).toBe(DOCUMENT_IDS.length);
        expect(await hitsOf(`document_id:"${DOCUMENT_IDS[0]}"`)).toBe(1);
        expect(await readerHits(NEW_REVISION)).toBe(1);
      },
      TEST_TIMEOUT_MS,
    );
  },
);
