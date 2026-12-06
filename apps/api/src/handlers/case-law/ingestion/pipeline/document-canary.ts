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
  type SQLWrapper,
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

import type { Transaction } from "@/api/db/root";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { withPublisherPartProbe } from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { publisherPartRecoveryFor } from "@/api/handlers/case-law/ingestion/pipeline/publisher-part-recovery";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { reconciliationOwnsPart } from "@/api/lib/legal-search/reconciliation-store";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

const MAX_CANARY_REMOVALS_PER_CYCLE = 3;
// Match the whitespace trimmed by hasFullyReadDocument.
const FULLTEXT_WHITESPACE =
  " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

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
  state.origin === "reconciliation" ? 1 : MAX_CANARY_REMOVALS_PER_CYCLE;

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
  const limit =
    candidateLimit ??
    Math.min(
      cycleCanaryLimit(state),
      MAX_DOCUMENT_CANARY_SKIPS - removedCanaryIds.length,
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
  const hasText = sql`btrim(${row.fulltext}, ${FULLTEXT_WHITESPACE}) <> ''`;
  const candidates = tx
    .select({
      id: row.id,
      documentId: row.sourceDocumentId,
      sourceRaw: row.sourceRaw,
      sourceRawS3Key: row.sourceRawS3Key,
      partPresence: row.sourceRawPartPresence,
      createdAt: row.createdAt,
      fulltext: row.fulltext,
      metadata: row.metadata,
    })
    .from(row)
    .where(
      and(
        eq(row.sourceId, sourceId),
        isNotNull(row.fulltext),
        unknown ? undefined : hasText,
        isNull(row.redactedAt),
        unknown ? undefined : completedDetail(row.metadata),
        ne(row.sourceDocumentId, state.documentId),
        partPresencePredicate(row.sourceRawPartPresence, requiredPart, unknown),
        partIndexReady,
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
    .limit(limit)
    .as("canary_candidates");
  return tx
    .select({
      id: candidates.id,
      documentId: candidates.documentId,
      sourceRaw: candidates.sourceRaw,
      sourceRawS3Key: candidates.sourceRawS3Key,
      partPresence: candidates.partPresence,
      eligible: unknown
        ? sql<boolean>`btrim(${candidates.fulltext}, ${FULLTEXT_WHITESPACE}) <> '' and ${completedDetail(candidates.metadata)}`
        : sql<boolean>`true`,
    })
    .from(candidates)
    .orderBy(desc(candidates.createdAt), desc(candidates.id))
    .limit(limit);
};

type CanaryRead =
  | { type: "served" }
  | { type: "unavailable"; error?: AdapterFetchError }
  | {
      type: "removed";
      reason?: "historical-part-absent" | "historical-not-an-envelope";
    };

export type DocumentCanaryOutcome = (
  Exclude<CanaryRead, { type: "removed" }> | { type: "none" | "removal-limit" }
) & {
  removedIds: SafeId<"caseLawDecision">[];
  historicalPartAbsences: SafeId<"caseLawDecision">[];
  historicalNonEnvelopes?: SafeId<"caseLawDecision">[];
};

type ReadCanaryOptions = CanaryOptions & {
  adapterKey: string;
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
    await recordSystemAudit(tx, "system:case-law-canary-presence", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { stampedDecisions: stamped.length },
    });
    return stamped.length === 1;
  });

const removeHistoricalCandidate = async ({
  reason,
  part,
  candidate,
  stampPresence,
}: {
  reason: HistoricalPartSkipReason;
  part: CanaryPublisherPart | undefined;
  candidate: CanaryCandidate;
  stampPresence: (presence: SourceRawPartPresence) => Promise<boolean>;
}): Promise<CanaryRead> => {
  if (
    part !== undefined &&
    candidate.partPresence === null &&
    !(await stampPresence(skippedHistoricalPartPresence(reason)))
  ) {
    return { type: "unavailable" };
  }
  return { type: "removed" };
};

const readCandidate = async ({
  candidate,
  scopedDb,
  sourceId,
  adapterKey,
  buildDecision,
  requiredPart,
  identityOfStoredListing,
  signal,
  withRemoteEffect,
  stampPresence,
}: Pick<
  ReadCanaryOptions,
  | "adapterKey"
  | "buildDecision"
  | "requiredPart"
  | "signal"
  | "withRemoteEffect"
  | "scopedDb"
  | "sourceId"
> & {
  identityOfStoredListing: NonNullable<
    SourceReconciliation["identityOfStoredListing"]
  >;
} & {
  candidate: CanaryCandidate;
  stampPresence: (presence: SourceRawPartPresence) => Promise<boolean>;
}): Promise<CanaryRead> => {
  const remove = async (reason: HistoricalPartSkipReason) =>
    await removeHistoricalCandidate({
      reason,
      part: requiredPart,
      candidate,
      stampPresence,
    });
  if (!candidate.eligible) {
    return await remove("ineligible");
  }
  const recovery = publisherPartRecoveryFor(adapterKey);
  let raw = candidate.sourceRaw;
  const storedRawKey = candidate.sourceRawS3Key;
  if (raw === null) {
    if (storedRawKey === null) {
      return await remove("no-raw");
    }
    const read = await withRemoteEffect(
      async () => await readStoredRawFromS3(storedRawKey, undefined, signal),
    );
    if (read.status === "error") {
      return { type: "unavailable" };
    }
    const bytes = read.value;
    if (bytes === null) {
      return await remove("object-missing");
    }
    const decoded = Result.try(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (decoded.status === "error") {
      if (
        requiredPart === undefined ||
        candidate.partPresence !== null ||
        recovery === undefined
      ) {
        return { type: "removed" };
      }
      return (await stampPresence(recovery.evaluatePresence(null)))
        ? { type: "removed", reason: "historical-not-an-envelope" }
        : { type: "unavailable" };
    }
    raw = decoded.value;
  }
  const parts = decodeSourceRawEnvelope(raw);
  if (
    requiredPart !== undefined &&
    candidate.partPresence === null &&
    recovery !== undefined
  ) {
    if (!(await stampPresence(recovery.evaluatePresence(parts)))) {
      return { type: "unavailable" };
    }
    if (parts === null) {
      return { type: "removed", reason: "historical-not-an-envelope" };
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
        const build = async () => await buildDecision(payload.value, signal);
        return requiredPart === undefined || candidate.documentId === null
          ? await build()
          : await withPublisherPartProbe(
              scopedDb,
              sourceId,
              { part: requiredPart, documentId: candidate.documentId },
              build,
            );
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
    cycleCanaryLimit(options.state),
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
  const historicalNonEnvelopes: SafeId<"caseLawDecision">[] = [];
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
  // Each round may stamp one candidate. The same bound applies to recovery reads.
  for (let index = 0; index < MAX_CANARY_REMOVALS_PER_CYCLE; index += 1) {
    const candidate = candidates.at(index);
    if (candidate === undefined) {
      break;
    }
    const read = await readCandidate({
      candidate,
      scopedDb,
      sourceId,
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
      return {
        ...read,
        removedIds,
        historicalPartAbsences,
        ...(historicalNonEnvelopes.length === 0
          ? {}
          : { historicalNonEnvelopes }),
      };
    }
    if (read.reason === "historical-part-absent") {
      historicalPartAbsences.push(candidate.id);
    } else if (read.reason === "historical-not-an-envelope") {
      historicalNonEnvelopes.push(candidate.id);
    }
    removedIds.push(candidate.id);
  }
  const remaining =
    MAX_DOCUMENT_CANARY_SKIPS - (state.removedCanaryIds?.length ?? 0);
  return {
    type:
      removedIds.length === cycleCanaryLimit(state) &&
      remaining > removedIds.length
        ? "removal-limit"
        : "none",
    removedIds,
    historicalPartAbsences,
    ...(historicalNonEnvelopes.length === 0 ? {} : { historicalNonEnvelopes }),
  };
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
        .select({ raw: row.sourceRaw, key: row.sourceRawS3Key })
        .from(row)
        .where(
          and(
            eq(row.sourceId, sourceId),
            eq(row.sourceDocumentId, state.documentId),
            isNull(row.redactedAt),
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
  const read = await readStoredRawFromS3(stored.key, undefined, signal);
  if (read.status === "error" || read.value === null) {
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
    "adapterKey" | "scopedDb" | "sourceId" | "state" | "signal"
  >,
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
