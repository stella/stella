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
    .limit(1);
};

export type DocumentCanaryOutcome =
  | { type: "served" }
  | { type: "unavailable"; error?: AdapterFetchError }
  | { type: "removed"; id: SafeId<"caseLawDecision"> }
  | { type: "none" };

type ReadCanaryOptions = CanaryOptions & {
  scopedDb: IngestionScopedDb;
  buildDecision: SourceReconciliation["buildDecision"];
  signal: AbortSignal;
  withRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
};

export const readDocumentCanary = async ({
  scopedDb,
  sourceId,
  state,
  buildDecision,
  signal,
  withRemoteEffect,
}: ReadCanaryOptions): Promise<DocumentCanaryOutcome> => {
  if ((state.removedCanaryIds?.length ?? 0) >= MAX_DOCUMENT_CANARY_SKIPS) {
    return { type: "none" };
  }
  const candidate = (
    await scopedDb(
      async (tx) => await selectDocumentCanary(tx, { sourceId, state }),
    )
  ).at(0);
  if (candidate === undefined) {
    return { type: "none" };
  }
  let raw = candidate.sourceRaw;
  const storedRawKey = candidate.sourceRawS3Key;
  if (raw === null && storedRawKey !== null) {
    const read = await withRemoteEffect(
      async () => await readStoredRawFromS3(storedRawKey, undefined, signal),
    );
    if (read.status === "error") {
      return { type: "unavailable" };
    }
    raw = read.value === null ? null : new TextDecoder().decode(read.value);
  }
  const listing =
    raw === null ? undefined : decodeSourceRawEnvelope(raw)?.["listing"];
  if (listing === undefined) {
    return { type: "removed", id: candidate.id };
  }
  const payload = Result.try((): unknown => JSON.parse(listing));
  if (payload.status === "error") {
    return { type: "removed", id: candidate.id };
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
      return { type: "unavailable" };
    }
    if (built.permanentlyUnavailable === true) {
      return { type: "removed", id: candidate.id };
    }
    return hasFullyReadDocument(built.decision)
      ? { type: "served" }
      : { type: "unavailable" };
  }
  return built.type === "unkeyable" ||
    (built.type === "detail-unavailable" &&
      built.permanentlyUnavailable === true)
    ? { type: "removed", id: candidate.id }
    : { type: "unavailable" };
};
