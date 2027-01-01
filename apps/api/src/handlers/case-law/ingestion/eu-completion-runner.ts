import { type InferOk, panic, Result, TaggedError } from "better-result";
import { asc, eq } from "drizzle-orm";
import { TransformStream } from "node:stream/web";

import { EU_ECJ_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/eu-ecj.metadata-urls";
import { withPublisherRequestRateLimit } from "@stll/case-law-adapters/publisher-policy";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  type IngestionResult,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type SourceRawParts,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { createSha256 } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { createReceiptedIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  ECJ_LANGUAGES,
  euEcjAdapter,
  isValidCelex,
  readDecisionsByCelex,
  refreshEcjStoredFormex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  isHeldPublisherPartDeferral,
  withPublisherPartSource,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import {
  extendPublisherRefusalHold,
  settlePublisherRefusalHold,
} from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import { printedDecisionJudgesForStorage } from "@/api/handlers/case-law/judges/decision-judges";
import {
  checkedPayloadReader,
  isStoredPayloadMismatch,
} from "@/api/lib/case-law/checked-payload-reader";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import {
  lockCaseLawCompletionDecision,
  lockCaseLawSourceRows,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  type CorpusByteSourceSeams,
  parsePersistedCorpusAst,
  readCorpusForRecovery,
} from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { OBSERVATION_DETAIL } from "@/api/lib/legal-search/partial-observation-sql";
import { StoredRawBudgetError } from "@/api/lib/legal-search/stored-raw";

import {
  EU_COMPLETION_LIMITS,
  type EuCompletionRowOptions,
  type EuCompletionRowOutcome,
  EuCompletionStop,
} from "./eu-completion";
import {
  ecjCompletionFingerprint,
  protectEcjCompletion,
  protectEcjFormexParts,
  protectEcjLegacyDocument,
} from "./eu-completion-protection";
import {
  completionPartOwnedTx,
  CompletionPayloadTooLarge,
  euCompletionDecisionNotWithdrawn,
} from "./eu-completion-store";
import type {
  createEuCompletionStore,
  EuCompletionFailure,
  EuCompletionReceipt,
} from "./eu-completion-store";

class CompletionReviewRequired extends TaggedError("CompletionReviewRequired")<{
  message: string;
}> {}
class CompletionSupersededByCrawl extends TaggedError(
  "CompletionSupersededByCrawl",
)<{ message: string }> {}
class CompletionPublisherGone extends TaggedError("CompletionPublisherGone")<{
  message: string;
}> {}
class CompletionWithdrawn extends TaggedError("CompletionWithdrawn")<{
  message: string;
}> {}
class CompletionStageFailure extends TaggedError("CompletionStageFailure")<{
  message: string;
  code: EuCompletionFailure["code"];
  scope: EuCompletionFailure["scope"];
  cause: unknown;
}> {}

const MAX_COMPLETION_JUDGES = 1000;
const COMPLETION_DEFER_MS = 60_000;
const digest = (payload: string) =>
  createSha256().update(payload).digest("hex");

/** The canonical writer and storage APIs still reject promises; this is their typed boundary. */
const legacyOperation = async <T>(operation: () => Promise<T>) =>
  await Result.tryPromise({ try: operation, catch: (error) => error });

const loadDecisionTx = async (tx: Transaction, receipt: EuCompletionReceipt) =>
  await Result.gen(async function* () {
    const row = yield* Result.await(
      legacyOperation(
        async () =>
          await lockCaseLawCompletionDecision({
            tx,
            decisions: caseLawDecisions,
            decisionId: receipt.decisionId,
            sourceId: receipt.sourceId,
          }),
      ),
    );
    const unredacted = row?.redactedAt === null;
    if (!unredacted) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Decision missing or redacted",
        }),
      );
    }
    // A withdrawal may commit while the lock waits. Read its marker with the
    // next statement snapshot after acquiring the decision lock.
    const withdrawal =
      (yield* Result.await(
        legacyOperation(
          async () =>
            await tx
              .select({ notWithdrawn: euCompletionDecisionNotWithdrawn() })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, row.id))
              .limit(1),
        ),
      )).at(0) ?? panic("Locked completion decision disappeared");
    if (!withdrawal.notWithdrawn) {
      return Result.err(
        new CompletionWithdrawn({ message: "Decision has been withdrawn" }),
      );
    }
    const judges = yield* Result.await(
      legacyOperation(
        async () =>
          await readBounded(
            tx
              .select({
                role: caseLawDecisionJudges.role,
                nameAsPrinted: caseLawDecisionJudges.nameAsPrinted,
              })
              .from(caseLawDecisionJudges)
              .where(eq(caseLawDecisionJudges.decisionId, row.id))
              .orderBy(
                asc(caseLawDecisionJudges.role),
                asc(caseLawDecisionJudges.position),
              ),
            MAX_COMPLETION_JUDGES,
          ),
      ),
    );
    if (judges.type === "overflow") {
      return Result.err(
        new CompletionReviewRequired({
          message: "Stored bench exceeds the completion comparison budget",
        }),
      );
    }
    return Result.ok({ row, judges: judges.rows });
  });

type DecisionSnapshot = InferOk<Awaited<ReturnType<typeof loadDecisionTx>>>;
const matchesWrittenMarker = (
  receipt: EuCompletionReceipt,
  row: DecisionSnapshot["row"],
) =>
  receipt.writtenAt !== null &&
  receipt.writtenSourceHash !== null &&
  receipt.writtenParserVersion !== null &&
  receipt.writtenObservationOrder !== null &&
  row.sourceHash === receipt.writtenSourceHash &&
  row.parserVersion === receipt.writtenParserVersion &&
  row.sourceObservationOrder === receipt.writtenObservationOrder;

type CompletionRunnerOptions = {
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  rootDb: CaseLawRootHandle;
  ingestionDb: ScopedDb;
  store: ReturnType<typeof createEuCompletionStore>;
  sourceLease: () => CaseLawSourceIngestionLease | null;
  signal: AbortSignal;
  check: () => Promise<Result<void, unknown>>;
  raiseFailure: (error: unknown) => never;
  onRequest: () => void;
  isEnabled: () => boolean;
  now: () => number;
  beforeWriteFence?: () => Promise<void>;
};
type CompletionPublisherState = {
  requests: number;
  publisherSuccess: boolean;
  bytes: number;
  /** The run's first refusal; its error is absent when a reader settled it. */
  refusal: { error: unknown } | null;
  publisherFailure: { error: unknown; kind: "transport" | "guard" } | null;
};
type CompletionContext = CompletionRunnerOptions &
  EuCompletionRowOptions & {
    receipt: EuCompletionReceipt;
    ensure: () => Promise<Result<void, unknown>>;
    state: CompletionPublisherState;
  };
type CandidateContext = CompletionContext & DecisionSnapshot;
const completionPayloadOwner = (row: DecisionSnapshot["row"]) =>
  caseLawPayloadOwnerFromRow({
    decisionId: row.id,
    generation: row.updatedAt.toISOString(),
    redactedAt: row.redactedAt,
    textWithdrawnAt: row.textWithdrawnAt,
  });
type CompletionCandidate =
  | { type: "candidate"; candidate: IngestionResult; target: "formex" | "full" }
  | { type: "unchanged" };
type RowResult = Result<EuCompletionRowOutcome, unknown>;

const hasPendingSecondaryPart = (candidate: IngestionResult): boolean =>
  candidate.observationDetail === OBSERVATION_DETAIL.SECONDARY_PENDING;

const hasFullCompletionSurfaces = (
  parts: SourceRawParts,
  candidate: IngestionResult,
): boolean =>
  parts["listing"] !== undefined &&
  parts["document"] !== undefined &&
  parts["notice"] !== undefined &&
  (hasPendingSecondaryPart(candidate)
    ? parts["formex-state"] === "formex:pending"
    : parts["formex"] !== undefined);

const storedInput = (
  row: typeof caseLawDecisions.$inferSelect,
): Omit<StoredRawReparseInput, "raw"> => ({
  contentType: row.sourceRawContentType,
  caseNumber: row.caseNumber,
  sourceDocumentId: row.sourceDocumentId,
  language: row.language,
  court: row.court,
  ecli: row.ecli,
  decisionDate: row.decisionDate,
  decisionType: row.decisionType,
  sourceUrl: row.sourceUrl,
  documentUrl: row.documentUrl,
  metadata: row.metadata ?? {},
});
const readCompletionPayload = async ({
  row,
  signal,
  ensure,
}: CandidateContext) =>
  await Result.gen(async function* () {
    yield* Result.await(ensure());
    const admitted = await legacyOperation(
      async () =>
        await readAdmittedCaseLawPayload(
          completionPayloadOwner(row),
          async ({ readStoredRawFromS3 }) => {
            if (row.sourceRawS3Key !== null) {
              return await checkedPayloadReader(readStoredRawFromS3).read(
                row.sourceRawS3Key,
                EU_COMPLETION_LIMITS.maxBytes,
                signal,
                { mode: "replay-strict", signal },
              );
            }
            return Result.ok(
              row.sourceRaw === null
                ? null
                : new TextEncoder().encode(row.sourceRaw),
            );
          },
        ),
    );
    const read = admitted.andThen((payload) =>
      payload.mapError((error) =>
        isStoredPayloadMismatch(error) ? error : error.cause,
      ),
    );
    if (read.isErr() && signal.aborted) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion cancelled",
          reason: "cancelled",
        }),
      );
    }
    if (read.isErr() && StoredRawBudgetError.is(read.error)) {
      return Result.err(
        new CompletionPayloadTooLarge({
          message: "Stored raw exceeds the document byte limit",
        }),
      );
    }
    // One payload to repair, no word about the store: the run goes on.
    if (read.isErr() && isStoredPayloadMismatch(read.error)) {
      return Result.err(
        new CompletionReviewRequired({ message: read.error.message }),
      );
    }
    if (read.isErr()) {
      return Result.err(
        new CompletionStageFailure({
          message: "Stored raw read failed",
          code: "storage",
          scope: "systemic",
          cause: read.error,
        }),
      );
    }
    if (
      read.value !== null &&
      read.value.byteLength > EU_COMPLETION_LIMITS.maxBytes
    ) {
      return Result.err(
        new CompletionPayloadTooLarge({
          message: "Stored raw exceeds the document byte limit",
        }),
      );
    }
    if (read.value === null && row.sourceRawS3Key !== null) {
      return Result.err(
        new CompletionStageFailure({
          message: "Stored raw reference is missing",
          code: "storage",
          scope: "systemic",
          cause: null,
        }),
      );
    }
    return read;
  });

type FullCandidateOptions = Pick<
  CandidateContext,
  "publisherGate" | "row" | "signal" | "ensure" | "state"
>;
const completionPartHeld = () =>
  new EuCompletionStop({
    message: "Completion part is held",
    reason: "held",
  });

const fetchFullCompletionCandidate = async (
  { publisherGate, row, signal, ensure, state }: FullCandidateOptions,
  raw: Uint8Array | null,
) =>
  await Result.gen(async function* () {
    if (
      raw !== null &&
      Object.keys(decodeSourceRawEnvelopeObjects(new TextDecoder().decode(raw)))
        .length > 0
    ) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Stored binary source parts require review",
        }),
      );
    }
    const celex =
      typeof row.metadata?.["celex"] === "string"
        ? row.metadata["celex"]
        : row.sourceDocumentId?.split(":").at(0);
    const language = ECJ_LANGUAGES.find(
      (value) => value.toLowerCase() === row.language.toLowerCase(),
    );
    if (
      celex === undefined ||
      !isValidCelex(celex) ||
      language === undefined ||
      row.sourceDocumentId === null
    ) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Full completion has no exact publisher identity",
        }),
      );
    }
    const partRead: NonNullable<
      Parameters<typeof readDecisionsByCelex>[0]["partRead"]
    > = {};
    const fetched = yield* Result.await(
      legacyOperation(
        async () =>
          await readDecisionsByCelex({
            publisherGate,
            celexNumbers: [celex],
            languages: [language],
            signal,
            partRead,
          }),
      ),
    );
    if (isHeldPublisherPartDeferral(partRead.pending?.failure)) {
      return Result.err(completionPartHeld());
    }
    const matches = fetched.filter(
      (value) =>
        value.sourceDocumentId === row.sourceDocumentId &&
        value.language === row.language,
    );
    const matched = matches.length === 1 ? matches[0] : undefined;
    // The adapter retained an exact decision after an optional read failed.
    // Keep that outcome while preserving the gate's refusal and guard stops.
    if (
      matched !== undefined &&
      hasPendingSecondaryPart(matched) &&
      decodeSourceRawEnvelope(matched.sourceRaw ?? "")?.["formex-state"] ===
        "formex:pending" &&
      state.publisherFailure?.kind === "transport"
    ) {
      state.publisherFailure = null;
    }
    yield* Result.await(ensure());
    if (matches.length === 0) {
      return Result.err(
        new CompletionPublisherGone({
          message: "Selected publisher document is gone",
        }),
      );
    }
    if (matches.length !== 1) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Publisher did not return exactly the selected identity",
        }),
      );
    }
    const candidate =
      matched ?? panic("Selected publisher candidate disappeared");
    // A variant whose every manifestation failed to build is present but
    // unusable: neither gone nor a conflict to review.
    if (candidate.plainTextOutcome.type === "item_build_failed") {
      return Result.err(
        new CompletionStageFailure({
          message: "Publisher document did not build",
          code: "parse",
          scope: "row",
          cause: candidate.plainTextOutcome.error,
        }),
      );
    }
    // A changed pending cause adds no notice to the stored document.
    if (
      hasPendingSecondaryPart(candidate) &&
      decodeSourceRawEnvelope(candidate.sourceRaw ?? "")?.["notice-state"] ===
        "notice:pending"
    ) {
      return Result.err(
        new CompletionStageFailure({
          message: "Publisher notice remains pending",
          code: "publisher-part",
          scope: "row",
          cause: null,
        }),
      );
    }
    if (raw !== null) {
      const preserved = protectEcjLegacyDocument({
        storedRaw: raw,
        storedRawContentType: row.sourceRawContentType,
        candidate,
      });
      if (preserved.type === "review-required") {
        return Result.err(
          new CompletionReviewRequired({
            message: "Full completion changed existing legacy document bytes",
          }),
        );
      }
    }
    return Result.ok(candidate);
  });

const fetchCompletionCandidate = async (
  { publisherGate, row, signal, ensure, state }: CandidateContext,
  raw: Uint8Array | null,
): Promise<Result<CompletionCandidate, unknown>> =>
  await Result.gen(async function* () {
    const parts =
      raw === null
        ? null
        : decodeSourceRawEnvelope(new TextDecoder().decode(raw));
    const hasNotice = parts?.["notice"] !== undefined;
    if (raw === null || !hasNotice) {
      const candidate = yield* Result.await(
        fetchFullCompletionCandidate(
          { publisherGate, row, signal, ensure, state },
          raw,
        ),
      );
      return Result.ok({
        type: "candidate",
        candidate,
        target: "full",
      } satisfies CompletionCandidate);
    }
    const refreshed = yield* Result.await(
      legacyOperation(
        async () =>
          await refreshEcjStoredFormex({
            publisherGate,
            stored: { ...storedInput(row), raw },
            signal,
          }),
      ),
    );
    yield* Result.await(ensure());
    switch (refreshed.type) {
      case "refreshed": {
        const preserved = protectEcjFormexParts({
          storedRaw: raw,
          storedRawContentType: row.sourceRawContentType,
          candidate: refreshed.decision,
        });
        if (preserved.type === "review-required") {
          return Result.err(
            new CompletionReviewRequired({
              message: "Formex changed existing source parts",
            }),
          );
        }
        return Result.ok({
          type: "candidate",
          candidate: refreshed.decision,
          target: "formex",
        } satisfies CompletionCandidate);
      }
      case "unchanged-already-current":
        return Result.ok({
          type: "unchanged",
        } satisfies EuCompletionRowOutcome);
      case "rate-limited":
        state.refusal ??= { error: undefined };
        return Result.err(
          new EuCompletionStop({
            message: "Publisher refused completion",
            reason: "publisher-refused",
          }),
        );
      case "held":
        return Result.err(completionPartHeld());
      case "retryable-exhausted":
        return Result.err(
          new CompletionStageFailure({
            message: "Formex fetch did not complete",
            code: "publisher",
            scope: "systemic",
            cause: null,
          }),
        );
      case "formex-unreadable":
        return Result.err(
          new CompletionStageFailure({
            message: "Selected Formex manifestation could not be read",
            code: "publisher",
            scope: "row",
            cause: null,
          }),
        );
      case "formex-gone":
        return Result.err(
          new CompletionPublisherGone({
            message: "Selected Formex manifestation is gone",
          }),
        );
      // The publisher refused this document's Formex part only; the row
      // retries on the normal cadence and other rows continue.
      case "formex-refused":
        return Result.err(
          new CompletionStageFailure({
            message:
              refreshed.status === undefined
                ? "Publisher refused the Formex part"
                : `Publisher refused the Formex part (${String(refreshed.status)})`,
            code: "publisher",
            scope: "row",
            cause: null,
          }),
        );
      case "notice-missing":
      case "formex-not-located":
      case "write-rejected":
        return Result.err(
          new CompletionReviewRequired({
            message: `Formex completion requires review: ${refreshed.type}`,
          }),
        );
      default:
        refreshed satisfies never;
        return panic("Unknown Formex completion outcome");
    }
  });

const recoverCompletionCandidate = async ({
  row,
  receipt,
}: CandidateContext) => {
  const payload =
    receipt.payload ?? panic("Completion recovery has no payload");
  if (digest(payload) !== receipt.payloadHash) {
    return Result.err(
      new CompletionReviewRequired({
        message: "Fetched recovery payload hash mismatch",
      }),
    );
  }
  const reparse =
    euEcjAdapter.reparseStoredRaw ??
    panic("ECJ completion requires stored raw reparsing");
  const parsed = await Result.tryPromise({
    try: async () =>
      await reparse({
        ...storedInput(row),
        raw: new TextEncoder().encode(payload),
        contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      }),
    catch: (error) => error,
  });
  if (parsed.isErr()) {
    return Result.err(parsed.error);
  }
  if (parsed.value.type !== "parsed") {
    return Result.err(
      new CompletionReviewRequired({
        message: "Fetched envelope cannot be reparsed",
      }),
    );
  }
  if (receipt.target === null) {
    return panic("Fetched receipt has no target");
  }
  return Result.ok(parsed.value.result);
};

const prepareCompletionCandidate = async (
  context: CandidateContext,
  fingerprint: string,
): Promise<Result<CompletionCandidate, unknown>> =>
  await Result.gen(async function* () {
    const { row, receipt, ensure, store } = context;
    if (receipt.payload !== null) {
      const candidate = yield* Result.await(
        recoverCompletionCandidate(context),
      );
      return Result.ok({
        type: "candidate",
        candidate,
        target: receipt.target ?? panic("Fetched receipt has no target"),
      } satisfies CompletionCandidate);
    }
    if (
      row.sourceHash !== receipt.claimedSourceHash ||
      row.sourceObservationOrder !== receipt.claimedObservationOrder
    ) {
      return Result.err(
        new CompletionSupersededByCrawl({
          message: "Decision source changed after reservation",
        }),
      );
    }
    const raw = yield* Result.await(readCompletionPayload(context));
    const fetched = yield* Result.await(fetchCompletionCandidate(context, raw));
    if (fetched.type === "unchanged") {
      yield* Result.await(ensure());
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({
              id: receipt.id,
              status: "unchanged",
              publisherSuccess: context.state.publisherSuccess,
            }),
        ),
      );
      return Result.ok(fetched);
    }
    const { candidate, target } = fetched;
    const payload = candidate.sourceRaw;
    if (
      payload === undefined ||
      candidate.sourceRawBytes !== undefined ||
      candidate.sourceRawObjects !== undefined
    ) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Completion requires a recoverable textual envelope",
        }),
      );
    }
    const parts = decodeSourceRawEnvelope(payload);
    if (
      parts === null ||
      (target === "full"
        ? !hasFullCompletionSurfaces(parts, candidate)
        : parts["formex"] === undefined)
    ) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Publisher did not supply the requested completion surfaces",
        }),
      );
    }
    yield* Result.await(ensure());
    const fetchedReceipt = yield* Result.await(
      legacyOperation(
        async () =>
          await store.markFetched({
            id: receipt.id,
            payload,
            payloadHash: digest(payload),
            claimedFingerprint: fingerprint,
            target,
            provenance: {
              requestHashes: [digest(payload)],
              requestedSurfaces:
                target === "formex"
                  ? ["formex"]
                  : [
                      "listing",
                      "notice",
                      "document",
                      ...(parts["notice"] === undefined ? [] : ["formex"]),
                    ],
            },
          }),
      ),
    );
    if (fetchedReceipt.isErr()) {
      return fetchedReceipt;
    }
    const saved = fetchedReceipt.value;
    if (saved === null) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Completion receipt moved before fetched persistence",
        }),
      );
    }
    return Result.ok(fetched);
  });

type CompletionWriteContext = CompletionContext & {
  candidate: IngestionResult;
  lease: CaseLawSourceIngestionLease;
  observationOrder: bigint;
};
const checkCompletionWriteTx = async (
  tx: Transaction,
  { signal, store, receipt, lease }: CompletionWriteContext,
) =>
  await Result.gen(async function* () {
    if (signal.aborted) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion cancelled",
          reason: "cancelled",
        }),
      );
    }
    const approved = yield* Result.await(
      legacyOperation(async () => await store.assertApprovalTx(tx, receipt)),
    );
    if (!approved) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion approval or controls revoked",
          reason: "off",
        }),
      );
    }
    const source = (yield* Result.await(
      legacyOperation(async () => {
        await lockCaseLawSourceRows({
          tx,
          sourceIds: [receipt.sourceId],
          strength: "update",
        });
        return await tx
          .select({
            token: caseLawSources.ingestionLeaseToken,
            expiry: caseLawSources.ingestionLeaseExpiresAt,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, receipt.sourceId))
          .limit(1);
      }),
    )).at(0);
    if (
      source?.token !== lease.leaseToken ||
      source.expiry === null ||
      source.expiry.getTime() <= Temporal.Now.instant().epochMilliseconds
    ) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion source lease lost",
          reason: "cancelled",
        }),
      );
    }
    const currentReceipt = yield* Result.await(
      legacyOperation(async () => await store.assertFetchedTx(tx, receipt.id)),
    );
    if (currentReceipt === null) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Completion receipt no longer fetched",
        }),
      );
    }
    const current = yield* Result.await(loadDecisionTx(tx, receipt));
    if (
      !matchesWrittenMarker(currentReceipt, current.row) &&
      (current.row.sourceObservationOrder !==
        currentReceipt.claimedObservationOrder ||
        ecjCompletionFingerprint({
          existing: current.row,
          judges: current.judges,
        }) !== currentReceipt.claimedFingerprint)
    ) {
      return Result.err(
        new CompletionSupersededByCrawl({
          message: "Completion claimed statements changed before apply",
        }),
      );
    }
    return Result.ok();
  });
const markCompletionWriteTx = async (
  tx: Transaction,
  {
    signal,
    receipt,
    store,
    observationOrder,
    candidate,
  }: CompletionWriteContext,
) =>
  await Result.gen(async function* () {
    if (signal.aborted) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion cancelled",
          reason: "cancelled",
        }),
      );
    }
    const current = yield* Result.await(loadDecisionTx(tx, receipt));
    if (
      current.row.sourceObservationOrder === observationOrder &&
      current.row.sourceHash === candidate.rawHash
    ) {
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.markWrittenTx(tx, {
              id: receipt.id,
              decisionId: receipt.decisionId,
            }),
        ),
      );
    }
    return Result.ok();
  });
// The write runs inside a transaction that already holds the lane; the budget
// only needs to cover the re-entrant try, and a zero budget refuses even that.
const COMPLETION_WRITE_LANE_WAIT_MS = 5000;
const createCompletionWriteDb = (context: CompletionWriteContext) =>
  createReceiptedIngestionDb(
    markRlsDatabase({
      transaction: context.rootDb.transaction.bind(context.rootDb),
    }),
    {
      laneWaitMs: COMPLETION_WRITE_LANE_WAIT_MS,
      before: async (tx) => {
        await context.beforeWriteFence?.();
        const checked = await checkCompletionWriteTx(tx, context);
        if (checked.isErr()) {
          context.raiseFailure(checked.error);
        }
      },
      after: async (tx) => {
        const marked = await markCompletionWriteTx(tx, context);
        if (marked.isErr()) {
          context.raiseFailure(marked.error);
        }
      },
    },
  );

type GuardedLeaseOptions = Pick<
  CompletionContext,
  "ensure" | "raiseFailure"
> & { lease: CaseLawSourceIngestionLease };
const createGuardedLease = ({
  lease,
  ensure,
  raiseFailure,
}: GuardedLeaseOptions): CaseLawSourceIngestionLease => ({
  source: lease.source,
  publisherHeldUntilMs: lease.publisherHeldUntilMs,
  leaseToken: lease.leaseToken,
  purpose: lease.purpose,
  release: lease.release,
  beforeDatabaseMark: async () => {
    const admitted = await ensure();
    if (admitted.isErr()) {
      raiseFailure(admitted.error);
    }
    await lease.beforeDatabaseMark();
    const checked = await ensure();
    if (checked.isErr()) {
      raiseFailure(checked.error);
    }
  },
  beforeRemoteEffect: async (effect) => {
    const admitted = await ensure();
    if (admitted.isErr()) {
      raiseFailure(admitted.error);
    }
    return await lease.beforeRemoteEffect(async () => {
      const checked = await ensure();
      if (checked.isErr()) {
        raiseFailure(checked.error);
      }
      return await effect();
    });
  },
});

const finalizeWrittenCompletion = async (
  context: CompletionContext,
): Promise<RowResult> =>
  await Result.gen(async function* () {
    yield* Result.await(context.ensure());
    const settled = yield* Result.await(
      legacyOperation(
        async () =>
          await context.store.finalize(
            context.receipt.id,
            context.state.publisherSuccess,
          ),
      ),
    );
    if (settled === "retryable") {
      const waiting = yield* Result.await(
        legacyOperation(
          async () => await context.store.waitForMirror(context.receipt.id),
        ),
      );
      switch (waiting) {
        case "waiting":
          return Result.ok({
            type: "waiting-for-mirror",
          } satisfies EuCompletionRowOutcome);
        case "review-required":
          return Result.ok({
            type: "mirror-repair-required",
          } satisfies EuCompletionRowOutcome);
        case "applied":
          return Result.ok({
            type: "applied",
          } satisfies EuCompletionRowOutcome);
        default:
          waiting satisfies never;
          return panic("Unexpected completion mirror disposition");
      }
    }
    return Result.ok({ type: settled } satisfies EuCompletionRowOutcome);
  });

const applyCompletionCandidate = async (
  context: CompletionContext,
  candidate: IngestionResult,
): Promise<RowResult> =>
  await Result.gen(async function* () {
    const { ensure, sourceLease, receipt, ingestionDb, signal, raiseFailure } =
      context;
    yield* Result.await(ensure());
    const lease =
      sourceLease() ?? panic("Completion apply has no source lease");
    const observationOrder = yield* Result.await(
      legacyOperation(
        async () =>
          await allocateSourceObservationOrder({
            leaseToken: lease.leaseToken,
            scopedDb: ingestionDb,
            sourceId: receipt.sourceId,
          }),
      ),
    );
    const scopedDb = createCompletionWriteDb({
      ...context,
      lease,
      observationOrder,
      candidate,
    });
    const guardedLease = createGuardedLease({ lease, ensure, raiseFailure });
    const written = yield* Result.await(
      legacyOperation(
        async () =>
          await guardedLease.beforeRemoteEffect(
            async () =>
              await processDecision({
                input: candidate,
                sourceId: receipt.sourceId,
                scopedDb,
                signal,
                s3Policy: { mode: "replay-strict", signal },
                observedAt: new Date(),
                observationOrder,
                refresh: hasPendingSecondaryPart(candidate)
                  ? DECISION_REFRESH.PROTECTED_SECONDARY_COMPLETION
                  : DECISION_REFRESH.ALWAYS,
              }),
          ),
      ),
    );
    if (written.isErr()) {
      return Result.err(
        new CompletionStageFailure({
          message: "Completion document could not be stored",
          code: "storage",
          scope: "systemic",
          cause: written.error,
        }),
      );
    }
    yield* Result.await(ensure());
    return await finalizeWrittenCompletion(context);
  });

type HydrateOptions = Pick<
  CandidateContext,
  "rootDb" | "signal" | "ensure" | "row"
>;
const hydrateCompletionStatements = async ({
  rootDb,
  signal,
  ensure,
  row,
}: HydrateOptions) =>
  await Result.gen(async function* () {
    const readOptions = {
      signal,
      s3Policy: { mode: "replay-strict", signal },
      readTombstones: async (locations) =>
        await rootDb.transaction(
          async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
        ),
    } satisfies CorpusByteSourceSeams;
    yield* Result.await(ensure());
    const owner = completionPayloadOwner(row);
    const text = await legacyOperation(
      async () =>
        await readAdmittedCaseLawPayload(owner, async ({ readCorpusText }) =>
          row.fulltext === null && row.textS3Key !== null
            ? await readCorpusText(row.textS3Key, readOptions)
            : row.fulltext,
        ),
    );
    if (text.isErr() && signal.aborted) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion cancelled",
          reason: "cancelled",
        }),
      );
    }
    if (text.isErr()) {
      return Result.err(
        new CompletionStageFailure({
          message: "Stored statements could not be read",
          code: "storage",
          scope: "systemic",
          cause: text.error,
        }),
      );
    }
    yield* Result.await(ensure());
    const ast = await legacyOperation(
      async () =>
        await readCorpusForRecovery({
          documentId: row.id,
          read: async () =>
            await readAdmittedCaseLawPayload(
              owner,
              async ({ readCorpusAst }) =>
                row.astS3Key !== null
                  ? await readCorpusAst(row.astS3Key, {
                      ...readOptions,
                      report: { documentId: row.id },
                    })
                  : parsePersistedCorpusAst(row.documentAst, row.id),
            ),
        }),
    );
    if (ast.isErr() && signal.aborted) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion cancelled",
          reason: "cancelled",
        }),
      );
    }
    if (ast.isErr()) {
      return Result.err(
        new CompletionStageFailure({
          message: "Stored statements could not be read",
          code: "storage",
          scope: "systemic",
          cause: ast.error,
        }),
      );
    }
    if (ast.value.isErr() && signal.aborted) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion cancelled",
          reason: "cancelled",
        }),
      );
    }
    if (
      ast.value.isErr() &&
      (text.value === null || text.value.trim().length === 0)
    ) {
      return Result.err(
        new CompletionStageFailure({
          message: "Stored statements could not be read",
          code: "storage",
          scope: "systemic",
          cause: ast.value.error,
        }),
      );
    }
    yield* Result.await(ensure());
    const documentAst = ast.value.isOk() ? ast.value.value : null;
    if (row.astS3Key !== null && documentAst === null) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Stored AST reference has no verifiable statement",
        }),
      );
    }
    return Result.ok({ ...row, fulltext: text.value, documentAst });
  });

const executeCompletionRow = async (
  context: CompletionContext,
): Promise<RowResult> =>
  await Result.gen(async function* () {
    const { rootDb, receipt, ensure, store } = context;
    yield* Result.await(ensure());
    if (receipt.writtenAt !== null) {
      return await finalizeWrittenCompletion(context);
    }
    const loaded = yield* Result.await(
      legacyOperation(
        async () =>
          await withAggregateTransaction(rootDb, async (tx) =>
            (await completionPartOwnedTx(tx, receipt.decisionId))
              ? Result.ok(null)
              : await loadDecisionTx(tx, receipt),
          ),
      ),
    );
    const snapshot = yield* loaded;
    if (snapshot === null) {
      yield* Result.await(
        legacyOperation(async () => await store.releaseBenign(receipt.id)),
      );
      return Result.ok({
        type: "superseded-by-crawl",
      } satisfies EuCompletionRowOutcome);
    }
    const { row, judges } = snapshot;
    const fingerprint = ecjCompletionFingerprint({ existing: row, judges });
    if (
      receipt.payload !== null &&
      receipt.claimedFingerprint !== fingerprint &&
      !matchesWrittenMarker(receipt, row)
    ) {
      return Result.err(
        new CompletionSupersededByCrawl({
          message: "Decision changed after completion claim",
        }),
      );
    }
    const prepared = yield* Result.await(
      prepareCompletionCandidate({ ...context, ...snapshot }, fingerprint),
    );
    if (prepared.type === "unchanged") {
      return Result.ok({ type: "unchanged" } satisfies EuCompletionRowOutcome);
    }
    const { candidate } = prepared;
    if (
      candidate.sourceDocumentId !== row.sourceDocumentId ||
      candidate.language !== row.language
    ) {
      return Result.err(
        new CompletionReviewRequired({
          message: "Completion candidate identity mismatch",
        }),
      );
    }
    if (candidate.parserVersion !== receipt.parserVersion) {
      return Result.err(
        new CompletionStageFailure({
          message: "Completion candidate parser stamp mismatch",
          code: "parse",
          scope: "systemic",
          cause: null,
        }),
      );
    }
    const existing = yield* Result.await(
      hydrateCompletionStatements({ ...context, row }),
    );
    const storedCandidate = yield* sanitizeResult(
      candidate,
      EU_ECJ_METADATA_URL_SCHEMA,
    );
    const candidateBench =
      storedCandidate.judges === undefined
        ? undefined
        : printedDecisionJudgesForStorage(row.id, storedCandidate.judges);
    if (candidateBench === null) {
      return Result.err(
        new CompletionReviewRequired({
          message:
            "Completion candidate names judges outside the printed bench format",
        }),
      );
    }
    const protectedResult = protectEcjCompletion({
      existing,
      candidate: { ...storedCandidate, judges: candidateBench },
      judges,
    });
    if (protectedResult.type === "review-required") {
      yield* Result.await(ensure());
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({
              id: receipt.id,
              status: "review-required",
              publisherSuccess: context.state.publisherSuccess,
              detail: protectedResult.fields.join(",").slice(0, 512),
            }),
        ),
      );
      return Result.ok({
        type: "review-required",
      } satisfies EuCompletionRowOutcome);
    }
    if (receipt.mode === "dry-run") {
      yield* Result.await(ensure());
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({
              id: receipt.id,
              status: "dry-run",
              publisherSuccess: context.state.publisherSuccess,
            }),
        ),
      );
      return Result.ok({ type: "dry-run" } satisfies EuCompletionRowOutcome);
    }
    const applied = yield* Result.await(
      applyCompletionCandidate(context, protectedResult.candidate),
    );
    return Result.ok(applied);
  });

const completionResponseLimiter =
  (state: CompletionPublisherState) =>
  (response: Response): Response => {
    state.publisherSuccess ||= response.ok;
    if (response.body === null) {
      return response;
    }
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          state.bytes += chunk.byteLength;
          if (state.bytes > EU_COMPLETION_LIMITS.maxBytes) {
            const error = new CompletionPayloadTooLarge({
              message: "Completion document byte budget reached",
            });
            state.publisherFailure = { error, kind: "guard" };
            controller.error(error);
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    });
  };
const chargeCompletionRequest = async (context: CompletionContext) =>
  await Result.gen(async function* () {
    const { state, store, receipt, onRequest } = context;
    if (state.requests >= EU_COMPLETION_LIMITS.maxRequests) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion publisher request budget reached",
          reason: "request-budget",
        }),
      );
    }
    const reserved = yield* Result.await(
      legacyOperation(
        async () =>
          await store.reserveRequest({
            sourceId: receipt.sourceId,
            hour: new Date(
              Math.floor(Temporal.Now.instant().epochMilliseconds / 3_600_000) *
                3_600_000,
            ),
          }),
      ),
    );
    if (!reserved) {
      return Result.err(
        new EuCompletionStop({
          message: "Completion publisher request budget reached",
          reason: "request-budget",
        }),
      );
    }
    state.requests++;
    onRequest();
    return Result.ok();
  });
const checkCompletionBeforeSend = (
  context: CompletionContext,
): Result<void, unknown> => {
  if (context.state.refusal !== null) {
    return Result.err(
      new EuCompletionStop({
        message: "Publisher refused this run",
        reason: "publisher-refused",
      }),
    );
  }
  if (context.state.publisherFailure !== null) {
    return Result.err(context.state.publisherFailure.error);
  }
  if (context.signal.aborted) {
    return Result.err(
      new EuCompletionStop({
        message: "Completion cancelled",
        reason: "cancelled",
      }),
    );
  }
  if (!context.isEnabled()) {
    return Result.err(
      new EuCompletionStop({
        message: "Completion is disabled",
        reason: "off",
      }),
    );
  }
  return context.checkBeforeSend();
};

const runControlledCompletionRow = async (
  context: CompletionContext,
): Promise<RowResult> =>
  await Result.gen(async function* () {
    const { ensure, state } = context;
    // Adapter boundaries may wrap request errors. Keep benign stops available
    // to settlement before that conversion so they never become source failures.
    const rememberStop = (result: Result<void, unknown>) => {
      if (result.isErr() && result.error instanceof EuCompletionStop) {
        state.publisherFailure = { error: result.error, kind: "guard" };
      }
      return result;
    };
    const result = yield* Result.await(
      legacyOperation(
        async () =>
          await withPublisherRequestRateLimit({
            gateId: "cellar-eu",
            requestsPerSecond: 1,
            operation: async () => await executeCompletionRow(context),
            controls: {
              retry: "durable",
              raiseFailure: context.raiseFailure,
              check: async () => rememberStop(await ensure()),
              checkBeforeSend: () =>
                rememberStop(checkCompletionBeforeSend(context)),
              chargeRequest: async () =>
                rememberStop(await chargeCompletionRequest(context)),
              onRefusal: (error) => {
                state.refusal ??= { error };
              },
              onFailure: (error) => {
                state.publisherFailure = context.signal.aborted
                  ? {
                      kind: "guard",
                      error: new EuCompletionStop({
                        message: "Completion cancelled",
                        reason: "cancelled",
                      }),
                    }
                  : { kind: "transport", error };
              },
              limitResponse: completionResponseLimiter(state),
            },
          }),
      ),
    );
    return result;
  });

type FailureContext = CompletionContext & { error: unknown };
const settleCompletionFailure = async ({
  receipt,
  store,
  state,
  healthyEvidence,
  error,
}: FailureContext): Promise<RowResult> =>
  await Result.gen(async function* () {
    if (error instanceof CompletionWithdrawn) {
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({ id: receipt.id, status: "withdrawn" }),
        ),
      );
      return Result.ok({ type: "withdrawn" } satisfies EuCompletionRowOutcome);
    }
    if (error instanceof CompletionPublisherGone) {
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({
              id: receipt.id,
              status: "publisher-gone",
              publisherSuccess: state.publisherSuccess,
            }),
        ),
      );
      return Result.ok({
        type: "publisher-gone",
      } satisfies EuCompletionRowOutcome);
    }
    if (error instanceof CompletionPayloadTooLarge) {
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({
              id: receipt.id,
              status: "too-large",
              publisherSuccess: state.publisherSuccess,
            }),
        ),
      );
      return Result.ok({ type: "too-large" } satisfies EuCompletionRowOutcome);
    }
    if (error instanceof CompletionSupersededByCrawl) {
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({
              id: receipt.id,
              status: "superseded-by-crawl",
              retryAt: new Date(
                Temporal.Now.instant().epochMilliseconds + COMPLETION_DEFER_MS,
              ),
            }),
        ),
      );
      return Result.ok({
        type: "superseded-by-crawl",
      } satisfies EuCompletionRowOutcome);
    }
    if (error instanceof CompletionReviewRequired) {
      yield* Result.await(
        legacyOperation(
          async () =>
            await store.finish({
              id: receipt.id,
              status: "review-required",
              publisherSuccess: state.publisherSuccess,
              detail: error.message,
            }),
        ),
      );
      return Result.ok({
        type: "review-required",
      } satisfies EuCompletionRowOutcome);
    }
    if (error instanceof EuCompletionStop) {
      yield* Result.await(
        legacyOperation(async () => await store.releaseBenign(receipt.id)),
      );
      return Result.ok({
        type: "stopped",
        reason: error.reason,
      } satisfies EuCompletionRowOutcome);
    }
    const type = yield* Result.await(
      legacyOperation(
        async () =>
          await store.recordFailure(
            receipt,
            error instanceof CompletionStageFailure
              ? { scope: error.scope, code: error.code, healthyEvidence }
              : {
                  scope: "systemic",
                  code:
                    state.publisherFailure === null
                      ? "unexpected"
                      : "publisher",
                  healthyEvidence,
                },
          ),
      ),
    );
    return Result.ok({ type } satisfies EuCompletionRowOutcome);
  });

const resetCompletionPublisherRow = (state: CompletionPublisherState) => {
  state.publisherFailure = null;
  state.bytes = 0;
  state.publisherSuccess = false;
};

/** Network results are durable raw envelopes; retries reparse stored bytes canonically. */
export const createEuCompletionRunner = (options: CompletionRunnerOptions) => {
  assertRegisteredPublisherGate(options.publisherGate);
  const state: CompletionPublisherState = {
    requests: 0,
    publisherSuccess: false,
    bytes: 0,
    refusal: null,
    publisherFailure: null,
  };
  const runRow = async (
    reserved: EuCompletionReceipt,
    rowOptions: EuCompletionRowOptions,
  ): Promise<RowResult> =>
    await Result.gen(async function* () {
      resetCompletionPublisherRow(state);
      const receipt = yield* Result.await(
        legacyOperation(
          async () => await options.store.getReceipt(reserved.id),
        ),
      );
      const ensure = async () =>
        await Result.gen(async function* () {
          if (state.refusal !== null) {
            return Result.err(
              new EuCompletionStop({
                message: "Publisher refused this run",
                reason: "publisher-refused",
              }),
            );
          }
          if (state.publisherFailure !== null) {
            return Result.err(state.publisherFailure.error);
          }
          yield* Result.await(rowOptions.check());
          yield* Result.await(options.check());
          if (options.signal.aborted) {
            return Result.err(
              new EuCompletionStop({
                message: "Completion cancelled",
                reason: "cancelled",
              }),
            );
          }
          return Result.ok();
        });
      const context = { ...options, ...rowOptions, receipt, state, ensure };
      const attempted = await withPublisherPartSource(
        options.ingestionDb,
        receipt.sourceId,
        async () => await runControlledCompletionRow(context),
      );
      const { refusal } = state;
      if (refusal === null && state.publisherSuccess) {
        yield* Result.await(
          legacyOperation(
            async () =>
              await settlePublisherRefusalHold({
                source: {
                  id: receipt.sourceId,
                  adapterKey: ADAPTER_KEYS.EU_ECJ,
                },
                scopedDb: options.ingestionDb,
              }),
          ),
        );
      }
      if (refusal !== null) {
        yield* Result.await(
          legacyOperation(
            async () =>
              await extendPublisherRefusalHold({
                error: refusal.error,
                source: {
                  id: receipt.sourceId,
                  adapterKey: ADAPTER_KEYS.EU_ECJ,
                },
                minimumHoldMs: undefined,
                scopedDb: options.ingestionDb,
              }),
          ),
        );
        yield* Result.await(
          legacyOperation(
            async () =>
              await options.store.finish({
                id: receipt.id,
                status: "publisher-refused",
                healthyEvidence: rowOptions.healthyEvidence,
              }),
          ),
        );
        return Result.ok({
          type: "publisher-refused",
        } satisfies EuCompletionRowOutcome);
      }
      if (state.publisherFailure !== null) {
        const failed = yield* Result.await(
          settleCompletionFailure({
            ...context,
            error: state.publisherFailure.error,
          }),
        );
        return Result.ok(failed);
      }
      if (attempted.isOk()) {
        return attempted;
      }
      const settled = yield* Result.await(
        settleCompletionFailure({ ...context, error: attempted.error }),
      );
      return Result.ok(settled);
    });
  return { runRow };
};
