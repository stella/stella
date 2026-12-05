import { Result } from "better-result";
import { and, desc, eq, ne, sql } from "drizzle-orm";

import {
  decodeSourceRawEnvelope,
  type SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type DocumentCanarySkip,
  type DocumentCanarySkipReason,
  hasDocumentText,
  hasFullyReadDocument,
  MAX_DOCUMENT_CANARY_SKIPS,
  type OrderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";

import type { Transaction } from "@/api/db/root";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import { readServedDecisionText } from "@/api/handlers/case-law/decisions/served-text";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import type { SafeId } from "@/api/lib/branded-types";
import {
  storedDecisionReadInFullFor,
  storedInlineTextIsPresentFor,
} from "@/api/lib/case-law/stored-payload";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { readCorpusText } from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { isRecord } from "@/api/lib/type-guards";

const MAX_CANARY_SKIPS_PER_CYCLE = 3;

type CanaryOptions = {
  sourceId: SafeId<"caseLawSource">;
  state: OrderedDocumentHoldState;
};

export const selectDocumentCanary = (
  tx: Transaction,
  { sourceId, state }: CanaryOptions,
) => {
  const { skippedCanaries = [] } = state;
  const row = caseLawDecisions;
  return tx
    .select({
      id: row.id,
      documentId: row.sourceDocumentId,
      sourceRaw: row.sourceRaw,
      sourceRawS3Key: row.sourceRawS3Key,
      inlineText: storedInlineTextIsPresentFor(row.fulltext),
      textS3Key: row.textS3Key,
      contentHash: row.contentHash,
    })
    .from(row)
    .where(
      and(
        eq(row.sourceId, sourceId),
        storedDecisionReadInFullFor(row),
        ne(row.sourceDocumentId, state.documentId),
        skippedCanaries.length === 0
          ? undefined
          : sql`${row.id} NOT IN (${sql.join(
              skippedCanaries.map(({ id }) => sql`${id}`),
              sql`, `,
            )})`,
      ),
    )
    .orderBy(desc(row.createdAt), desc(row.id))
    .limit(
      Math.min(
        MAX_CANARY_SKIPS_PER_CYCLE,
        MAX_DOCUMENT_CANARY_SKIPS - skippedCanaries.length,
      ),
    );
};

type CanaryUnavailable =
  /** The publisher did not serve the candidate this cycle. */
  | { type: "unavailable"; reason: "publisher"; error?: AdapterFetchError }
  /** The candidate's stored text could not be read back this cycle. */
  | { type: "unavailable"; reason: "stored-text-unreadable"; error: unknown };

type CanaryRead =
  | { type: "served" }
  | CanaryUnavailable
  | { type: "skipped"; reason: DocumentCanarySkipReason };

export type DocumentCanaryOutcome = (
  Exclude<CanaryRead, { type: "skipped" }> | { type: "none" | "skip-limit" }
) & { skipped: DocumentCanarySkip[] };

type ReadCanaryOptions = CanaryOptions & {
  scopedDb: IngestionScopedDb;
  corpus: CaseLawCorpusDependencies;
  buildDecision: SourceReconciliation["buildDecision"];
  identityOfStoredListing: SourceReconciliation["identityOfStoredListing"];
  signal: AbortSignal;
  withRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
};

type CanaryCandidate = Awaited<ReturnType<typeof selectDocumentCanary>>[number];

const REMOVED = { type: "skipped", reason: "removed" } as const;

/**
 * A candidate without inline text keeps it in its corpus object, which the
 * selection cannot see into: read it back through the served-text reader
 * and step over a blank one, before asking the publisher for anything.
 */
const readStoredText = async ({
  candidate,
  corpus,
  scopedDb,
  signal,
  withRemoteEffect,
}: Pick<
  ReadCanaryOptions,
  "corpus" | "scopedDb" | "signal" | "withRemoteEffect"
> & {
  candidate: CanaryCandidate;
}): Promise<CanaryRead | undefined> => {
  if (candidate.inlineText) {
    return undefined;
  }
  const { textS3Key } = candidate;
  const read = await Result.tryPromise({
    try: async () =>
      await withRemoteEffect(
        async () =>
          await readServedDecisionText({
            textS3Key,
            contentHash: candidate.contentHash,
            decisionId: candidate.id,
            corpusReadEnabled: true,
            readStore: async () =>
              textS3Key === null
                ? null
                : await readCorpusText(textS3Key, {
                    ...corpus.readBytes,
                    signal,
                    readTombstones: async (locations) =>
                      await scopedDb(
                        async (tx) =>
                          await corpusTombstoneReaderForTx(tx)(locations),
                      ),
                  }),
            // The selection found no text in the row's own column.
            readRow: async () => await Promise.resolve(null),
          }),
      ),
    catch: (cause) => cause,
  });
  if (read.status === "error") {
    return {
      type: "unavailable",
      reason: "stored-text-unreadable",
      error: read.error,
    };
  }
  return hasDocumentText(read.value)
    ? undefined
    : { type: "skipped", reason: "stored-text-empty" };
};

const readCandidate = async ({
  candidate,
  buildDecision,
  identityOfStoredListing,
  signal,
  withRemoteEffect,
}: Pick<ReadCanaryOptions, "buildDecision" | "signal" | "withRemoteEffect"> & {
  identityOfStoredListing: NonNullable<
    SourceReconciliation["identityOfStoredListing"]
  >;
} & {
  candidate: CanaryCandidate;
}): Promise<CanaryRead> => {
  let raw = candidate.sourceRaw;
  const storedRawKey = candidate.sourceRawS3Key;
  if (raw === null && storedRawKey !== null) {
    const read = await withRemoteEffect(
      async () => await readStoredRawFromS3(storedRawKey, undefined, signal),
    );
    if (read.status === "error") {
      return { type: "unavailable", reason: "publisher" };
    }
    const bytes = read.value;
    if (bytes === null) {
      return REMOVED;
    }
    const decoded = Result.try(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (decoded.status === "error") {
      return REMOVED;
    }
    raw = decoded.value;
  }
  const listing =
    raw === null ? undefined : decodeSourceRawEnvelope(raw)?.["listing"];
  if (listing === undefined) {
    return REMOVED;
  }
  const payload = Result.try((): unknown => JSON.parse(listing));
  if (
    payload.status === "error" ||
    !isRecord(payload.value) ||
    identityOfStoredListing(payload.value) !== candidate.documentId
  ) {
    return REMOVED;
  }
  const read = await Result.tryPromise({
    try: async () =>
      await withRemoteEffect(async () => {
        signal.throwIfAborted();
        return await buildDecision(payload.value, signal);
      }),
    catch: (cause) => cause,
  });
  if (read.status === "error") {
    return read.error instanceof AdapterFetchError
      ? { type: "unavailable", reason: "publisher", error: read.error }
      : { type: "unavailable", reason: "publisher" };
  }
  const built = read.value;
  if (built.type === "built") {
    if (built.decision.sourceDocumentId !== candidate.documentId) {
      return REMOVED;
    }
    if (built.permanentlyUnavailable === true) {
      return REMOVED;
    }
    return hasFullyReadDocument(built.decision)
      ? { type: "served" }
      : { type: "unavailable", reason: "publisher" };
  }
  return built.type === "unkeyable" ||
    (built.type === "detail-unavailable" &&
      built.permanentlyUnavailable === true)
    ? REMOVED
    : { type: "unavailable", reason: "publisher" };
};

export const readDocumentCanary = async ({
  scopedDb,
  corpus,
  sourceId,
  state,
  identityOfStoredListing,
  ...readOptions
}: ReadCanaryOptions): Promise<DocumentCanaryOutcome> => {
  const skipped: DocumentCanarySkip[] = [];
  const priorSkips = state.skippedCanaries?.length ?? 0;
  if (
    identityOfStoredListing === undefined ||
    priorSkips >= MAX_DOCUMENT_CANARY_SKIPS
  ) {
    return { type: "none", skipped };
  }
  const candidates = await scopedDb(
    async (tx) => await selectDocumentCanary(tx, { sourceId, state }),
  );
  for (const candidate of candidates) {
    const read =
      (await readStoredText({ candidate, corpus, scopedDb, ...readOptions })) ??
      (await readCandidate({
        candidate,
        identityOfStoredListing,
        ...readOptions,
      }));
    if (read.type !== "skipped") {
      return { ...read, skipped };
    }
    skipped.push({ id: candidate.id, reason: read.reason });
  }
  const remaining = MAX_DOCUMENT_CANARY_SKIPS - priorSkips;
  return {
    type:
      skipped.length === MAX_CANARY_SKIPS_PER_CYCLE &&
      remaining > skipped.length
        ? "skip-limit"
        : "none",
    skipped,
  };
};
