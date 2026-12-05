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
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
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

import type { Transaction } from "@/api/db/root";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import type { SafeId } from "@/api/lib/branded-types";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { reconciliationOwnsPart } from "@/api/lib/legal-search/reconciliation-store";
import { isRecord } from "@/api/lib/type-guards";

const MAX_CANARY_REMOVALS_PER_CYCLE = 3;
// Match the whitespace trimmed by hasFullyReadDocument.
const FULLTEXT_WHITESPACE =
  " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

// These canonical projections are populated only by parsing the stored
// part. Offloaded envelopes can therefore prove eligibility without an S3 read.
const STORED_PART_FIELDS: Record<CanaryPublisherPart, readonly string[]> = {
  notice: ["noticeCelex"],
  formex: [
    "formexCelex",
    "formexEcli",
    "formexAuthors",
    "reportsSequence",
    "reportsPages",
  ],
};
const hasStoredCanaryPart = (part: CanaryPublisherPart) => {
  const { sourceRaw, sourceRawContentType, metadata } = caseLawDecisions;
  return sql`CASE WHEN ${sourceRaw} IS NOT NULL AND ${sourceRawContentType} = ${SOURCE_RAW_ENVELOPE_CONTENT_TYPE}
    THEN CASE WHEN pg_input_is_valid(${sourceRaw}, 'jsonb')
      THEN coalesce(${sourceRaw}::text::jsonb -> 'parts' ->> ${part}, '') <> ''
      ELSE false END
    ELSE ${metadata} ?| ARRAY[${sql.join(
      STORED_PART_FIELDS[part].map((key) => sql`${key}::text`),
      sql`, `,
    )}]
  END`;
};

type CanaryOptions = {
  sourceId: SafeId<"caseLawSource">;
  state: OrderedDocumentHoldState;
  requiredPart?: CanaryPublisherPart | undefined;
};

export const selectDocumentCanary = (
  tx: Transaction,
  { sourceId, state, requiredPart }: CanaryOptions,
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
        sql`coalesce(jsonb_extract_path_text(${row.metadata}, ${PARTIAL_OBSERVATION_KEY}, ${PARTIAL_OBSERVATION_FIELD.DETAIL}), ${OBSERVATION_DETAIL.COMPLETE}) = ${OBSERVATION_DETAIL.COMPLETE}`,
        ne(row.sourceDocumentId, state.documentId),
        requiredPart === undefined
          ? undefined
          : hasStoredCanaryPart(requiredPart),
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
      Math.min(
        state.origin === "reconciliation" ? 1 : MAX_CANARY_REMOVALS_PER_CYCLE,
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

const readCandidate = async ({
  candidate,
  buildDecision,
  requiredPart,
  identityOfStoredListing,
  signal,
  withRemoteEffect,
}: Pick<
  ReadCanaryOptions,
  "buildDecision" | "requiredPart" | "signal" | "withRemoteEffect"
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
    async (tx) =>
      await selectDocumentCanary(tx, {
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
