import { Result } from "better-result";
import { and, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";

import {
  decodeSourceRawEnvelope,
  type SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  hasFullyReadDocument,
  MAX_DOCUMENT_CANARY_SKIPS,
  type OrderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";

import type { Transaction } from "@/api/db/root";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import type { SafeId } from "@/api/lib/branded-types";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";

const MAX_CANARY_REMOVALS_PER_CYCLE = 3;
// Match the whitespace trimmed by hasFullyReadDocument.
const FULLTEXT_WHITESPACE =
  " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

type CanaryOptions = {
  sourceId: SafeId<"caseLawSource">;
  state: OrderedDocumentHoldState;
};

export const selectDocumentCanary = (
  tx: Transaction,
  { sourceId, state }: CanaryOptions,
) => {
  const { removedCanaryIds = [] } = state;
  const row = caseLawDecisions;
  return tx
    .select({
      id: row.id,
      documentId: row.sourceDocumentId,
      sourceRaw: row.sourceRaw,
      sourceRawS3Key: row.sourceRawS3Key,
    })
    .from(row)
    .where(
      and(
        eq(row.sourceId, sourceId),
        isNotNull(row.fulltext),
        sql`btrim(${row.fulltext}, ${FULLTEXT_WHITESPACE}) <> ''`,
        isNull(row.redactedAt),
        ne(row.sourceDocumentId, state.documentId),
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
      Math.min(
        MAX_CANARY_REMOVALS_PER_CYCLE,
        MAX_DOCUMENT_CANARY_SKIPS - removedCanaryIds.length,
      ),
    );
};

type CanaryRead =
  | { type: "served" }
  | { type: "unavailable"; error?: AdapterFetchError }
  | { type: "removed" };

export type DocumentCanaryOutcome = (
  Exclude<CanaryRead, { type: "removed" }> | { type: "none" | "removal-limit" }
) & { removedIds: SafeId<"caseLawDecision">[] };

type ReadCanaryOptions = CanaryOptions & {
  scopedDb: IngestionScopedDb;
  buildDecision: SourceReconciliation["buildDecision"];
  identityOfStoredListing: SourceReconciliation["identityOfStoredListing"];
  signal: AbortSignal;
  withRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
};

type CanaryCandidate = Awaited<ReturnType<typeof selectDocumentCanary>>[number];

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
  const listing =
    raw === null ? undefined : decodeSourceRawEnvelope(raw)?.["listing"];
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
  const built = read.value;
  if (built.type === "built") {
    if (built.decision.sourceDocumentId !== candidate.documentId) {
      return { type: "removed" };
    }
    if (built.permanentlyUnavailable === true) {
      return { type: "removed" };
    }
    return hasFullyReadDocument(built.decision)
      ? { type: "served" }
      : { type: "unavailable" };
  }
  return built.type === "unkeyable" ||
    (built.type === "detail-unavailable" &&
      built.permanentlyUnavailable === true)
    ? { type: "removed" }
    : { type: "unavailable" };
};

export const readDocumentCanary = async ({
  scopedDb,
  sourceId,
  state,
  identityOfStoredListing,
  ...readOptions
}: ReadCanaryOptions): Promise<DocumentCanaryOutcome> => {
  const removedIds: SafeId<"caseLawDecision">[] = [];
  if (
    identityOfStoredListing === undefined ||
    (state.removedCanaryIds?.length ?? 0) >= MAX_DOCUMENT_CANARY_SKIPS
  ) {
    return { type: "none", removedIds };
  }
  const candidates = await scopedDb(
    async (tx) => await selectDocumentCanary(tx, { sourceId, state }),
  );
  for (const candidate of candidates) {
    const read = await readCandidate({
      candidate,
      identityOfStoredListing,
      ...readOptions,
    });
    if (read.type !== "removed") {
      return { ...read, removedIds };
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
  };
};
