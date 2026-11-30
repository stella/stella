/**
 * How the engine behind a cluster's mutation endpoint persists an ingest,
 * which decides whether a refusal can be trusted to mean "nothing persisted".
 *
 * - `single_ingester`: the router that answers the request and the only
 *   ingester it can persist to run in one process. A persist never crosses a
 *   transport, so "no shards available" and 429 are refusals before any
 *   write.
 * - `multi_ingester`: the router may persist to an ingester in another
 *   process. A persist whose response was lost on that transport is reported
 *   as "no shards available" too (the pinned engine's
 *   `SubworkbenchFailure::Unavailable`), after a write that may have
 *   happened, so no answer reads as a refusal.
 *
 * There is no default: a deployment states its topology
 * (`CORPUS_INDEX_Q09_INGEST_TOPOLOGY`) before any ingest is sent.
 */
export const CORPUS_INDEX_INGEST_TOPOLOGIES = [
  "single_ingester",
  "multi_ingester",
] as const;

/** The setting that states the q09 cluster's topology. */
export const CORPUS_INDEX_Q09_INGEST_TOPOLOGY_ENV =
  "CORPUS_INDEX_Q09_INGEST_TOPOLOGY";

export type CorpusIndexIngestTopology =
  (typeof CORPUS_INDEX_INGEST_TOPOLOGIES)[number];
