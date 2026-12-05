import { Result } from "better-result";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  decodeSourceRawEnvelope,
  type SourceReconciliation,
  StoredRawReadError,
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
import type { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import type { SafeId } from "@/api/lib/branded-types";
import {
  storedDecisionReadInFullFor,
  storedInlineTextIsPresentFor,
} from "@/api/lib/case-law/stored-payload";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import {
  corpusReadFailureIsPermanent,
  readCorpusAtAuthoritativePointer,
  readCorpusText,
} from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isRecord } from "@/api/lib/type-guards";

const MAX_CANARY_SKIPS_PER_CYCLE = 3;

const DECISION_ID = v.pipe(v.string(), v.uuid());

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
      sourceHash: row.sourceHash,
      updatedAt: row.updatedAt,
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

/** Which of the candidate's stored copies a read needed. */
type StoredCanaryCopy = "listing" | "text";

type CanaryUnavailable =
  /** The publisher did not serve the candidate this cycle. */
  | { type: "unavailable"; reason: "publisher"; error?: AdapterFetchError }
  /**
   * A stored copy of the candidate could not be read back this cycle: the
   * corpus store failed, and the publisher was never asked.
   */
  | {
      type: "unavailable";
      reason: "stored-copy-unreadable";
      copy: StoredCanaryCopy;
      error: unknown;
    };

type CanaryRead =
  | { type: "served" }
  | CanaryUnavailable
  /** The cycle's deadline passed during the read: no verdict on the canary. */
  | { type: "cycle-ended" }
  /** The canary's own time limit expired before the publisher was asked. */
  | { type: "read-timed-out" }
  | { type: "skipped"; reason: DocumentCanarySkipReason };

export type DocumentCanaryOutcome = (
  Exclude<CanaryRead, { type: "skipped" }> | { type: "none" | "skip-limit" }
) & {
  /** Earlier skips whose row is still stored with the same content. */
  retained: DocumentCanarySkip[];
  skipped: DocumentCanarySkip[];
};

type ReadCanaryOptions = CanaryOptions & {
  scopedDb: IngestionScopedDb;
  corpus: CaseLawCorpusDependencies;
  buildDecision: SourceReconciliation["buildDecision"];
  identityOfStoredListing: SourceReconciliation["identityOfStoredListing"];
  /** Aborts the read: the cycle's deadline or the read's own time limit. */
  signal: AbortSignal;
  /** The cycle's deadline alone, which ends the cycle rather than the read. */
  cycleSignal: AbortSignal | undefined;
  withRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
  /** Reads a candidate's stored listing when it is kept out of the row. */
  readStoredRaw: typeof readStoredRawFromS3;
};

type CanaryCandidate = Awaited<ReturnType<typeof selectDocumentCanary>>[number];

const REMOVED = { type: "skipped", reason: "removed" } as const;

/**
 * A failure that stops the cycle rather than judging the canary: a passed
 * cycle deadline ends the cycle. Anything else is the read's own failure.
 * A lost source lease never reaches here: the lease guard runs outside each
 * read, so it is thrown on as it is everywhere in the cycle.
 */
const cycleStopOf = (
  cycleSignal: AbortSignal | undefined,
): { type: "cycle-ended" } | undefined =>
  cycleSignal?.aborted === true ? { type: "cycle-ended" } : undefined;

/** A stored copy of the canary read back with an error, cause chain kept. */
const STORED_COPY_UNREADABLE_SINK = failureSink({
  event: "case_law.ingestion.canary_stored_copy_unreadable",
  expected: [],
});

/**
 * Whether a stored copy failed for good: reading it again gives the same
 * answer until the row is stored again.
 */
const storedCopyFailedForGood = (
  copy: StoredCanaryCopy,
  error: unknown,
): boolean =>
  copy === "listing"
    ? StoredRawReadError.is(error) && error.permanent
    : corpusReadFailureIsPermanent(error);

/**
 * A stored copy of the candidate that could not be read back: the cycle's
 * stop if it stopped, else the store's own failure, observed with its cause.
 * A copy that failed for good is stepped over under the skip limits, so it
 * cannot hold the canary every cycle; any other failure ends the cycle.
 */
const storedCopyUnreadable = ({
  candidate,
  copy,
  error,
  cycleSignal,
}: {
  candidate: CanaryCandidate;
  copy: StoredCanaryCopy;
  error: unknown;
  cycleSignal: AbortSignal | undefined;
}): CanaryRead => {
  const stop = cycleStopOf(cycleSignal);
  if (stop !== undefined) {
    return stop;
  }
  observeFailure(error, {
    sink: STORED_COPY_UNREADABLE_SINK,
    ctx: { decisionId: candidate.id, phase: copy },
  });
  return storedCopyFailedForGood(copy, error)
    ? { type: "skipped", reason: "stored-copy-unreadable" }
    : { type: "unavailable", reason: "stored-copy-unreadable", copy, error };
};

/** The text object the row names now, which a re-store may have moved. */
const currentTextKey = async (
  scopedDb: IngestionScopedDb,
  id: CanaryCandidate["id"],
): Promise<string | null> => {
  const [row] = await scopedDb(
    async (tx) =>
      await tx
        .select({ textS3Key: caseLawDecisions.textS3Key })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id)),
  );
  return row?.textS3Key ?? null;
};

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
  cycleSignal,
  withRemoteEffect,
}: Pick<
  ReadCanaryOptions,
  "corpus" | "scopedDb" | "signal" | "cycleSignal" | "withRemoteEffect"
> & {
  candidate: CanaryCandidate;
}): Promise<CanaryRead | undefined> => {
  if (candidate.inlineText) {
    return undefined;
  }
  const { textS3Key } = candidate;
  // The lease guard stays outside the read: a lost lease is thrown on as it
  // is everywhere in the cycle, and only the read's own failure is caught.
  const read = await withRemoteEffect(
    async () =>
      await Result.tryPromise({
        try: async () =>
          await readServedDecisionText({
            textS3Key,
            contentHash: candidate.contentHash,
            decisionId: candidate.id,
            corpusReadEnabled: true,
            // A row stored again after it was selected points elsewhere: a
            // missing object is read again at the row's current pointer, so
            // only an object the row still names counts as gone.
            readStore: async () =>
              textS3Key === null
                ? null
                : await readCorpusAtAuthoritativePointer({
                    storedKey: textS3Key,
                    read: async (storedKey) =>
                      await readCorpusText(storedKey, {
                        ...corpus.readBytes,
                        signal,
                        readTombstones: async (locations) =>
                          await scopedDb(
                            async (tx) =>
                              await corpusTombstoneReaderForTx(tx)(locations),
                          ),
                      }),
                    rereadStoredKey: async () =>
                      await currentTextKey(scopedDb, candidate.id),
                  }),
            // The selection found no text in the row's own column.
            readRow: async () => await Promise.resolve(null),
          }),
        catch: (cause) => cause,
      }),
  );
  if (read.status === "error") {
    return storedCopyUnreadable({
      candidate,
      copy: "text",
      error: read.error,
      cycleSignal,
    });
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
  cycleSignal,
  withRemoteEffect,
  readStoredRaw,
}: Pick<
  ReadCanaryOptions,
  | "buildDecision"
  | "signal"
  | "cycleSignal"
  | "withRemoteEffect"
  | "readStoredRaw"
> & {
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
      async () => await readStoredRaw(storedRawKey, undefined, signal),
    );
    if (read.status === "error") {
      return storedCopyUnreadable({
        candidate,
        copy: "listing",
        error: read.error,
        cycleSignal,
      });
    }
    const bytes = read.value;
    if (bytes === null) {
      return REMOVED;
    }
    const decoded = Result.try(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (decoded.status === "error") {
      return storedCopyUnreadable({
        candidate,
        copy: "listing",
        error: new StoredRawReadError({
          message: "Stored canary listing is not valid UTF-8",
          key: storedRawKey,
          cause: decoded.error,
          permanent: true,
        }),
        cycleSignal,
      });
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
  const read = await withRemoteEffect(
    async () =>
      await Result.tryPromise({
        try: async () => {
          // Check after the lease guard as well: renewal can use the rest
          // of the read budget before the publisher is asked.
          if (signal.aborted) {
            return (
              cycleStopOf(cycleSignal) ?? { type: "read-timed-out" as const }
            );
          }
          return await buildDecision(payload.value, signal);
        },
        catch: (cause) => cause,
      }),
  );
  if (read.status === "error") {
    const stop = cycleStopOf(cycleSignal);
    if (stop !== undefined) {
      return stop;
    }
    return read.error instanceof AdapterFetchError
      ? { type: "unavailable", reason: "publisher", error: read.error }
      : { type: "unavailable", reason: "publisher" };
  }
  const built = read.value;
  if (built.type === "cycle-ended" || built.type === "read-timed-out") {
    return built;
  }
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

export const readDocumentCanary = async (
  options: ReadCanaryOptions,
): Promise<DocumentCanaryOutcome> => {
  const outcome = await readCanaryOutcome(options);
  // A cycle that ended while the canary was read judged nothing: short of a
  // served canary, whatever the reads returned, the cycle's stop is the
  // outcome. The skips they found are facts about their rows and are kept.
  return outcome.type !== "served" && options.cycleSignal?.aborted === true
    ? {
        type: "cycle-ended",
        retained: outcome.retained,
        skipped: outcome.skipped,
      }
    : outcome;
};

const readCanaryOutcome = async ({
  scopedDb,
  corpus,
  sourceId,
  state,
  identityOfStoredListing,
  ...readOptions
}: ReadCanaryOptions): Promise<DocumentCanaryOutcome> => {
  const skipped: DocumentCanarySkip[] = [];
  const { skippedCanaries: prior = [] } = state;
  if (identityOfStoredListing === undefined) {
    return { type: "none", retained: prior, skipped };
  }
  const retained = await retainedCanarySkips(scopedDb, prior);
  if (retained.length >= MAX_DOCUMENT_CANARY_SKIPS) {
    return { type: "none", retained, skipped };
  }
  const candidates = await scopedDb(
    async (tx) =>
      await selectDocumentCanary(tx, {
        sourceId,
        state: { ...state, skippedCanaries: retained },
      }),
  );
  // The selection returns at most a cycle's skips, read one at a time: the
  // first candidate that is not stepped over ends the search.
  for (let index = 0; index < MAX_CANARY_SKIPS_PER_CYCLE; index += 1) {
    const candidate = candidates[index];
    if (candidate === undefined) {
      break;
    }
    const stop = cycleStopOf(readOptions.cycleSignal);
    if (stop !== undefined) {
      return { ...stop, retained, skipped };
    }
    const read =
      (await readStoredText({ candidate, corpus, scopedDb, ...readOptions })) ??
      (await readCandidate({
        candidate,
        identityOfStoredListing,
        ...readOptions,
      }));
    if (read.type !== "skipped") {
      return { ...read, retained, skipped };
    }
    skipped.push({
      id: candidate.id,
      reason: read.reason,
      contentHash: candidate.contentHash,
      sourceHash: candidate.sourceHash,
      ...(candidate.sourceHash === null
        ? { revisedAt: candidate.updatedAt.toISOString() }
        : {}),
    });
  }
  const remaining = MAX_DOCUMENT_CANARY_SKIPS - retained.length;
  return {
    type:
      skipped.length === MAX_CANARY_SKIPS_PER_CYCLE &&
      remaining > skipped.length
        ? "skip-limit"
        : "none",
    retained,
    skipped,
  };
};

/**
 * The earlier skips that still hold: the row is stored, with the content it
 * had when it was stepped over. A row stored again with other content is a
 * candidate again. One lookup of at most the cap's ids, by primary key.
 */
const retainedCanarySkips = async (
  scopedDb: IngestionScopedDb,
  prior: DocumentCanarySkip[],
): Promise<DocumentCanarySkip[]> => {
  // An id that is not a decision id names no row, so its skip lapses.
  const ids = prior.map(({ id }) => id).filter((id) => v.is(DECISION_ID, id));
  if (ids.length === 0) {
    return [];
  }
  const row = caseLawDecisions;
  const stored = new Map(
    (
      await scopedDb(
        async (tx) =>
          await tx
            .select({
              id: row.id,
              contentHash: row.contentHash,
              sourceHash: row.sourceHash,
              updatedAt: row.updatedAt,
            })
            .from(row)
            .where(
              sql`${row.id} IN (${sql.join(
                ids.map((id) => sql`${id}`),
                sql`, `,
              )})`,
            ),
      )
    ).map(({ id, ...identity }) => [String(id), identity] as const),
  );
  // A hash the entry did not record (one carried over from an earlier hold)
  // is not compared: such an entry lapses only when its row is gone. A row
  // without a source hash, then and now, is known by when it was written.
  return prior.filter(({ id, contentHash, sourceHash, revisedAt }) => {
    const current = stored.get(id);
    return (
      current !== undefined &&
      (contentHash === undefined || current.contentHash === contentHash) &&
      (sourceHash === undefined || current.sourceHash === sourceHash) &&
      (revisedAt === undefined ||
        current.sourceHash !== null ||
        current.updatedAt.toISOString() === revisedAt)
    );
  });
};
