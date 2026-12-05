import { Result } from "better-result";
import {
  and,
  desc,
  eq,
  isNotNull,
  isNull,
  ne,
  notExists,
  sql,
} from "drizzle-orm";

import {
  decodeSourceRawEnvelope,
  type SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type CanaryPublisherPart,
  hasFullyReadDocument,
  MAX_DOCUMENT_CANARY_SKIPS,
  type OrderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import {
  OBSERVATION_DETAIL,
  observationDetailOf,
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
} from "@stll/case-law-ingestion-core/partial-observation";
import {
  type SourceRawPartPresence,
  sourceRawPartPresence,
} from "@stll/case-law-ingestion-core/source-raw-envelope";

import type { Transaction } from "@/api/db/root";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { reconciliationOwnsPart } from "@/api/lib/legal-search/reconciliation-store";
import { isRecord } from "@/api/lib/type-guards";

const MAX_CANARY_REMOVALS_PER_CYCLE = 3;
// Match the whitespace trimmed by hasFullyReadDocument.
const FULLTEXT_WHITESPACE =
  " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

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
  const { removedCanaryIds = [] } = state;
  const row = caseLawDecisions;
  const partPredicate =
    presenceTier === "present"
      ? sql`jsonb_extract_path_text(${row.sourceRawPartPresence}, ${requiredPart}) = 'present'`
      : isNull(row.sourceRawPartPresence);
  return tx
    .select({
      id: row.id,
      documentId: row.sourceDocumentId,
      sourceRaw: row.sourceRaw,
      sourceRawS3Key: row.sourceRawS3Key,
      partPresence: row.sourceRawPartPresence,
    })
    .from(row)
    .where(
      and(
        eq(row.sourceId, sourceId),
        isNotNull(row.fulltext),
        sql`btrim(${row.fulltext}, ${FULLTEXT_WHITESPACE}) <> ''`,
        isNull(row.redactedAt),
        sql`coalesce(jsonb_extract_path_text(${row.metadata}, ${PARTIAL_OBSERVATION_KEY}, ${PARTIAL_OBSERVATION_FIELD.DETAIL}), ${OBSERVATION_DETAIL.COMPLETE}) = ${OBSERVATION_DETAIL.COMPLETE}`,
        ne(row.sourceDocumentId, state.documentId),
        requiredPart === undefined ? undefined : partPredicate,
        notExists(reconciliationOwnsPart(tx, sourceId, row.sourceDocumentId)),
        removedCanaryIds.length === 0
          ? undefined
          : sql`${row.id} NOT IN (${sql.join(
              removedCanaryIds.map((id) => sql`${id}`),
              sql`, `,
            )})`,
      ),
    )
    .orderBy(desc(row.createdAt), desc(row.id))
    .limit(
      candidateLimit ??
        Math.min(
          state.origin === "reconciliation" ? 1 : MAX_CANARY_REMOVALS_PER_CYCLE,
          MAX_DOCUMENT_CANARY_SKIPS - removedCanaryIds.length,
        ),
    );
};

type CanaryRead =
  | { type: "served" }
  | { type: "unavailable"; error?: AdapterFetchError }
  | { type: "removed"; reason?: "historical-part-absent" };

export type DocumentCanaryOutcome = (
  Exclude<CanaryRead, { type: "removed" }> | { type: "none" | "removal-limit" }
) & {
  removedIds: SafeId<"caseLawDecision">[];
  historicalPartAbsences: SafeId<"caseLawDecision">[];
};

type ReadCanaryOptions = CanaryOptions & {
  scopedDb: IngestionScopedDb;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  buildDecision: SourceReconciliation["buildDecision"];
  identityOfStoredListing: SourceReconciliation["identityOfStoredListing"];
  signal: AbortSignal;
  withRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
};

type CanaryCandidate = Awaited<ReturnType<typeof selectDocumentCanary>>[number];

const classifyCanaryBuild = (
  built: Awaited<ReturnType<SourceReconciliation["buildDecision"]>>,
  documentId: CanaryCandidate["documentId"],
  requiredPart: CanaryPublisherPart | undefined,
): CanaryRead => {
  if (
    (built.type === "built" || built.type === "detail-unavailable") &&
    built.pendingPart !== undefined
  ) {
    return { type: "unavailable", error: built.pendingPart.failure };
  }
  if (built.type === "built") {
    if (built.decision.sourceDocumentId !== documentId) {
      return { type: "removed" };
    }
    if (built.permanentlyUnavailable === true) {
      return { type: "removed" };
    }
    if (requiredPart !== undefined) {
      const parts = decodeSourceRawEnvelope(built.decision.sourceRaw ?? "");
      if (parts === null) {
        return { type: "unavailable" };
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
        return { type: partRemoved ? "removed" : "unavailable" };
      }
    }

    return hasFullyReadDocument(built.decision) &&
      observationDetailOf(built.decision) === OBSERVATION_DETAIL.COMPLETE
      ? { type: "served" }
      : { type: "unavailable" };
  }
  return built.type === "unkeyable" ||
    (built.type === "detail-unavailable" &&
      built.permanentlyUnavailable === true)
    ? { type: "removed" }
    : { type: "unavailable" };
};

const stampHistoricalPartPresence = async ({
  scopedDb,
  sourceId,
  leaseToken,
  candidate,
  presence,
}: Pick<ReadCanaryOptions, "scopedDb" | "sourceId" | "leaseToken"> & {
  candidate: CanaryCandidate;
  presence: SourceRawPartPresence;
}): Promise<boolean> =>
  await scopedDb(async (tx) => {
    const row = caseLawDecisions;
    const lease = caseLawSources;
    const plan = replayWrite(caseLawDecisions, {
      sourceRawPartPresence: presence,
    });
    // audit: skip — derived presence of the retained court response
    const stamped = await tx
      .update(caseLawDecisions)
      .set(plan.set)
      .where(
        and(
          plan.setWhere,
          eq(row.id, candidate.id),
          eq(row.sourceId, sourceId),
          isNull(row.redactedAt),
          isNull(row.sourceRawPartPresence),
          sql`${row.sourceRawS3Key} IS NOT DISTINCT FROM ${candidate.sourceRawS3Key}`,
          sql`${row.sourceRaw} IS NOT DISTINCT FROM ${candidate.sourceRaw}`,
          sql`EXISTS (SELECT 1 FROM ${lease} WHERE ${lease.id} = ${sourceId}
        AND ${lease.ingestionLeaseToken} = ${leaseToken}
        AND ${lease.ingestionLeaseExpiresAt} > now())`,
        ),
      )
      .returning({ id: row.id });
    return stamped.length === 1;
  });

const readCandidate = async ({
  candidate,
  buildDecision,
  requiredPart,
  identityOfStoredListing,
  signal,
  withRemoteEffect,
  stampPresence,
}: Pick<
  ReadCanaryOptions,
  "buildDecision" | "requiredPart" | "signal" | "withRemoteEffect"
> & {
  identityOfStoredListing: NonNullable<
    SourceReconciliation["identityOfStoredListing"]
  >;
} & {
  candidate: CanaryCandidate;
  stampPresence: (presence: SourceRawPartPresence) => Promise<boolean>;
}): Promise<CanaryRead> => {
  let raw = candidate.sourceRaw;
  const storedRawKey = candidate.sourceRawS3Key;
  if (raw === null && storedRawKey !== null) {
    const read = await withRemoteEffect(
      async () => await readStoredRawFromS3(storedRawKey, undefined, signal),
    );
    if (read.status === "error") {
      return { type: "unavailable" };
    }
    const bytes = read.value;
    if (bytes === null) {
      return { type: "removed" };
    }
    const decoded = Result.try(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (decoded.status === "error") {
      return { type: "removed" };
    }
    raw = decoded.value;
  }
  const parts = raw === null ? null : decodeSourceRawEnvelope(raw);
  if (
    requiredPart !== undefined &&
    candidate.partPresence === null &&
    parts !== null
  ) {
    if (!(await stampPresence(sourceRawPartPresence(parts)))) {
      return { type: "unavailable" };
    }
    if (!parts[requiredPart]) {
      return { type: "removed", reason: "historical-part-absent" };
    }
  }
  if (requiredPart !== undefined && !parts?.[requiredPart]) {
    return { type: "removed" };
  }
  const listing = parts?.["listing"];
  if (listing === undefined) {
    return { type: "removed" };
  }
  const payload = Result.try((): unknown => JSON.parse(listing));
  if (
    payload.status === "error" ||
    !isRecord(payload.value) ||
    identityOfStoredListing(payload.value) !== candidate.documentId
  ) {
    return { type: "removed" };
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
      ? { type: "unavailable", error: read.error }
      : { type: "unavailable" };
  }
  return classifyCanaryBuild(read.value, candidate.documentId, requiredPart);
};

const loadDocumentCanaryCandidates = async (
  tx: Transaction,
  options: CanaryOptions,
) => {
  if (options.requiredPart === undefined) {
    return await selectDocumentCanary(tx, options);
  }
  const cap = Math.min(
    options.state.origin === "reconciliation"
      ? 1
      : MAX_CANARY_REMOVALS_PER_CYCLE,
    MAX_DOCUMENT_CANARY_SKIPS - (options.state.removedCanaryIds?.length ?? 0),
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

export const readDocumentCanary = async ({
  scopedDb,
  sourceId,
  leaseToken,
  state,
  identityOfStoredListing,
  ...readOptions
}: ReadCanaryOptions): Promise<DocumentCanaryOutcome> => {
  const removedIds: SafeId<"caseLawDecision">[] = [];
  const historicalPartAbsences: SafeId<"caseLawDecision">[] = [];
  if (
    identityOfStoredListing === undefined ||
    (state.removedCanaryIds?.length ?? 0) >= MAX_DOCUMENT_CANARY_SKIPS
  ) {
    return { type: "none", removedIds, historicalPartAbsences };
  }
  const candidates = await scopedDb(
    async (tx) =>
      await loadDocumentCanaryCandidates(tx, {
        sourceId,
        state,
        requiredPart: readOptions.requiredPart,
      }),
  );
  for (const candidate of candidates) {
    const read = await readCandidate({
      candidate,
      identityOfStoredListing,
      ...readOptions,
      stampPresence: async (presence) =>
        await stampHistoricalPartPresence({
          scopedDb,
          sourceId,
          leaseToken,
          candidate,
          presence,
        }),
    });
    if (read.type !== "removed") {
      return { ...read, removedIds, historicalPartAbsences };
    }
    if (read.reason === "historical-part-absent") {
      historicalPartAbsences.push(candidate.id);
    }
    removedIds.push(candidate.id);
  }
  const remaining =
    MAX_DOCUMENT_CANARY_SKIPS - (state.removedCanaryIds?.length ?? 0);
  return {
    type:
      removedIds.length === MAX_CANARY_REMOVALS_PER_CYCLE &&
      remaining > removedIds.length
        ? "removal-limit"
        : "none",
    removedIds,
    historicalPartAbsences,
  };
};
