import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import {
  type IngestionResult,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseRejection,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  type SharedTextRuleId,
  sharedTextRuleVersion,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawIngestionFailureEvidence as evidence } from "@/api/db/schema";
import {
  type CitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  EVIDENCE_RETRY_HOLD_REASON,
  type EvidenceRetryHoldReason,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import { fenceTransactions } from "@/api/lib/db/fenced-transaction";
import { errorTag } from "@/api/lib/errors/error-tag";
import { heldDecisionAttachmentForAdapter } from "@/api/lib/legal-search/held-decision-attachment";
import { LIMITS } from "@/api/lib/limits";

import { getSourceRegistration } from "./adapters/adapter-registry";
import {
  decodeFailureEvidenceRetryInput,
  type FailureEvidenceRetryInputHold,
  rederiveFailureEvidenceFromStoredRaw,
} from "./failure-evidence-retry-input";
import { failureEvidenceClaimPredicate } from "./failure-evidence-retry-store";
import type {
  FailureEvidenceClaim,
  FailureEvidenceReplayOutcome,
  FailureEvidenceReplayResult,
  FailureEvidenceSettlement,
} from "./failure-evidence-retry-types";
import type { processDecision } from "./pipeline/decision";
import { PROCESS_DECISION_STATUS } from "./pipeline/outcomes";
import { RawSourceRecordError } from "./pipeline/raw-payload";
import {
  type BackgroundReplaySource,
  classifyReplayFailure,
  type ReplayFailure,
  replayFailure,
} from "./replay-failure";

const INPUT_LIMITS = {
  maxEncodedBytes: LIMITS.corpusPayloadMaxDecompressedBytes,
  maxDecodedBytes: LIMITS.corpusPayloadMaxDecompressedBytes,
};

type RetainedEvidenceDbGuard<TTx> = {
  assertSlot: () => Promise<void>;
  lockSourceLease: (tx: TTx) => Promise<void>;
};

/**
 * Graph admission precedes the source row lock; both survive until commit.
 * The replay may reach a held-decision write, which needs the graph
 * exclusive, so the whole replay is admitted exclusive up front.
 */
export const guardRetainedFailureEvidenceDb =
  <TTx extends Pick<CitationGraphTransaction, "execute">>(
    scopedDb: ScopedDb<TTx>,
    { assertSlot, lockSourceLease }: RetainedEvidenceDbGuard<TTx>,
  ): ScopedDb<TTx> =>
  async (work) =>
    await scopedDb(async (tx) => {
      await assertSlot();
      const inTransaction: ScopedDb<TTx> = async (run) => await run(tx);
      return await runExclusiveCitationGraphTransaction(
        inTransaction,
        async (admitted) => {
          await assertSlot();
          await lockSourceLease(admitted);
          await assertSlot();
          const result = await work(admitted);
          // A slot lost during SQL locks or writes rolls back this transaction.
          await assertSlot();
          return result;
        },
      );
    });

/**
 * The same guard for the replay's own corpus pack batch, without the graph
 * admission: the batch reserves its pack under the pack's address locks,
 * which come before the graph and the source (`CASE_LAW_CORPUS_LOCK_ORDER`),
 * so it takes them ahead of this fence. Settling a payload stays on the
 * graph-admitted runner; it takes no address lock. The slot and the source
 * lease hold as for every other write of the replay.
 */
export const guardRetainedFailureEvidenceCorpusDb = <TTx>(
  scopedDb: ScopedDb<TTx>,
  { assertSlot, lockSourceLease }: RetainedEvidenceDbGuard<TTx>,
): ScopedDb<TTx> =>
  fenceTransactions({
    open: async (work) =>
      await scopedDb(async (tx) => {
        await assertSlot();
        const result = await work(tx);
        // A slot lost during SQL locks or writes rolls back this transaction.
        await assertSlot();
        return result;
      }),
    enter: async (tx) => {
      await lockSourceLease(tx);
      await assertSlot();
    },
  });

/** Read only a live claim's capture. Oversized evidence stays in storage. */
export const readReservedFailureEvidence = async (
  scopedDb: ScopedDb,
  claim: FailureEvidenceClaim,
) =>
  (
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            payload: sql<string | null>`CASE
              WHEN octet_length(${evidence.payload}) <= ${INPUT_LIMITS.maxEncodedBytes}
              THEN ${evidence.payload}
              ELSE NULL END`,
            sourceDocumentId: evidence.sourceDocumentId,
            observedAt: evidence.observedAt,
            refusedTextRule: evidence.refusedTextRule,
          })
          .from(evidence)
          .where(failureEvidenceClaimPredicate(claim))
          .limit(1),
    )
  ).at(0);

const HOLD_REASON_BY_INPUT = {
  "missing-input": EVIDENCE_RETRY_HOLD_REASON.MISSING_INPUT,
  "unsupported-input": EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
  "malformed-input": EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
  "digest-mismatch": EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
  "input-too-large": EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
  "identity-mismatch": EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
  withdrawn: EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED,
} as const satisfies Record<
  FailureEvidenceRetryInputHold,
  EvidenceRetryHoldReason
>;

const HOLD_REASON_BY_PARSER_REFUSAL = {
  [STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA]:
    EVIDENCE_RETRY_HOLD_REASON.MISSING_INPUT,
  [STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH]:
    EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
  [STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST]:
    EVIDENCE_RETRY_HOLD_REASON.MISSING_INPUT,
  [STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT]:
    EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
  [STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT]:
    EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
  [STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT]:
    EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
  [STORED_RAW_REPARSE_REJECTION.UNRESOLVED_OVERLAP]:
    EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
  [STORED_RAW_REPARSE_REJECTION.SUPPLEMENT]:
    EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
} as const satisfies Record<StoredRawReparseRejection, EvidenceRetryHoldReason>;

const currentRuleVersion = (ruleId: SharedTextRuleId) =>
  sharedTextRuleVersion(ruleId, SHARED_TEXT_RULE_CURRENT_VERSIONS);

type RetryEvidenceApply = {
  claim: FailureEvidenceClaim;
  input: IngestionResult;
  observedAt: Date;
};

type FailureEvidenceRetryDependencies = {
  read: (
    claim: FailureEvidenceClaim,
  ) => ReturnType<typeof readReservedFailureEvidence>;
  apply: (options: RetryEvidenceApply) => ReturnType<typeof processDecision>;
  settle: (
    claim: FailureEvidenceClaim,
    settlement: FailureEvidenceSettlement,
  ) => Promise<FailureEvidenceReplayOutcome>;
  fence: (source: BackgroundReplaySource) => Promise<void>;
  log: (record: unknown) => void;
};

type RetryFailureEvidenceOptions = {
  source: BackgroundReplaySource;
  claim: FailureEvidenceClaim;
  signal?: AbortSignal;
};

const refusedSettlement = (
  reason: StoredRawReparseRejection,
  ruleId: SharedTextRuleId | undefined,
): FailureEvidenceSettlement => ({
  type: "held",
  reason: HOLD_REASON_BY_PARSER_REFUSAL[reason],
  ...(ruleId === undefined
    ? {}
    : { refusal: { ruleId, version: currentRuleVersion(ruleId) } }),
});

export const runRetainedFailureEvidence = async (
  { source, claim, signal }: RetryFailureEvidenceOptions,
  { read, apply, settle, fence, log }: FailureEvidenceRetryDependencies,
): Promise<FailureEvidenceReplayResult> => {
  if (
    source.id !== claim.sourceId ||
    source.mode !== "enrolled" ||
    source.retainedEvidence !== "enrolled"
  ) {
    return panic("Retained failure evidence requires its enrolled source");
  }
  await fence(source);
  signal?.throwIfAborted();
  const finish = async (
    settlement: FailureEvidenceSettlement,
    failure?: ReplayFailure,
  ): Promise<FailureEvidenceReplayResult> => {
    await fence(source);
    signal?.throwIfAborted();
    const outcome = await settle(claim, settlement);
    return failure === undefined ? { outcome } : { outcome, failure };
  };
  const retry = async (failure: ReplayFailure) => {
    log({
      event: "case_law.replay.failure_evidence_failed",
      sourceId: claim.sourceId,
      claimId: claim.claimId,
      ...failure,
    });
    return await finish({ type: "retry" }, failure);
  };
  const registration = getSourceRegistration(source.adapterKey);
  const supportsReplay = registration?.source.reparseStoredRaw !== undefined;
  if (
    !supportsReplay ||
    heldDecisionAttachmentForAdapter(source.adapterKey) !== null
  ) {
    return await finish({
      type: "held",
      reason: EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
    });
  }
  const capture = await read(claim);
  signal?.throwIfAborted();
  if (
    capture === undefined ||
    (claim.targetRuleVersion !== null &&
      (capture.refusedTextRule === null ||
        currentRuleVersion(capture.refusedTextRule) !==
          claim.targetRuleVersion))
  ) {
    return { outcome: "superseded" };
  }
  if (capture.payload === null) {
    return await finish({
      type: "held",
      reason: EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
    });
  }
  const decoded = decodeFailureEvidenceRetryInput(
    {
      payload: capture.payload,
      payloadHash: claim.payloadHash,
      sourceDocumentId: capture.sourceDocumentId,
      sourceKey: source.adapterKey,
    },
    INPUT_LIMITS,
  );
  if (decoded.type === "held") {
    return await finish({
      type: "held",
      reason: HOLD_REASON_BY_INPUT[decoded.reason],
    });
  }
  const parsed = await rederiveFailureEvidenceFromStoredRaw({
    decoded,
    registration,
    ...(signal === undefined ? {} : { signal }),
  });
  signal?.throwIfAborted();
  switch (parsed.type) {
    case "held":
      return await finish({
        type: "held",
        reason: HOLD_REASON_BY_INPUT[parsed.reason],
      });
    case "refused":
      return await finish(
        refusedSettlement(parsed.reason, parsed.refusedTextRule),
      );
    case "failed":
      return await retry(classifyReplayFailure(parsed.error));
    case "ready":
      break;
    default:
      parsed satisfies never;
      return panic("Unhandled retained failure evidence result");
  }
  if (parsed.item.type !== "decision") {
    return await finish({
      type: "held",
      reason: EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
    });
  }
  await fence(source);
  signal?.throwIfAborted();
  const { decision } = parsed.item;
  const attempted = await Result.tryPromise(
    async () =>
      await apply({ claim, input: decision, observedAt: capture.observedAt }),
  );
  signal?.throwIfAborted();
  const written = attempted.isOk() ? attempted.value : attempted;
  if (written.isErr()) {
    if (written.error instanceof RawSourceRecordError) {
      // Spend the reserved attempt on this record. A systemic failure
      // would end the tick before the next record could run.
      log({
        event: "case_law.replay.failure_evidence_failed",
        sourceId: claim.sourceId,
        claimId: claim.claimId,
        "error.type": errorTag(written.error),
      });
      return await finish({ type: "retry" });
    }
    return await retry(classifyReplayFailure(written.error));
  }
  const outcome = written.value;
  switch (outcome.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      return await finish({ type: "applied" });
    case PROCESS_DECISION_STATUS.RETRYABLE:
      return await retry(replayFailure("writer-retryable"));
    default:
      outcome satisfies never;
      return panic("Unhandled decision write status");
  }
};
