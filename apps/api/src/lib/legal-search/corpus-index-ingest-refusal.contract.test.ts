import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  classifyCorpusIndexIngestAnswer,
  type CorpusIndexIngestOutcome,
  SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE,
} from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import { censusCorpusProjectionRevisions } from "@/api/lib/legal-search/corpus-index-projection-engine";
import { LIMITS } from "@/api/lib/limits";
import {
  corpusEngineMutationBase,
  createRawCorpusEngineIndex,
  waitForEveryShardPublished,
} from "@/api/tests/helpers/corpus-engine-publication";

/**
 * An ingest the engine refuses before persisting it, against the engine
 * itself. With its default limits one shard admits a burst of 50 MiB and
 * refills 5 MiB/s, so concurrent `wait_for` requests of the append ceiling
 * into one index draw instant 503 "no shards available" answers:
 *
 * - once every shard has published what it persisted, a census finds none
 *   of the documents of a request the client classifies as refused, and
 *   every document of an accepted one; answers it does not classify as
 *   refused are unknown outcomes and assert nothing;
 * - the client sends refused requests again, and no request's documents are
 *   counted more than once.
 *
 * Opt-in like the other engine suites: STELLA_RUN_CORPUS_ENGINE_TESTS=true
 * with the pinned engine serving its REST API at the test endpoints. Each
 * test creates its own index on the engine the runner gives the suite.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

/** Short, so `wait_for` answers within seconds; the limits are the engine's own. */
const COMMIT_TIMEOUT_SECS = 5;
/** More than twice one shard's burst at the append request ceiling. */
const BACKLOG_REQUESTS = 16;
const DOCUMENT_BODY = "x".repeat(64 * 1024);
const ADMIN_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 300_000;

/** Index ids of this run, so a rerun against the same engine starts fresh. */
const RUN = Bun.randomUUIDv7().replaceAll("-", "");

const client = getCorpusIndexClient("q09");

type BacklogRequest = {
  revision: ReturnType<typeof revisionOf>;
  ndjson: string;
  documents: number;
};

const revisionOf = (testIndex: number, request: number) =>
  toSafeId<"corpusIndexProjectionIntent">(
    `0198e331-e578-7000-8000-${String(700_000_000_000 + testIndex * 1000 + request).padStart(12, "0")}`,
  );

/** One request per revision, each as large as an append request may be. */
const backlog = (testIndex: number): BacklogRequest[] =>
  Array.from({ length: BACKLOG_REQUESTS }, (_unused, request) => {
    const revision = revisionOf(testIndex, request);
    const line = (document: number) =>
      JSON.stringify({
        document_id: `${revision}:${document}`,
        projection_revision: revision,
        body: DOCUMENT_BODY,
      });
    const documents = Math.floor(
      LIMITS.corpusIndexIngestMaxBytes / (line(0).length + 1),
    );
    const ndjson = `${Array.from({ length: documents }, (_line, document) => line(document)).join("\n")}\n`;
    return {
      revision,
      ndjson,
      documents,
    };
  });

const censusOf = async (indexId: string, requests: BacklogRequest[]) => {
  const census = await censusCorpusProjectionRevisions({
    client,
    indexId,
    revisions: requests.map(({ revision }) => revision),
  });
  if (census.isErr()) {
    return panic("census failed", census.error);
  }
  return new Map(
    census.value.present.map(({ revision, documentCount }) => [
      revision,
      documentCount,
    ]),
  );
};

const ingestAll = async (indexId: string, requests: BacklogRequest[]) => {
  const startedAtMs = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs();
  const outcomes = await Promise.all(
    requests.map(
      async ({ ndjson }): Promise<CorpusIndexIngestOutcome> =>
        await client.ingestCommittedBatch({
          indexId,
          ndjson,
          observer: "unobserved",
          commitTimeoutSecs: COMMIT_TIMEOUT_SECS,
        }),
    ),
  );
  return {
    outcomes,
    wallMs: Math.round(
      SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs() - startedAtMs,
    ),
  };
};

describe.skipIf(!runEngineTests)("corpus engine ingest refusals", () => {
  // timeout: a burst of 128 MiB, the engine's commit window and the wait
  // for every shard to publish what it persisted.
  test(
    "a burst the engine refuses persists nothing of the refused requests",
    async () => {
      const indexId = `ingest_refusal_raw_${RUN}`;
      await createRawCorpusEngineIndex(indexId, COMMIT_TIMEOUT_SECS);
      const requests = backlog(1);
      const answers = await Promise.all(
        requests.map(async (request) => {
          const sentAtMs = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs();
          const response = await fetch(
            `${corpusEngineMutationBase()}/api/v1/${indexId}/ingest?commit=wait_for`,
            {
              method: "POST",
              headers: { "content-type": "application/x-ndjson" },
              body: request.ndjson,
              signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
            },
          );
          const body = await response.text();
          return {
            request,
            status: response.status,
            body,
            elapsedMs: SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs() - sentAtMs,
          };
        }),
      );
      const classified = answers.map((answer) => ({
        ...answer,
        answer: classifyCorpusIndexIngestAnswer({
          ...answer,
          topology: "single_ingester",
        }),
      }));
      const statusMix = answers.map(({ status }) => status).join(",");
      // The fault has to be reached, or the rest proves nothing.
      expect({
        statusMix,
        refused: classified.some(({ answer }) => answer.type === "refused"),
      }).toEqual({ statusMix, refused: true });

      await waitForEveryShardPublished(indexId);
      const counts = await censusOf(indexId, requests);
      for (const { request, status, answer } of classified) {
        const found = counts.get(request.revision) ?? 0;
        if (status === 200) {
          expect({ status, found }).toEqual({
            status,
            found: request.documents,
          });
        } else if (answer.type === "refused") {
          expect({ status, found }).toEqual({ status, found: 0 });
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  // timeout: refusals are retried for up to 30 s per request before the
  // commit window.
  test(
    "refused requests sent again commit every request's documents exactly once",
    async () => {
      const indexId = `ingest_refusal_retried_${RUN}`;
      await createRawCorpusEngineIndex(indexId, COMMIT_TIMEOUT_SECS);
      const requests = backlog(2);
      const { outcomes, wallMs } = await ingestAll(indexId, requests);
      const refusals = outcomes.reduce(
        (total, { refusals: count }) => total + count,
        0,
      );
      console.info(
        `retried backlog: ${BACKLOG_REQUESTS} requests, ${wallMs} ms, ${refusals} refusals retried`,
      );
      // The retry has to have run, or nothing here was retried.
      expect(refusals).toBeGreaterThan(0);

      await waitForEveryShardPublished(indexId);
      const counts = await censusOf(indexId, requests);
      for (const [index, request] of requests.entries()) {
        const outcome = outcomes.at(index)?.type ?? panic("lost an outcome");
        const found = counts.get(request.revision) ?? 0;
        // Committed: exactly once. Refused: nothing. Failed: an unknown
        // outcome, which may have written, but never twice.
        switch (outcome) {
          case "committed":
            expect({ outcome, found }).toEqual({
              outcome,
              found: request.documents,
            });
            break;
          case "refused":
            expect({ outcome, found }).toEqual({ outcome, found: 0 });
            break;
          case "failed":
            expect(found).toBeLessThanOrEqual(request.documents);
            break;
          default:
            outcome satisfies never;
            panic(`Unhandled outcome: ${String(outcome)}`);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );
});
