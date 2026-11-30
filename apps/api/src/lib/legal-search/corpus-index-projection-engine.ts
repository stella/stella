import { panic, Result, TaggedError } from "better-result";
import { Buffer } from "node:buffer";

import { declareFingerprintFields } from "@stll/errors";
import { isUuid } from "@stll/uuid-codec";

import type { SafeId } from "@/api/lib/branded-types";
import { splitIngestRequests } from "@/api/lib/corpus-index/core";
import {
  CORPUS_INDEX_AGGREGATION_TIMEOUT_MS,
  CORPUS_INDEX_ENGINE_INGEST_MAX_BYTES,
  type CorpusIndexClient,
  corpusIndexCommittedIngestTimeoutMs,
  type CorpusIndexDeleteTask,
  CorpusIndexError,
  corpusIndexIngestOutcomeResult,
} from "@/api/lib/legal-search/corpus-index-client";
import type { CorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import { CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL } from "@/api/lib/legal-search/corpus-index-projection-contract";
import { LIMITS } from "@/api/lib/limits";
import { brandValidatedCorpusIndexProjectionIntentId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

type ProjectionRevision = SafeId<"corpusIndexProjectionIntent">;

export const CORPUS_PROJECTION_APPEND_MAX_REVISIONS =
  CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL;
export const CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES =
  LIMITS.corpusIndexIngestMaxBytes;
export const CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES =
  CORPUS_INDEX_ENGINE_INGEST_MAX_BYTES - 512 * 1024;
export const CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES =
  LIMITS.corpusPayloadMaxDecompressedBytes;
export const CORPUS_PROJECTION_DELETE_MAX_REVISIONS = 128;
/**
 * The most revisions one census aggregation names. A census only reads, so
 * its bound is the engine's aggregation timeout
 * (`CORPUS_INDEX_AGGREGATION_TIMEOUT_MS`), not the delete batch: production
 * route proof pages of 128 revisions took 0.9 to 2.7 s at the median and up
 * to 9.8 s at the worst on one route. Callers size their pages within this
 * bound by what they measure (`corpus-index-route-proof.ts`).
 */
export const CORPUS_PROJECTION_CENSUS_MAX_REVISIONS = 512;
const CORPUS_PROJECTION_UNKNOWN_APPEND_MARGIN_MS = 5000;

/**
 * Coordinator requests retained during rollout. The projection executor uses
 * wait_for and confirms presence for both modes before recording applied.
 * Queued WAL acceptance alone cannot prove a revision is searchable.
 */
export const CORPUS_PROJECTION_APPEND_COMMIT_MODE = {
  published: "published",
  queued: "queued",
} as const;

export type CorpusProjectionAppendCommitMode =
  (typeof CORPUS_PROJECTION_APPEND_COMMIT_MODE)[keyof typeof CORPUS_PROJECTION_APPEND_COMMIT_MODE];

export type CorpusProjectionAppendEntry = {
  revision: ProjectionRevision;
  documents: readonly Record<string, unknown>[];
};

export type CorpusProjectionAppendRequest = {
  entries: readonly CorpusProjectionAppendEntry[];
  ndjson: string;
};

type CorpusProjectionAppendClient = Pick<
  CorpusIndexClient,
  "ingestCommittedBatch"
>;

type AppendCorpusProjectionBatchOptions = {
  client: CorpusProjectionAppendClient;
  indexId: string;
  /** The target index's commit window, which bounds each request's wait. */
  commitTimeoutSecs: number;
  entries: readonly CorpusProjectionAppendEntry[];
  clock?: () => Date;
};

export type CorpusProjectionAppendReceipt = {
  revisionCount: number;
  documentCount: number;
  requestCount: number;
};

export class CorpusProjectionAppendError extends TaggedError(
  "CorpusProjectionAppendError",
)<{
  message: string;
  code:
    | "invalid_batch"
    | "invalid_revision"
    | "invalid_document"
    | "revision_too_large"
    | "append_unknown";
  stage: "validation" | "append";
  committedRevisions: ProjectionRevision[];
  unknownRevisions: ProjectionRevision[];
  unattemptedRevisions: ProjectionRevision[];
  unknownOutcomeObservedAt: Date | null;
  cause?: CorpusIndexError | undefined;
}> {
  static {
    declareFingerprintFields(this, ["stage"]);
  }
}

const invalidAppend = (
  code: Exclude<CorpusProjectionAppendError["code"], "append_unknown">,
  message: string,
  unattemptedRevisions: ProjectionRevision[],
): Result<never, CorpusProjectionAppendError> =>
  Result.err(
    new CorpusProjectionAppendError({
      message,
      code,
      stage: "validation",
      committedRevisions: [],
      unknownRevisions: [],
      unattemptedRevisions,
      unknownOutcomeObservedAt: null,
    }),
  );

/**
 * Validate and byte-partition exact append attempts before any intent enters
 * `append_started`. A caller can then durably start only the next request;
 * later plans remain provably unattempted if that request fails or crashes.
 */
export const planCorpusProjectionAppendRequests = (
  entries: readonly CorpusProjectionAppendEntry[],
): Result<CorpusProjectionAppendRequest[], CorpusProjectionAppendError> => {
  const revisions = entries.map(({ revision }) => revision);
  if (
    entries.length === 0 ||
    entries.length > CORPUS_PROJECTION_APPEND_MAX_REVISIONS
  ) {
    return invalidAppend(
      "invalid_batch",
      `corpus projection append requires 1-${CORPUS_PROJECTION_APPEND_MAX_REVISIONS} revisions`,
      revisions,
    );
  }

  const uniqueRevisions = new Set<ProjectionRevision>();
  for (const entry of entries) {
    if (
      !isUuid(entry.revision) ||
      uniqueRevisions.has(entry.revision) ||
      entry.documents.length === 0
    ) {
      return invalidAppend(
        "invalid_revision",
        `corpus projection append received an invalid, duplicate, or empty revision: ${entry.revision}`,
        revisions,
      );
    }
    uniqueRevisions.add(entry.revision);
    let revisionBytes = 0;
    for (const document of entry.documents) {
      if (
        document["projection_revision"] !== entry.revision ||
        typeof document["document_id"] !== "string"
      ) {
        return invalidAppend(
          "invalid_document",
          `corpus projection document does not belong to revision ${entry.revision}`,
          revisions,
        );
      }
      const lineBytes = Buffer.byteLength(JSON.stringify(document), "utf-8");
      if (lineBytes > CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES) {
        return invalidAppend(
          "revision_too_large",
          "one corpus projection document exceeds the single-document ceiling",
          revisions,
        );
      }
      revisionBytes += lineBytes + 1;
      if (revisionBytes > CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES) {
        return invalidAppend(
          "revision_too_large",
          "one corpus projection revision exceeds the append safety ceiling",
          revisions,
        );
      }
    }
  }

  const requests = splitIngestRequests(
    entries.map((entry) => ({ row: entry, docs: [...entry.documents] })),
    CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
    {
      maxSingleDocumentBytes:
        CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES,
    },
  );
  if (requests.isErr()) {
    return invalidAppend(
      "revision_too_large",
      requests.error.message,
      revisions,
    );
  }
  return Result.ok(
    requests.value.map(({ entries: requestEntries, ndjson }) => ({
      entries: requestEntries.map(({ row }) => row),
      ndjson,
    })),
  );
};

export const appendCorpusProjectionBatch = async ({
  client,
  indexId,
  commitTimeoutSecs,
  entries,
  clock = () => new Date(),
}: AppendCorpusProjectionBatchOptions): Promise<
  Result<CorpusProjectionAppendReceipt, CorpusProjectionAppendError>
> => {
  const planned = planCorpusProjectionAppendRequests(entries);
  if (planned.isErr()) {
    return Result.err(planned.error);
  }

  const documentCount = entries.reduce(
    (total, entry) => total + entry.documents.length,
    0,
  );
  const committedRevisions: ProjectionRevision[] = [];
  const acceptedParts = new Set<ProjectionRevision>();
  const appendRequestAt = async (
    requestIndex: number,
  ): Promise<Result<void, CorpusProjectionAppendError>> => {
    const request = planned.value.at(requestIndex);
    if (request === undefined) {
      return Result.ok(undefined);
    }
    const ingested = corpusIndexIngestOutcomeResult(
      await client.ingestCommittedBatch({
        indexId,
        ndjson: request.ndjson,
        observer: "unobserved",
        commitTimeoutSecs,
      }),
    );
    if (ingested.isErr()) {
      const unknownOutcomeObservedAt = clock();
      const unknownRevisions = [
        ...new Set([
          ...acceptedParts,
          ...request.entries.map(({ revision }) => revision),
        ]),
      ];
      const unattemptedRevisions = [
        ...new Set(
          planned.value
            .slice(requestIndex + 1)
            .flatMap(({ entries: laterEntries }) =>
              laterEntries.map(({ revision }) => revision),
            ),
        ).values(),
      ].filter((revision) => !unknownRevisions.includes(revision));
      return Result.err(
        new CorpusProjectionAppendError({
          message: "corpus projection append outcome is partially unknown",
          code: "append_unknown",
          stage: "append",
          committedRevisions,
          unknownRevisions,
          unattemptedRevisions,
          unknownOutcomeObservedAt,
          cause: ingested.error,
        }),
      );
    }
    for (const { revision } of request.entries) {
      acceptedParts.add(revision);
    }
    const laterRevisions = new Set(
      planned.value
        .slice(requestIndex + 1)
        .flatMap(({ entries: laterEntries }) =>
          laterEntries.map(({ revision }) => revision),
        ),
    );
    for (const { revision } of request.entries) {
      if (!laterRevisions.has(revision)) {
        committedRevisions.push(revision);
        acceptedParts.delete(revision);
      }
    }
    return appendRequestAt(requestIndex + 1);
  };
  const appendResult = await appendRequestAt(0);
  if (appendResult.isErr()) {
    return Result.err(appendResult.error);
  }
  return Result.ok({
    revisionCount: entries.length,
    documentCount,
    requestCount: planned.value.length,
  });
};

/** The raw `projection_revision` terms of 1 to `max` revisions, OR-ed. */
const projectionRevisionTerms = (
  revisions: readonly ProjectionRevision[],
  { max, purpose }: { max: number; purpose: string },
): string => {
  if (revisions.length === 0 || revisions.length > max) {
    return panic(`corpus projection ${purpose} requires 1-${max} revisions`);
  }
  return revisions
    .map((revision) =>
      isUuid(revision)
        ? `projection_revision:"${revision}"`
        : panic(`invalid corpus projection revision: ${revision}`),
    )
    .join(" OR ");
};

export const corpusProjectionRevisionsQuery = (
  revisions: readonly ProjectionRevision[],
): string =>
  projectionRevisionTerms(revisions, {
    max: CORPUS_PROJECTION_DELETE_MAX_REVISIONS,
    purpose: "delete",
  });

type CorpusProjectionDeleteClient = Pick<CorpusIndexClient, "deleteByQuery">;

type ProjectionRevisionTarget = {
  indexId: string;
  revisions: readonly ProjectionRevision[];
};

type ProjectionRevisionOperationOptions = ProjectionRevisionTarget & {
  client: CorpusProjectionDeleteClient;
};

type ProjectionRevisionCensusOptions = ProjectionRevisionTarget & {
  client: Pick<CorpusIndexClient, "aggregate">;
};

const PROJECTION_REVISION_CENSUS_AGGREGATION = "projection_revisions";

type CorpusProjectionRevisionPresence = {
  revision: ProjectionRevision;
  documentCount: number;
};

type CorpusProjectionRevisionCensus = {
  present: CorpusProjectionRevisionPresence[];
  missing: ProjectionRevision[];
};

const malformedProjectionCensus = (message: string) =>
  Result.err(new CorpusIndexError({ message }));

/**
 * Read the exact presence of a bounded revision set. The query first narrows
 * the corpus to those raw revision terms, then a fast-field aggregation
 * returns one bucket per append attempt. `sum_other_doc_count` and the error
 * bound must both be zero: approximation is never accepted as a census.
 */
export const censusCorpusProjectionRevisions = async ({
  client,
  indexId,
  revisions,
}: ProjectionRevisionCensusOptions): Promise<
  Result<CorpusProjectionRevisionCensus, CorpusIndexError>
> => {
  const query = projectionRevisionTerms(revisions, {
    max: CORPUS_PROJECTION_CENSUS_MAX_REVISIONS,
    purpose: "census",
  });
  const aggregated = await client.aggregate({
    observer: "unobserved",
    indexId,
    query,
    aggs: {
      [PROJECTION_REVISION_CENSUS_AGGREGATION]: {
        terms: {
          field: "projection_revision",
          size: revisions.length,
          shard_size: revisions.length,
          order: { _key: "asc" },
          show_term_doc_count_error: true,
        },
      },
    },
  });
  if (aggregated.isErr()) {
    return Result.err(aggregated.error);
  }
  const census = aggregated.value[PROJECTION_REVISION_CENSUS_AGGREGATION];
  if (!isRecord(census) || !Array.isArray(census["buckets"])) {
    return malformedProjectionCensus(
      "corpus projection revision census returned malformed buckets",
    );
  }
  if (
    census["sum_other_doc_count"] !== 0 ||
    census["doc_count_error_upper_bound"] !== 0
  ) {
    return malformedProjectionCensus(
      "corpus projection revision census returned an incomplete or approximate result",
    );
  }
  const requested = new Set(revisions);
  const seen = new Set<ProjectionRevision>();
  const present: CorpusProjectionRevisionPresence[] = [];
  for (const bucket of census["buckets"]) {
    if (!isRecord(bucket)) {
      return malformedProjectionCensus(
        "corpus projection revision census returned an invalid bucket",
      );
    }
    const bucketKey = bucket["key"];
    const revision =
      typeof bucketKey === "string"
        ? brandValidatedCorpusIndexProjectionIntentId(bucketKey)
        : null;
    if (
      revision === null ||
      !Number.isSafeInteger(bucket["doc_count"]) ||
      Number(bucket["doc_count"]) <= 0
    ) {
      return malformedProjectionCensus(
        "corpus projection revision census returned an invalid bucket",
      );
    }
    if (!requested.has(revision)) {
      return malformedProjectionCensus(
        "corpus projection revision census returned an unrequested bucket",
      );
    }
    if (seen.has(revision)) {
      return malformedProjectionCensus(
        "corpus projection revision census returned a duplicate bucket",
      );
    }
    seen.add(revision);
    present.push({
      revision,
      documentCount: Number(bucket["doc_count"]),
    });
  }
  return Result.ok({
    present,
    missing: revisions.filter((revision) => !seen.has(revision)),
  });
};

/** Not exported, so only the census below can construct presence evidence. */
const PRESENCE_PROOF_CONSTRUCTION: unique symbol = Symbol(
  "corpus projection presence proof",
);

/**
 * Opaque evidence that an exact census of one index found, for one revision,
 * exactly the documents its append wrote. Applied state is written only
 * against it, so an acceptance, a timeout, or an absent, partial or excess
 * count cannot reach it. The fields are private, so a structural copy is not
 * evidence either.
 */
export class CorpusProjectionPresenceProof {
  readonly #indexId: string;
  readonly #revision: ProjectionRevision;
  readonly #documentCount: number;

  /** Callable only in this module: the presence census constructs it. */
  constructor(
    construction: typeof PRESENCE_PROOF_CONSTRUCTION,
    indexId: string,
    { revision, documentCount }: CorpusProjectionRevisionPresence,
  ) {
    if (construction !== PRESENCE_PROOF_CONSTRUCTION) {
      panic("Corpus projection presence proof has a foreign constructor");
    }
    this.#indexId = indexId;
    this.#revision = revision;
    this.#documentCount = documentCount;
  }

  get indexId() {
    return this.#indexId;
  }

  get revision() {
    return this.#revision;
  }

  get documentCount() {
    return this.#documentCount;
  }
}

type ProveCorpusProjectionRevisionsOptions = {
  client: Pick<CorpusIndexClient, "aggregate">;
  indexId: string;
  /** Each revision with the document count its append wrote. */
  expected: readonly CorpusProjectionRevisionPresence[];
};

/** A revision the census did not find exactly as its append wrote it. */
type CorpusProjectionUnprovenRevision = {
  revision: ProjectionRevision;
  expectedDocumentCount: number;
  /** Zero when the census found none. */
  observedDocumentCount: number;
};

export type CorpusProjectionPresenceCensus = {
  proofs: CorpusProjectionPresenceProof[];
  unproven: CorpusProjectionUnprovenRevision[];
};

/**
 * Census a bounded revision set once, exactly. A revision that counts exactly
 * the documents its append wrote gets presence evidence; every other one is
 * reported with what the census found, absent, partial or in excess.
 */
export const proveCorpusProjectionRevisionsPresent = async ({
  client,
  indexId,
  expected,
}: ProveCorpusProjectionRevisionsOptions): Promise<
  Result<CorpusProjectionPresenceCensus, CorpusIndexError>
> => {
  const census = await censusCorpusProjectionRevisions({
    client,
    indexId,
    revisions: expected.map(({ revision }) => revision),
  });
  if (census.isErr()) {
    return Result.err(census.error);
  }
  const counts = new Map(
    census.value.present.map(({ revision, documentCount }) => [
      revision,
      documentCount,
    ]),
  );
  const proofs: CorpusProjectionPresenceProof[] = [];
  const unproven: CorpusProjectionUnprovenRevision[] = [];
  for (const presence of expected) {
    const observedDocumentCount = counts.get(presence.revision) ?? 0;
    if (observedDocumentCount === presence.documentCount) {
      proofs.push(
        new CorpusProjectionPresenceProof(
          PRESENCE_PROOF_CONSTRUCTION,
          indexId,
          presence,
        ),
      );
    } else {
      unproven.push({
        revision: presence.revision,
        expectedDocumentCount: presence.documentCount,
        observedDocumentCount,
      });
    }
  }
  return Result.ok({ proofs, unproven });
};

export const deleteCorpusProjectionRevisions = async ({
  client,
  indexId,
  revisions,
}: ProjectionRevisionOperationOptions): Promise<
  Result<CorpusIndexDeleteTask, CorpusIndexError>
> =>
  await client.deleteByQuery(
    indexId,
    corpusProjectionRevisionsQuery(revisions),
    "unobserved",
  );

type CountCorpusProjectionRevisionsOptions = {
  client: Pick<CorpusIndexClient, "search">;
  indexId: string;
  revisions: readonly ProjectionRevision[];
};

export const countCorpusProjectionRevisions = async ({
  client,
  indexId,
  revisions,
}: CountCorpusProjectionRevisionsOptions): Promise<
  Result<number, CorpusIndexError>
> => {
  const searched = await client.search({
    observer: "unobserved",
    indexId,
    query: corpusProjectionRevisionsQuery(revisions),
    maxHits: 0,
  });
  return searched.map(({ numHits }) => numHits);
};

/**
 * Whole-request budget of one projection append into `manifest`'s indexes:
 * the ingest waits for the generation's commit window. An append may start
 * only while its lease covers this budget, and an append whose outcome is
 * unknown may still be inside it, so the start margin and the unknown
 * barrier both read it here.
 */
export const corpusProjectionAppendIngestBudgetMs = (
  manifest: CorpusIndexManifest,
): number =>
  corpusIndexCommittedIngestTimeoutMs(corpusIndexCommitTimeoutSecs(manifest));

/**
 * Lease an append to `manifest`'s indexes must still hold when it starts: the
 * ingest's whole budget, which follows the generation's commit window, one
 * presence-confirmation aggregate per census batch of a full request, and the
 * unknown-outcome margin. The expired-lease sweep turns an `append_started`
 * row whose lease has passed into cleanup, so any shorter margin lets it
 * reclaim an append that is still in flight. The ingest start enforces it on
 * every request, a batch or a single revision
 * (`startCorpusProjectionAppendBatchTx`).
 */
export const corpusProjectionAppendStartMarginMs = (
  manifest: CorpusIndexManifest,
): number =>
  corpusProjectionAppendIngestBudgetMs(manifest) +
  Math.ceil(
    CORPUS_PROJECTION_APPEND_MAX_REVISIONS /
      CORPUS_PROJECTION_DELETE_MAX_REVISIONS,
  ) *
    CORPUS_INDEX_AGGREGATION_TIMEOUT_MS +
  CORPUS_PROJECTION_UNKNOWN_APPEND_MARGIN_MS;

/** The commit window a generation's indexes were created with. */
export const corpusIndexCommitTimeoutSecs = (
  manifest: CorpusIndexManifest,
): number => {
  const commitTimeoutSecs =
    manifest.engine.indexConfig.indexing_settings.commit_timeout_secs;
  if (!Number.isSafeInteger(commitTimeoutSecs) || commitTimeoutSecs <= 0) {
    return panic("Corpus projection append barrier contract is invalid");
  }
  return commitTimeoutSecs;
};

/**
 * Milliseconds after the engine accepts an append when its documents are
 * guaranteed observable: committed by the engine's own commit timer and
 * published as a split. Under `published` the ingest call has already spent
 * this delay; under `queued` the caller still owes all of it, so search,
 * census, convergence, and delete-by-query all fence on it.
 */
export const corpusIndexAppendPublishDelayMs = (
  manifest: CorpusIndexManifest,
): number =>
  corpusIndexCommitTimeoutSecs(manifest) * 1000 +
  CORPUS_PROJECTION_UNKNOWN_APPEND_MARGIN_MS;
