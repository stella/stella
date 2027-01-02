import { panic, Result } from "better-result";
import {
  and,
  desc,
  eq,
  isNotNull,
  isNull,
  ne,
  notExists,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import * as v from "valibot";

import {
  decodeSourceRawEnvelope,
  type SourceReconciliation,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type CanaryPublisherPart,
  type DocumentCanarySkip,
  type DocumentCanarySkipReason,
  hasDocumentText,
  hasFullyReadDocument,
  MAX_DOCUMENT_CANARY_SKIPS,
  type OrderedDocumentHoldState,
  type PublisherPartAbsence,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import {
  OBSERVATION_DETAIL,
  observationDetailOf,
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
} from "@stll/case-law-ingestion-core/partial-observation";
import {
  type HistoricalPartSkipReason,
  skippedHistoricalPartPresence,
  type SourceRawPartPresence,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { anyOf } from "@/api/db/predicates";
import type { Transaction } from "@/api/db/root";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { readServedDecisionText } from "@/api/handlers/case-law/decisions/served-text";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { withPublisherPartProbe } from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { publisherPartRecoveryFor } from "@/api/handlers/case-law/ingestion/pipeline/publisher-part-recovery";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  checkedPayloadReader,
  isStoredPayloadMismatch,
} from "@/api/lib/case-law/checked-payload-reader";
import {
  decisionTextAvailabilitySelection,
  decisionTextReadableSql,
  decisionTextShown,
} from "@/api/lib/case-law/decision-text-availability";
import {
  type AdmittedPayloadReaders,
  caseLawPayloadOwnerFromRow,
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawPayload,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  storedDecisionReadInFullFor,
  storedInlineTextIsPresentFor,
} from "@/api/lib/case-law/stored-payload";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import {
  corpusReadFailureIsPermanent,
  readCorpusAtAuthoritativePointer,
} from "@/api/lib/legal-search/corpus-storage";
import {
  type CorpusTombstoneReader,
  corpusTombstoneReaderForTx,
  prefetchCorpusTombstones,
} from "@/api/lib/legal-search/corpus-tombstones";
import { reconciliationOwnsPart } from "@/api/lib/legal-search/reconciliation-store";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

const MAX_CANARY_SKIPS_PER_CYCLE = 3;
const DECISION_ID = v.pipe(v.string(), v.uuid());
const completedDetail = (metadata: SQLWrapper) =>
  sql`coalesce(jsonb_extract_path_text(${metadata}, ${PARTIAL_OBSERVATION_KEY}, ${PARTIAL_OBSERVATION_FIELD.DETAIL}), ${OBSERVATION_DETAIL.COMPLETE}) = ${OBSERVATION_DETAIL.COMPLETE}`;

const presentPart = (presence: SQLWrapper, part: CanaryPublisherPart) =>
  part === "notice"
    ? sql`${presence} ->> 'notice' = 'present'`
    : sql`${presence} ->> 'formex' = 'present'`;

const partPresencePredicate = (
  presence: SQLWrapper,
  part: CanaryPublisherPart | undefined,
  unknown: boolean,
) => {
  if (part === undefined) {
    return undefined;
  }
  return unknown ? isNull(presence) : presentPart(presence, part);
};

const cycleCanaryLimit = (state: OrderedDocumentHoldState): number =>
  state.origin === "reconciliation" ? 1 : MAX_CANARY_SKIPS_PER_CYCLE;

type CanaryOptions = {
  sourceId: SafeId<"caseLawSource">;
  state: OrderedDocumentHoldState;
  requiredPart?: CanaryPublisherPart | undefined;
  presenceTier?: "present" | "unknown";
  candidateLimit?: number;
};

export const selectDocumentCanary = (
  tx: Transaction,
  {
    sourceId,
    state,
    requiredPart,
    presenceTier,
    candidateLimit,
  }: CanaryOptions,
) => {
  const { skippedCanaries = [] } = state;
  const row = caseLawDecisions;
  const limit =
    candidateLimit ??
    Math.min(
      cycleCanaryLimit(state),
      MAX_DOCUMENT_CANARY_SKIPS - skippedCanaries.length,
    );
  const unknown = requiredPart !== undefined && presenceTier === "unknown";
  // A tier with a pending index must not walk the full source cursor.
  const partIndexReady =
    requiredPart === undefined
      ? undefined
      : sql`exists (
          select 1 from pg_catalog.pg_index
          where indexrelid = to_regclass(${`public.case_law_decisions_${unknown ? "unknown" : requiredPart}_canary_idx`})
            and indisvalid
        )`;
  const candidates = tx
    .select({
      id: row.id,
      documentId: row.sourceDocumentId,
      sourceRaw: row.sourceRaw,
      sourceRawS3Key: row.sourceRawS3Key,
      partPresence: row.sourceRawPartPresence,
      createdAt: row.createdAt,
      inlineText: storedInlineTextIsPresentFor(row.fulltext).as(
        "inline_text_present",
      ),
      textS3Key: row.textS3Key,
      contentHash: row.contentHash,
      sourceHash: row.sourceHash,
      updatedAt: row.updatedAt,
      updateToken: timestampCasToken(row.updatedAt).as("payload_revision"),
      metadata: row.metadata,
      ...decisionTextAvailabilitySelection(row),
    })
    .from(row)
    .where(
      and(
        eq(row.sourceId, sourceId),
        // A withdrawn or redacted decision is never a canary: it is neither
        // read nor asked of its publisher, and spends no skip.
        decisionTextReadableSql(row),
        requiredPart === undefined
          ? storedDecisionReadInFullFor(row)
          : and(
              isNotNull(row.fulltext),
              unknown ? undefined : storedInlineTextIsPresentFor(row.fulltext),
              isNull(row.redactedAt),
              unknown ? undefined : completedDetail(row.metadata),
            ),
        ne(row.sourceDocumentId, state.documentId),
        partPresencePredicate(row.sourceRawPartPresence, requiredPart, unknown),
        partIndexReady,
        notExists(reconciliationOwnsPart(tx, sourceId, row.sourceDocumentId)),
        skippedCanaries.length === 0
          ? undefined
          : sql`${row.id} NOT IN (${sql.join(
              skippedCanaries.map(({ id }) => sql`${id}`),
              sql`, `,
            )})`,
      ),
    )
    .orderBy(desc(row.createdAt), desc(row.id))
    .limit(limit)
    .as("canary_candidates");
  return tx
    .select({
      id: candidates.id,
      documentId: candidates.documentId,
      sourceRaw: candidates.sourceRaw,
      sourceRawS3Key: candidates.sourceRawS3Key,
      partPresence: candidates.partPresence,
      inlineText: candidates.inlineText,
      textS3Key: candidates.textS3Key,
      contentHash: candidates.contentHash,
      sourceHash: candidates.sourceHash,
      updatedAt: candidates.updatedAt,
      updateToken: candidates.updateToken,
      ...decisionTextAvailabilitySelection(candidates),
      eligible: unknown
        ? sql<boolean>`${candidates.inlineText} and ${completedDetail(candidates.metadata)}`
        : sql<boolean>`true`,
    })
    .from(candidates)
    .orderBy(desc(candidates.createdAt), desc(candidates.id))
    .limit(limit);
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
  | {
      type: "skipped";
      reason: DocumentCanarySkipReason;
      historical?: "historical-part-absent" | "historical-not-an-envelope";
    };

export type DocumentCanaryOutcome = (
  Exclude<CanaryRead, { type: "skipped" }> | { type: "none" | "skip-limit" }
) & {
  /** Earlier skips whose row is still stored with the same content. */
  retained: DocumentCanarySkip[];
  skipped: DocumentCanarySkip[];
  historicalPartAbsences: SafeId<"caseLawDecision">[];
  historicalNonEnvelopes?: SafeId<"caseLawDecision">[];
};

type ReadCanaryOptions = CanaryOptions & {
  adapterKey?: string;
  leaseToken?: SafeId<"caseLawSourceIngestionLease">;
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
  readStoredRaw?: AdmittedPayloadReaders["readStoredRawFromS3"] | undefined;
};

type CanaryCandidate = Awaited<ReturnType<typeof selectDocumentCanary>>[number];

const REMOVED = { type: "skipped", reason: "removed" } as const;

const classifyCanaryBuild = (
  built: Awaited<ReturnType<SourceReconciliation["buildDecision"]>>,
  documentId: CanaryCandidate["documentId"],
  requiredPart: CanaryPublisherPart | undefined,
): CanaryRead => {
  if (
    (built.type === "built" || built.type === "detail-unavailable") &&
    built.pendingPart !== undefined
  ) {
    return {
      type: "unavailable",
      reason: "publisher",
      error: built.pendingPart.failure,
    };
  }
  if (built.type === "built") {
    if (built.decision.sourceDocumentId !== documentId) {
      return REMOVED;
    }
    if (built.permanentlyUnavailable === true) {
      return REMOVED;
    }
    if (requiredPart !== undefined) {
      const parts = decodeSourceRawEnvelope(built.decision.sourceRaw ?? "");
      if (parts === null) {
        return { type: "unavailable", reason: "publisher" };
      }
      if (!parts[requiredPart]) {
        const noticeRemoved =
          !parts["notice"] && parts["notice-state"] === undefined;
        const partRemoved =
          requiredPart === "notice"
            ? noticeRemoved
            : noticeRemoved ||
              parts["formex-state"] === "formex:not-located" ||
              parts["formex-state"] === "formex:gone";
        return partRemoved
          ? REMOVED
          : { type: "unavailable", reason: "publisher" };
      }
    }

    return hasFullyReadDocument(built.decision) &&
      observationDetailOf(built.decision) === OBSERVATION_DETAIL.COMPLETE
      ? { type: "served" }
      : { type: "unavailable", reason: "publisher" };
  }
  return built.type === "unkeyable" ||
    (built.type === "detail-unavailable" &&
      built.permanentlyUnavailable === true)
    ? REMOVED
    : { type: "unavailable", reason: "publisher" };
};

type HistoricalPresenceStamp = {
  candidate: Pick<CanaryCandidate, "id" | "sourceRaw" | "sourceRawS3Key">;
  presence: SourceRawPartPresence;
};

export const stampHistoricalPartPresence = async ({
  scopedDb,
  sourceId,
  leaseToken,
  evidence,
}: Pick<ReadCanaryOptions, "scopedDb" | "sourceId"> & {
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  evidence: readonly HistoricalPresenceStamp[];
}) =>
  await scopedDb(async (tx) => {
    const row = caseLawDecisions;
    const lease = caseLawSources;
    const presenceByDecision = sqlCaseFragment({
      operand: sql`${row.id}`,
      branches: evidence.map(
        ({ candidate, presence }) =>
          sql`WHEN ${candidate.id}::uuid THEN ${JSON.stringify(presence)}::text::jsonb`,
      ),
      fallback: sql`${row.sourceRawPartPresence}`,
    });
    const plan = replayWrite(caseLawDecisions, {
      sourceRawPartPresence: presenceByDecision,
    });
    const stamped = await tx
      .update(caseLawDecisions)
      .set(plan.set)
      .where(
        and(
          plan.setWhere,
          eq(row.sourceId, sourceId),
          decisionTextReadableSql(row),
          isNull(row.sourceRawPartPresence),
          anyOf(
            evidence.map(({ candidate }) =>
              and(
                eq(row.id, candidate.id),
                sql`${row.sourceRawS3Key} IS NOT DISTINCT FROM ${candidate.sourceRawS3Key}`,
                sql`${row.sourceRaw} IS NOT DISTINCT FROM ${candidate.sourceRaw}`,
              ),
            ),
          ),
          sql`EXISTS (SELECT 1 FROM ${lease} WHERE ${lease.id} = ${sourceId}
        AND ${lease.ingestionLeaseToken} = ${leaseToken}
        AND ${lease.ingestionLeaseExpiresAt} > now())`,
        ),
      )
      .returning({ id: row.id });
    await recordSystemAudit(tx, "system:case-law-canary-presence", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { stampedDecisions: stamped.length },
    });
    return new Set(stamped.map(({ id }) => id));
  });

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
        .where(
          and(
            eq(caseLawDecisions.id, id),
            decisionTextReadableSql(caseLawDecisions),
          ),
        ),
  );
  return row?.textS3Key ?? null;
};

/**
 * Whether the row's text is shown now: a withdrawal or redaction written
 * after the selection leaves the candidate unread and its publisher unasked.
 */
const candidateTextShownNow = async (
  scopedDb: IngestionScopedDb,
  id: CanaryCandidate["id"],
): Promise<boolean> => {
  const [row] = await scopedDb(
    async (tx) =>
      await tx
        .select(decisionTextAvailabilitySelection(caseLawDecisions))
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id)),
  );
  return row !== undefined && decisionTextShown(row);
};

/**
 * A candidate without inline text keeps it in its corpus object, which the
 * selection cannot see into: read it back through the served-text reader
 * and step over a blank one, before asking the publisher for anything.
 */
const readStoredText = async ({
  candidate,
  corpus,
  readTombstones,
  rereadTextKey,
  signal,
  cycleSignal,
  withRemoteEffect,
}: Pick<
  ReadCanaryOptions,
  "corpus" | "signal" | "cycleSignal" | "withRemoteEffect"
> & {
  candidate: CanaryCandidate;
  readTombstones: CorpusTombstoneReader;
  rereadTextKey: (id: CanaryCandidate["id"]) => Promise<string | null>;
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
            availability: candidate,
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
                      await readAdmittedCaseLawText(
                        caseLawPayloadOwnerFromSelection({
                          decisionId: candidate.id,
                          generation: storedKey,
                        }),
                        storedKey,
                        {
                          ...corpus.readBytes,
                          signal,
                          readTombstones,
                        },
                      ),
                    rereadStoredKey: async () =>
                      await rereadTextKey(candidate.id),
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

type CandidateListing = (
  | CanaryRead
  | { type: "publisher-probe"; payload: Record<string, unknown> }
  | { type: "stored-listing-error"; error: unknown }
) & { presence?: SourceRawPartPresence };

const prepareCandidateListing = async ({
  sourceId,
  candidate,
  adapterKey,
  requiredPart,
  identityOfStoredListing,
  signal,
  withRemoteEffect,
  readStoredRaw,
}: Pick<
  ReadCanaryOptions,
  | "sourceId"
  | "adapterKey"
  | "requiredPart"
  | "signal"
  | "readStoredRaw"
  | "withRemoteEffect"
> & {
  identityOfStoredListing: NonNullable<
    SourceReconciliation["identityOfStoredListing"]
  >;
  candidate: CanaryCandidate;
}): Promise<CandidateListing> => {
  const historical =
    requiredPart !== undefined && candidate.partPresence === null;
  const remove = (reason: HistoricalPartSkipReason): CandidateListing =>
    historical
      ? { ...REMOVED, presence: skippedHistoricalPartPresence(reason) }
      : REMOVED;
  if (!candidate.eligible || !decisionTextShown(candidate)) {
    return remove("ineligible");
  }
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: candidate.id,
    generation: candidate.updateToken,
    redactedAt: candidate.redactedAt,
    textWithdrawnAt: candidate.textWithdrawnAt,
  });
  const recovery =
    adapterKey === undefined ? undefined : publisherPartRecoveryFor(adapterKey);
  let raw = candidate.sourceRaw;
  const storedRawKey = candidate.sourceRawS3Key;
  if (raw === null) {
    if (storedRawKey === null) {
      return remove("no-raw");
    }
    const read = await withRemoteEffect(
      async () =>
        await readAdmittedCaseLawPayload(
          owner,
          async ({ readStoredRawFromS3 }) =>
            await checkedPayloadReader(
              readStoredRaw ?? readStoredRawFromS3,
            ).read(storedRawKey, undefined, signal),
        ),
    );
    if (read.status === "error") {
      if (isStoredPayloadMismatch(read.error)) {
        logger.warn("case_law.document_canary.payload_mismatched", {
          sourceId,
          decisionId: candidate.id,
          documentId: candidate.documentId,
          phase: "listing",
          key: storedRawKey,
        });
      }
      return { type: "stored-listing-error", error: read.error };
    }
    const bytes = read.value;
    if (bytes === null) {
      return remove("object-missing");
    }
    const decoded = Result.try(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (decoded.status === "error") {
      if (requiredPart === undefined) {
        return {
          type: "stored-listing-error",
          error: new StoredRawReadError({
            message: "Stored canary listing is not valid UTF-8",
            key: storedRawKey,
            cause: decoded.error,
            permanent: true,
          }),
        };
      }
      if (candidate.partPresence !== null || recovery === undefined) {
        return REMOVED;
      }
      return {
        ...REMOVED,
        historical: "historical-not-an-envelope",
        presence: recovery.evaluatePresence(null),
      };
    }
    raw = decoded.value;
  }
  const parts = decodeSourceRawEnvelope(raw);
  const presence =
    historical && recovery !== undefined
      ? { presence: recovery.evaluatePresence(parts) }
      : {};
  if (presence.presence !== undefined && parts === null) {
    return {
      ...REMOVED,
      ...presence,
      historical: "historical-not-an-envelope",
    };
  }
  if (requiredPart !== undefined && !parts?.[requiredPart]) {
    return presence.presence === undefined
      ? REMOVED
      : { ...REMOVED, ...presence, historical: "historical-part-absent" };
  }
  const listing = parts?.["listing"];
  if (listing === undefined) {
    return { ...REMOVED, ...presence };
  }
  const payload = Result.try((): unknown => JSON.parse(listing));
  if (
    payload.status === "error" ||
    !isRecord(payload.value) ||
    identityOfStoredListing(payload.value) !== candidate.documentId
  ) {
    return { ...REMOVED, ...presence };
  }
  return { type: "publisher-probe", payload: payload.value, ...presence };
};

const buildCandidate = async ({
  buildDecision,
  candidate,
  cycleSignal,
  payload,
  requiredPart,
  probePublisherPart,
  signal,
  withRemoteEffect,
}: Pick<
  ReadCanaryOptions,
  | "buildDecision"
  | "cycleSignal"
  | "requiredPart"
  | "signal"
  | "withRemoteEffect"
> & {
  candidate: CanaryCandidate;
  probePublisherPart: <T>(
    part: CanaryPublisherPart,
    documentId: string,
    operation: () => T,
  ) => T;
  payload: Record<string, unknown>;
}): Promise<CanaryRead> => {
  const read = await withRemoteEffect(
    async () =>
      await Result.tryPromise({
        try: async () => {
          if (signal.aborted) {
            return (
              cycleStopOf(cycleSignal) ?? { type: "read-timed-out" as const }
            );
          }
          const build = async () => await buildDecision(payload, signal);
          return requiredPart === undefined || candidate.documentId === null
            ? await build()
            : await probePublisherPart(
                requiredPart,
                candidate.documentId,
                build,
              );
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
  if (
    read.value.type === "cycle-ended" ||
    read.value.type === "read-timed-out"
  ) {
    return read.value;
  }
  return classifyCanaryBuild(read.value, candidate.documentId, requiredPart);
};

const finishCanaryRead = async ({
  candidate,
  listing,
  stampsAccepted,
  ...options
}: Omit<Parameters<typeof buildCandidate>[0], "payload"> & {
  listing: CandidateListing;
  stampsAccepted: boolean;
}): Promise<CanaryRead> => {
  if (listing.presence !== undefined && !stampsAccepted) {
    return { type: "unavailable", reason: "publisher" };
  }
  switch (listing.type) {
    case "stored-listing-error":
      return storedCopyUnreadable({
        candidate,
        copy: "listing",
        error: listing.error,
        cycleSignal: options.cycleSignal,
      });
    case "publisher-probe":
      return await buildCandidate({
        ...options,
        candidate,
        payload: listing.payload,
      });
    case "cycle-ended":
    case "read-timed-out":
    case "served":
    case "skipped":
    case "unavailable": {
      const { presence: _presence, ...read } = listing;
      return read;
    }
    default:
      listing satisfies never;
      return panic("Unhandled canary listing outcome");
  }
};

const loadDocumentCanaryCandidates = async (
  tx: Transaction,
  options: CanaryOptions,
) => {
  if (options.requiredPart === undefined) {
    return await selectDocumentCanary(tx, options);
  }
  const cap = Math.min(
    cycleCanaryLimit(options.state),
    MAX_DOCUMENT_CANARY_SKIPS - (options.state.skippedCanaries?.length ?? 0),
  );
  const proven = await selectDocumentCanary(tx, {
    ...options,
    presenceTier: "present",
    candidateLimit: cap,
  });
  if (proven.length === cap) {
    return proven;
  }
  return [
    ...proven,
    ...(await selectDocumentCanary(tx, {
      ...options,
      presenceTier: "unknown",
      candidateLimit: cap - proven.length,
    })),
  ];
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
        historicalPartAbsences: outcome.historicalPartAbsences,
        ...(outcome.historicalNonEnvelopes === undefined
          ? {}
          : { historicalNonEnvelopes: outcome.historicalNonEnvelopes }),
      }
    : outcome;
};

const readCanaryOutcome = async ({
  scopedDb,
  corpus,
  leaseToken,
  sourceId,
  state,
  identityOfStoredListing,
  ...readOptions
}: ReadCanaryOptions): Promise<DocumentCanaryOutcome> => {
  const skipped: DocumentCanarySkip[] = [];
  const historicalPartAbsences: SafeId<"caseLawDecision">[] = [];
  const historicalNonEnvelopes: SafeId<"caseLawDecision">[] = [];
  const observations = () => ({
    skipped,
    historicalPartAbsences,
    ...(historicalNonEnvelopes.length === 0 ? {} : { historicalNonEnvelopes }),
  });
  const { skippedCanaries: prior = [] } = state;
  if (identityOfStoredListing === undefined) {
    return { type: "none", retained: prior, ...observations() };
  }
  const retained = await retainedCanarySkips(scopedDb, prior);
  if (retained.length >= MAX_DOCUMENT_CANARY_SKIPS) {
    return { type: "none", retained, ...observations() };
  }
  const candidates = await scopedDb(
    async (tx) =>
      await loadDocumentCanaryCandidates(tx, {
        sourceId,
        requiredPart: readOptions.requiredPart,
        state: { ...state, skippedCanaries: retained },
      }),
  );
  const loadTombstones: CorpusTombstoneReader = async (locations) =>
    await scopedDb(
      async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
    );
  const primedTombstones = await Result.tryPromise(
    async () =>
      await prefetchCorpusTombstones(
        candidates.flatMap(({ inlineText, textS3Key }) =>
          inlineText || textS3Key === null ? [] : [textS3Key],
        ),
        loadTombstones,
      ),
  );
  // A failed prime leaves each actual read to obtain its own denial result.
  const readTombstones = primedTombstones.unwrapOr(loadTombstones);
  // Recovery after a confirmed missing object is a fresh lookup. Priming
  // that pointer earlier would lose the very repoint the recovery handles.
  const rereadTextKey = async (id: CanaryCandidate["id"]) =>
    await currentTextKey(scopedDb, id);
  const probePublisherPart = <T>(
    part: CanaryPublisherPart,
    documentId: string,
    operation: () => T,
  ) =>
    withPublisherPartProbe(scopedDb, sourceId, { part, documentId }, operation);

  // Historical part presence is evidence about the stored listing. Prepare
  // the bounded set without publisher calls, then stamp it under one lease
  // fence. A failed row fence still stops the ordered search at that row.
  const historical = new Map<CanaryCandidate["id"], CandidateListing>();
  const evidence: HistoricalPresenceStamp[] = [];
  if (readOptions.requiredPart !== undefined) {
    for (const candidate of candidates) {
      if (readOptions.signal.aborted) {
        break;
      }
      if (candidate.partPresence === null) {
        const listing = await prepareCandidateListing({
          sourceId,
          candidate,
          identityOfStoredListing,
          ...readOptions,
        });
        historical.set(candidate.id, listing);
        if (listing.presence !== undefined) {
          evidence.push({ candidate, presence: listing.presence });
        }
      }
    }
  }
  const stamped =
    evidence.length === 0
      ? new Set<CanaryCandidate["id"]>()
      : await stampHistoricalPartPresence({
          scopedDb,
          sourceId,
          leaseToken:
            leaseToken ??
            panic("A canary part probe requires the source lease"),
          evidence,
        });

  // The first candidate that is not stepped over ends the publisher search.
  // At most MAX_CANARY_SKIPS_PER_CYCLE rounds; a reconciliation hold takes one.
  const limit = cycleCanaryLimit(state);
  for (let index = 0; index < MAX_CANARY_SKIPS_PER_CYCLE; index += 1) {
    const candidate = index < limit ? candidates.at(index) : undefined;
    if (candidate === undefined) {
      break;
    }
    const stop = cycleStopOf(readOptions.cycleSignal);
    if (stop !== undefined) {
      return { ...stop, retained, ...observations() };
    }
    // Marked since the selection: left out like an unselected row, no skip.
    if (!(await candidateTextShownNow(scopedDb, candidate.id))) {
      continue;
    }
    const storedText = candidate.eligible
      ? await readStoredText({
          candidate,
          corpus,
          readTombstones,
          rereadTextKey,
          ...readOptions,
        })
      : undefined;
    const listing =
      storedText ??
      historical.get(candidate.id) ??
      (await prepareCandidateListing({
        sourceId,
        candidate,
        identityOfStoredListing,
        ...readOptions,
      }));
    const read = await finishCanaryRead({
      candidate,
      listing,
      probePublisherPart,
      stampsAccepted: stamped.has(candidate.id),
      ...readOptions,
    });
    if (read.type !== "skipped") {
      return { ...read, retained, ...observations() };
    }
    if (read.historical === "historical-part-absent") {
      historicalPartAbsences.push(candidate.id);
    } else if (read.historical === "historical-not-an-envelope") {
      historicalNonEnvelopes.push(candidate.id);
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
      skipped.length === cycleCanaryLimit(state) && remaining > skipped.length
        ? "skip-limit"
        : "none",
    retained,
    ...observations(),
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

const retainedPartProbeTarget = async ({
  scopedDb,
  sourceId,
  state,
  signal,
  recovery,
}: Pick<ReadCanaryOptions, "scopedDb" | "sourceId" | "state" | "signal"> & {
  recovery: NonNullable<ReturnType<typeof publisherPartRecoveryFor>>;
}) => {
  const part = state.canaryPart;
  if (part === undefined) {
    return undefined;
  }
  const row = caseLawDecisions;
  const [stored] = await scopedDb(
    async (tx) =>
      await tx
        .select({
          id: row.id,
          raw: row.sourceRaw,
          key: row.sourceRawS3Key,
          updateToken: timestampCasToken(row.updatedAt),
          ...decisionTextAvailabilitySelection(row),
        })
        .from(row)
        .where(
          and(
            eq(row.sourceId, sourceId),
            eq(row.sourceDocumentId, state.documentId),
            decisionTextReadableSql(row),
          ),
        )
        .limit(1),
  );
  if (stored === undefined) {
    return undefined;
  }
  if (stored.raw !== null) {
    return recovery.targetFromRaw(part, stored.raw);
  }
  if (stored.key === null) {
    return undefined;
  }
  const { key } = stored;
  const read = await readAdmittedCaseLawPayload(
    caseLawPayloadOwnerFromRow({
      decisionId: stored.id,
      generation: stored.updateToken,
      redactedAt: stored.redactedAt,
      textWithdrawnAt: stored.textWithdrawnAt,
    }),
    async ({ readStoredRawFromS3 }) =>
      await checkedPayloadReader(readStoredRawFromS3).read(
        key,
        undefined,
        signal,
      ),
  );
  if (read.status === "error") {
    if (isStoredPayloadMismatch(read.error)) {
      logger.warn("case_law.document_canary.payload_mismatched", {
        sourceId,
        decisionId: stored.id,
        documentId: state.documentId,
        part,
        key,
      });
    }
    return undefined;
  }
  if (read.value === null) {
    return undefined;
  }
  const bytes = read.value;
  const raw = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  return raw.isOk() ? recovery.targetFromRaw(part, raw.value) : undefined;
};

type HeldPartProbeOutcome =
  | { type: "served" | "no-address" }
  | { type: "absent"; evidence: PublisherPartAbsence }
  | { type: "refused" | "unavailable"; error?: AdapterFetchError };

export const probeHeldCanaryPart = async (
  options: Pick<
    ReadCanaryOptions,
    "scopedDb" | "sourceId" | "state" | "signal"
  > & { adapterKey: string },
): Promise<HeldPartProbeOutcome> => {
  const { scopedDb, sourceId, state, signal } = options;
  const part = state.canaryPart;
  if (part === undefined) {
    return { type: "no-address" };
  }
  const recovery = publisherPartRecoveryFor(options.adapterKey);
  if (recovery === undefined) {
    return { type: "no-address" };
  }
  const target =
    state.partProbeTarget ??
    (await retainedPartProbeTarget({ ...options, recovery })) ??
    recovery.legacyTarget(part, state.documentId);
  if (target?.type !== part) {
    return { type: "no-address" };
  }
  const attempt = await Result.tryPromise({
    try: async () =>
      await withPublisherPartProbe(
        scopedDb,
        sourceId,
        { part, documentId: state.documentId },
        async () => await recovery.probe(target, state.documentId, signal),
      ),
    catch: (error) => error,
  });
  const result = attempt.andThen((read) => read);
  if (result.isErr()) {
    const error = result.error;
    return error instanceof AdapterFetchError
      ? {
          type:
            error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
              ? "refused"
              : "unavailable",
          error,
        }
      : { type: "unavailable" };
  }
  return result.value;
};
