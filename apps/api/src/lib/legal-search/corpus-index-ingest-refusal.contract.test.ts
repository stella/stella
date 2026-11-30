import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { CORPUS_INDEX_CONFIG_VERSION } from "@/api/lib/legal-search/corpus-index-config";
import {
  classifyCorpusIndexIngestAnswer,
  CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
  CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS,
  type CorpusIndexIngestOutcome,
  SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE,
} from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import { censusCorpusProjectionRevisions } from "@/api/lib/legal-search/corpus-index-projection-engine";
import { LIMITS } from "@/api/lib/limits";

/**
 * An ingest the engine refuses before persisting it, against the engine
 * itself. With its default limits one shard admits a burst of 50 MiB and
 * refills 5 MiB/s, so concurrent `wait_for` requests of the append ceiling
 * into one index draw instant 503 "no shards available" answers:
 *
 * - every refused answer has the status, message and timing the client reads
 *   as a refusal, and a census after a forced commit finds none of its
 *   documents while it counts every accepted request exactly;
 * - the client sends refused requests again until each commits, and the
 *   census counts every request's documents exactly once.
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

const client = getCorpusIndexClient("q09");
const mutationBase = () =>
  envBase.CORPUS_INDEX_Q09_ENDPOINT ?? panic("engine endpoint is not set");

const createIndex = async (indexId: string): Promise<void> => {
  const response = await fetch(`${mutationBase()}/api/v1/indexes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      version: CORPUS_INDEX_CONFIG_VERSION,
      index_id: indexId,
      doc_mapping: {
        field_mappings: [
          { name: "document_id", type: "text", tokenizer: "raw" },
          {
            name: "projection_revision",
            type: "text",
            tokenizer: "raw",
            stored: false,
            fast: true,
          },
          { name: "body", type: "text", indexed: false, stored: false },
        ],
      },
      indexing_settings: { commit_timeout_secs: COMMIT_TIMEOUT_SECS },
    }),
    signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
  });
  if (!response.ok) {
    panic(`create ${indexId}: ${response.status} ${await response.text()}`);
  }
};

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

/** Publishes whatever the index's shards persisted so far. */
const forceCommit = async (indexId: string): Promise<void> => {
  const response = await fetch(
    `${mutationBase()}/api/v1/${indexId}/ingest?commit=force`,
    {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${JSON.stringify({ document_id: "commit-point", projection_revision: "commit-point" })}\n`,
      signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    panic(`forced commit: ${response.status} ${await response.text()}`);
  }
};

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
  // timeout: a burst of 128 MiB plus the engine's commit window; nothing
  // shorter can be awaited.
  test(
    "a burst the engine refuses persists nothing of the refused requests",
    async () => {
      const indexId = "ingest_refusal_raw";
      await createIndex(indexId);
      const requests = backlog(1);
      const answers = await Promise.all(
        requests.map(async (request) => {
          const sentAtMs = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs();
          const response = await fetch(
            `${mutationBase()}/api/v1/${indexId}/ingest?commit=wait_for`,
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
      const accepted = answers.filter(({ status }) => status === 200);
      const refused = answers.filter(({ status }) => status !== 200);
      // The fault has to be reached, or the rest proves nothing.
      expect(refused.length).toBeGreaterThan(0);
      expect(accepted.length).toBeGreaterThan(0);
      for (const answer of refused) {
        expect({
          status: answer.status,
          body: JSON.parse(answer.body),
          inPersistTimeout:
            answer.elapsedMs < CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS,
        }).toEqual({
          status: 503,
          body: { message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE },
          inPersistTimeout: true,
        });
        expect(classifyCorpusIndexIngestAnswer(answer).type).toBe("refused");
      }

      await forceCommit(indexId);
      const counts = await censusOf(indexId, requests);
      expect(requests.map(({ revision }) => counts.get(revision) ?? 0)).toEqual(
        answers.map(({ status, request }) =>
          status === 200 ? request.documents : 0,
        ),
      );
    },
    TEST_TIMEOUT_MS,
  );

  // timeout: refusals are retried for up to 30 s per request before the
  // commit window.
  test(
    "refused requests sent again commit every request's documents exactly once",
    async () => {
      const indexId = "ingest_refusal_retried";
      await createIndex(indexId);
      const requests = backlog(2);
      const { outcomes, wallMs } = await ingestAll(indexId, requests);
      const refusals = outcomes.reduce(
        (total, { refusals: count }) => total + count,
        0,
      );
      console.info(
        `retried backlog: ${BACKLOG_REQUESTS} requests, ${wallMs} ms, ${refusals} refusals retried`,
      );
      expect(outcomes.map(({ type }) => type)).toEqual(
        requests.map(() => "committed"),
      );
      // The retry has to have run, or nothing here was retried.
      expect(refusals).toBeGreaterThan(0);

      await forceCommit(indexId);
      const counts = await censusOf(indexId, requests);
      expect(requests.map(({ revision }) => counts.get(revision) ?? 0)).toEqual(
        requests.map(({ documents }) => documents),
      );
    },
    TEST_TIMEOUT_MS,
  );
});
