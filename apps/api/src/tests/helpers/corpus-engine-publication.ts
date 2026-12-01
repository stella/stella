import { panic } from "better-result";

import { waitFor } from "@stll/test-kit";

import { envBase } from "@/api/env-base";
import { CORPUS_INDEX_CONFIG_VERSION } from "@/api/lib/legal-search/corpus-index-config";
import { isRecord } from "@/api/lib/type-guards";

/** Helpers for engine suites (`*.contract.test.ts`) that drive the engine's REST API directly. */

const ADMIN_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
const PUBLISH_TIMEOUT_MS = 120_000;

export const corpusEngineMutationBase = (): string =>
  envBase.CORPUS_INDEX_Q09_ENDPOINT ?? panic("engine endpoint is not set");

const readJson = async (path: string): Promise<unknown> => {
  const response = await fetch(`${corpusEngineMutationBase()}${path}`, {
    signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
  });
  if (!response.ok) {
    return panic(`${path}: ${response.status} ${await response.text()}`);
  }
  return await response.json();
};

/**
 * An index holding only what a projection request and its census need: a
 * raw document id, the fast `projection_revision` field and an unindexed
 * body, published on a commit window of `commitTimeoutSecs`.
 */
export const createRawCorpusEngineIndex = async (
  indexId: string,
  commitTimeoutSecs: number,
): Promise<void> => {
  const response = await fetch(`${corpusEngineMutationBase()}/api/v1/indexes`, {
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
      indexing_settings: { commit_timeout_secs: commitTimeoutSecs },
    }),
    signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
  });
  if (!response.ok) {
    panic(`create ${indexId}: ${response.status} ${await response.text()}`);
  }
};

/**
 * A shard position as the engine prints it: zero-padded digits, empty before
 * the first record, or `~eof` past the last one a closed shard will hold.
 */
const positionOf = (value: unknown): number => {
  if (typeof value !== "string") {
    return panic(`unreadable shard position: ${String(value)}`);
  }
  if (value.startsWith("~")) {
    return Number.POSITIVE_INFINITY;
  }
  return value === "" ? -1 : Number(value);
};

/**
 * Whether every record any shard of the index persisted is published: each
 * shard's publish position has reached the end of what its ingester wrote
 * to its WAL. The ingester's positions come from the engine's debug view,
 * the published ones from the shard listing; a census taken after this sees
 * everything the index will ever hold of the requests sent before it.
 */
const everyShardPublished = async (indexId: string): Promise<boolean> => {
  const debug = await readJson("/api/developer/debug");
  const written = new Map<string, number>();
  for (const node of isRecord(debug) ? Object.values(debug) : []) {
    const shardsByIndex =
      isRecord(node) && isRecord(node["ingester"])
        ? node["ingester"]["shards"]
        : undefined;
    for (const [indexUid, shards] of isRecord(shardsByIndex)
      ? Object.entries(shardsByIndex)
      : []) {
      if (!indexUid.startsWith(`${indexId}:`) || !Array.isArray(shards)) {
        continue;
      }
      for (const shard of shards) {
        if (isRecord(shard) && typeof shard["shard_id"] === "string") {
          written.set(
            shard["shard_id"],
            positionOf(shard["replication_position_inclusive"]),
          );
        }
      }
    }
  }
  const listed = await readJson(
    `/api/v1/indexes/${indexId}/sources/_ingest-source/shards`,
  );
  const published = new Map(
    (Array.isArray(listed) ? listed : []).flatMap((shard) =>
      isRecord(shard) && typeof shard["shard_id"] === "string"
        ? [
            [
              shard["shard_id"],
              positionOf(shard["publish_position_inclusive"]),
            ] as const,
          ]
        : [],
    ),
  );
  return (
    written.size > 0 &&
    [...written].every(
      ([shardId, end]) => (published.get(shardId) ?? -1) >= end,
    )
  );
};

export const waitForEveryShardPublished = async (
  indexId: string,
): Promise<void> => {
  await waitFor(
    async () => ((await everyShardPublished(indexId)) ? true : undefined),
    {
      description: `every shard of ${indexId} to publish what it persisted`,
      intervalMs: POLL_MS,
      timeoutMs: PUBLISH_TIMEOUT_MS,
    },
  );
};
