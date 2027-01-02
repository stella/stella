import { panic, Result, TaggedError } from "better-result";
import { and, eq, gte, inArray, isNotNull, lte, max, sql } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { compareCodeUnit } from "@stll/collation";
import { declareFingerprintFields } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/bun";

import {
  CASE_LAW_INGESTION_FAILURES_SOURCE_RECORD_UIDX,
  onlineUniqueIndexTarget,
} from "@/api/db/online-unique-indexes";
import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawIngestionFailures,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { lockSourceIdentitiesTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  captureFailureEvidence,
  encodeIngestionFailureEvidence,
  type IngestionFailureEvidence,
  ingestionFailureRecordIdentity,
} from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence";
import type { SafeId } from "@/api/lib/branded-types";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import {
  EVIDENCE_RETRY_CLASS,
  EVIDENCE_RETRY_HOLD_REASON,
  EVIDENCE_RETRY_STATE,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import {
  INGESTION_FAILURE_IDENTITY_KIND,
  INGESTION_PARK_KIND,
  type IngestionFailureIdentityKind,
} from "@/api/lib/case-law/ingestion-failure-identity";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";

import {
  canResetFailureEvidencePayload,
  type FailureEvidenceAuditedWrites,
  lockExistingFailureEvidenceRetryRecord,
  lockFailureEvidenceRetryRecord,
  MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS,
  newestFailureEvidence,
  withFailureEvidenceRetryAudit,
  writeFailureEvidenceRetryRecordTx,
} from "../failure-evidence-retry-record";

export class IngestionFailureEvidenceError extends TaggedError(
  "IngestionFailureEvidenceError",
)<{
  message: string;
  reason: "capture" | "unaddressable" | "owner-unavailable";
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

/** Which of a record's parked inputs the evidence keeps. */
export const FAILURE_EVIDENCE_RETENTION = {
  /** Every distinct payload the record was parked with. */
  EVERY_PAYLOAD: "every-payload",
  /** Only the latest observation's payload: earlier ones are superseded. */
  LATEST: "latest",
} as const;

type FailureEvidenceRetention =
  (typeof FAILURE_EVIDENCE_RETENTION)[keyof typeof FAILURE_EVIDENCE_RETENTION];

type FailureEvidenceRow = typeof caseLawIngestionFailureEvidence.$inferInsert;

type FailureEvidenceIdentity = {
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
};

const evidenceTable = caseLawIngestionFailureEvidence;
const evidenceAtIdentity = ({
  sourceId,
  sourceDocumentId,
}: FailureEvidenceIdentity) =>
  sql`${eq(evidenceTable.sourceId, sourceId)} AND ${eq(evidenceTable.sourceDocumentId, sourceDocumentId)}`;

const deleteEvidenceTx = async (
  tx: Transaction,
  predicate: ReturnType<typeof evidenceAtIdentity>,
): Promise<void> => {
  // audit: skip — ingestion lifecycle for retained publisher inputs
  await tx.delete(evidenceTable).where(predicate);
};

/** Clear retained inputs after canonical attachment or a host's withdrawal. */
export const clearIngestionFailureEvidenceTx = async (
  tx: Transaction,
  identity: FailureEvidenceIdentity,
): Promise<void> => await deleteEvidenceTx(tx, evidenceAtIdentity(identity));

export type UnreadDetailFence = FailureEvidenceIdentity & {
  observationOrder: bigint;
};

const unreadDetailAtIdentity = (fence: UnreadDetailFence) =>
  sql`${evidenceAtIdentity(fence)} AND ${eq(evidenceTable.errorType, INGESTION_PARK_KIND.UNREAD_DETAIL)} AND ${lte(evidenceTable.observationOrder, fence.observationOrder)}`;

/** Find only evidence this complete observation can supersede. */
export const supersedableUnreadDetailTx = async (
  tx: Transaction,
  fence: UnreadDetailFence,
): Promise<boolean> => {
  const matching = await tx
    .select({ identity: evidenceTable.recordIdentity })
    .from(evidenceTable)
    .where(unreadDetailAtIdentity(fence))
    .limit(1);
  return matching.length > 0;
};

/** Clear only the unread listing superseded by a complete decision write. */
export const clearUnreadDetailEvidenceTx = async (
  tx: Transaction,
  fence: UnreadDetailFence,
): Promise<void> => await deleteEvidenceTx(tx, unreadDetailAtIdentity(fence));

/** The decisions a publisher identity is linked to, by any of its three links. */
const linkedDecisionsTx = async (
  tx: Transaction,
  row: FailureEvidenceIdentity,
) => {
  const own = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, row.sourceId),
        eq(caseLawDecisions.sourceDocumentId, row.sourceDocumentId),
      ),
    );
  const identities = await tx
    .select({
      id: canonicalDecisionIdSql(caseLawDecisionSourceIdentities.decisionId),
    })
    .from(caseLawDecisionSourceIdentities)
    .where(
      and(
        eq(caseLawDecisionSourceIdentities.sourceId, row.sourceId),
        eq(
          caseLawDecisionSourceIdentities.sourceDocumentId,
          row.sourceDocumentId,
        ),
      ),
    );
  const attached = await tx
    .select({
      id: canonicalDecisionIdSql(caseLawHeldDecisionAttachments.hostDecisionId),
      withdrawnAt: caseLawHeldDecisionAttachments.hostWithdrawnAt,
    })
    .from(caseLawHeldDecisionAttachments)
    .where(
      and(
        eq(caseLawHeldDecisionAttachments.sourceId, row.sourceId),
        eq(
          caseLawHeldDecisionAttachments.sourceDocumentId,
          row.sourceDocumentId,
        ),
        isNotNull(caseLawHeldDecisionAttachments.hostDecisionId),
      ),
    );
  return {
    attached,
    decisionIds: [
      ...new Set([...own, ...identities, ...attached].map(({ id }) => id)),
    ],
  };
};

type LockParkedDecisionOptions = {
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string | undefined;
  /** The decision the input is parked for. */
  decisionId: SafeId<"caseLawDecision">;
};

/**
 * Lock the decision an input is parked for together with those its publisher
 * identity is linked to: one call sorts them, as every other writer of several
 * decisions does, and the park then locks no further row. The identity's own
 * lock keeps its links as they are read here.
 */
export const lockParkedDecisionTx = async (
  tx: Transaction,
  { sourceId, sourceDocumentId, decisionId }: LockParkedDecisionOptions,
): Promise<void> => {
  const linked = new Set([decisionId]);
  if (sourceDocumentId !== undefined) {
    await lockSourceIdentitiesTx(tx, sourceId, [sourceDocumentId]);
    const { decisionIds } = await linkedDecisionsTx(tx, {
      sourceId,
      sourceDocumentId,
    });
    for (const id of decisionIds) {
      linked.add(id);
    }
  }
  await lockCaseLawDecisionRows({ tx, decisionIds: [...linked] });
};

/** A takedown serializes with the same decision lock before dropping evidence. */
const protectFailureEvidenceTx = async (
  tx: Transaction,
  row: FailureEvidenceRow,
  provisionalDecisionId?: SafeId<"caseLawDecision">,
): Promise<
  Result<FailureEvidenceRow | null, IngestionFailureEvidenceError>
> => {
  const { sourceId, sourceDocumentId } = row;
  if (sourceDocumentId === undefined || sourceDocumentId === null) {
    return Result.ok(row);
  }
  if (provisionalDecisionId !== undefined) {
    await lockSourceIdentitiesTx(tx, sourceId, [sourceDocumentId]);
  }
  const { attached, decisionIds } = await linkedDecisionsTx(tx, {
    sourceId,
    sourceDocumentId,
  });
  if (decisionIds.length === 0) {
    return Result.ok(row);
  }
  await lockCaseLawDecisionRows({ tx, decisionIds });
  const live = await tx
    .select({ redactedAt: caseLawDecisions.redactedAt })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, decisionIds));
  const withdrawn =
    live.some(({ redactedAt }) => redactedAt !== null) ||
    attached.some(({ withdrawnAt }) => withdrawnAt !== null);
  if (!withdrawn) {
    // A new decision reserves its identity before writing raw bytes. Only
    // that exact, still unbacked reservation can account for an absent row.
    const ownReservation =
      provisionalDecisionId !== undefined &&
      attached.length === 0 &&
      decisionIds.length === 1 &&
      decisionIds[0] === provisionalDecisionId;
    if (live.length !== decisionIds.length && !ownReservation) {
      return Result.err(
        new IngestionFailureEvidenceError({
          message: "Publisher identity ownership is not available",
          reason: "owner-unavailable",
        }),
      );
    }
    if (
      row.errorType === INGESTION_PARK_KIND.UNREAD_DETAIL &&
      (await unreadDetailWasSupersededTx(
        tx,
        sourceId,
        sourceDocumentId,
        row.observationOrder,
      ))
    ) {
      return Result.ok(null);
    }
    return Result.ok(row);
  }
  return Result.ok({
    ...row,
    ...encodeIngestionFailureEvidence({
      type: "withdrawn",
      sourceDocumentId,
    }),
    refusedTextRule: null,
    refusedTextRuleVersion: null,
    retryClass: EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
    retryState: EVIDENCE_RETRY_STATE.HELD,
    retryHoldReason: EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED,
  });
};

export type IngestionFailureRow =
  typeof caseLawIngestionFailures.$inferInsert & {
    replayEvidence?: IngestionFailureEvidence;
    provisionalDecisionId?: SafeId<"caseLawDecision"> | undefined;
    identityKind?: IngestionFailureIdentityKind;
    evidenceRetryClass?: FailureEvidenceRow["retryClass"];
  };

/** Column bounds of `case_law_ingestion_failures` (schema/case-law.ts). */
const INGESTION_FAILURE_LIMITS = {
  caseNumber: 256,
  language: 8,
  errorType: 128,
  errorMessage: 2048,
} as const;

/** Postgres text and jsonb columns do not store NUL characters. */
const storableText = (value: string, maxLength?: number): string => {
  const text = value.replaceAll("\u0000", "");
  return maxLength === undefined ? text : text.slice(0, maxLength);
};

/**
 * A failure row as the table accepts it: values copied from the decision
 * that failed are held to the column bounds and carry no NUL characters.
 */
const storableIngestionFailure = (
  row: IngestionFailureRow,
): IngestionFailureRow => ({
  ...row,
  caseNumber: storableText(row.caseNumber, INGESTION_FAILURE_LIMITS.caseNumber),
  errorType: storableText(row.errorType, INGESTION_FAILURE_LIMITS.errorType),
  errorMessage: storableText(
    row.errorMessage,
    INGESTION_FAILURE_LIMITS.errorMessage,
  ),
  ...(typeof row.language === "string"
    ? {
        language: storableText(row.language, INGESTION_FAILURE_LIMITS.language),
      }
    : {}),
  ...(typeof row.cursor === "string"
    ? { cursor: storableText(row.cursor) }
    : {}),
});

type IngestionFailureRowsWrite = { type: "written" } | { type: "unreplayable" };

type PlanFailureEvidenceObservationOptions = {
  row: FailureEvidenceRow;
  record: Awaited<ReturnType<typeof lockFailureEvidenceRetryRecord>>;
  prior: Awaited<ReturnType<typeof newestFailureEvidence>>;
  withdrawn: boolean;
};

const refusalOfObservation = ({
  row,
  prior,
}: Pick<PlanFailureEvidenceObservationOptions, "row" | "prior">) => {
  const rule = row.refusedTextRule ?? null;
  if (rule === null) {
    return { refusedTextRule: null, refusedTextRuleVersion: null };
  }
  const earlierVersion =
    prior?.payloadHash === row.payloadHash && prior.refusedTextRule === rule
      ? prior.refusedTextRuleVersion
      : null;
  return {
    refusedTextRule: rule,
    refusedTextRuleVersion: Math.max(
      row.refusedTextRuleVersion ?? 0,
      earlierVersion ?? 0,
    ),
  };
};

const activeFailureEvidence = ({
  record,
  prior,
}: Pick<PlanFailureEvidenceObservationOptions, "record" | "prior">) =>
  prior?.observationOrder === record.observationOrder &&
  prior.payloadHash === record.payloadHash &&
  prior.retryHoldReason !== EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED
    ? prior
    : undefined;

const inheritFailureEvidenceRetry = ({
  row,
  prior,
}: Pick<PlanFailureEvidenceObservationOptions, "row" | "prior">) => {
  const previousRule = prior?.refusedTextRule ?? null;
  const currentRule = row.refusedTextRule ?? null;
  const changedRefusal =
    prior?.retryHoldReason === EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL &&
    (prior.retryClass !== row.retryClass || previousRule !== currentRule);
  const differentNamedRule =
    previousRule !== currentRule &&
    previousRule !== null &&
    currentRule !== null;
  // The replacement can use the remaining ladder, but a hold on earlier bytes
  // is not evidence against it. Only a permitted reset clears the counters.
  const changedHeldPayload =
    prior !== undefined &&
    prior.retryHoldReason !== null &&
    prior.retryHoldReason !== EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED &&
    prior.payloadHash !== row.payloadHash;
  const schedule = changedRefusal || changedHeldPayload ? undefined : prior;
  return {
    retryState: schedule?.retryState ?? EVIDENCE_RETRY_STATE.PENDING,
    retryHoldReason: schedule?.retryHoldReason ?? null,
    retryAt: schedule?.retryAt ?? null,
    retryRuleVersion: differentNamedRule
      ? null
      : (prior?.retryRuleVersion ?? null),
    retryAttempts: prior?.retryAttempts ?? 0,
    retryReadmissions: prior?.retryReadmissions ?? 0,
  };
};

const planFailureEvidenceObservation = ({
  row,
  record,
  prior,
  withdrawn,
}: PlanFailureEvidenceObservationOptions) => {
  const reset =
    !withdrawn && canResetFailureEvidencePayload(record, row.payloadHash);
  const exhausted =
    record.totalAttempts >= MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS ||
    (record.holdReason === "exhausted" && !reset);
  const active = activeFailureEvidence({ record, prior });
  const inherited = inheritFailureEvidenceRetry({
    row,
    prior: reset ? undefined : active,
  });
  let hold = inherited.retryHoldReason;
  if (withdrawn) {
    hold = EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED;
  } else if (exhausted) {
    hold = EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED;
  }
  let retryState = inherited.retryState;
  if (hold !== null) {
    retryState = EVIDENCE_RETRY_STATE.HELD;
  } else if (retryState === EVIDENCE_RETRY_STATE.RESERVED) {
    retryState = EVIDENCE_RETRY_STATE.WAITING;
  }
  let recordHold: typeof record.holdReason = null;
  if (withdrawn) {
    recordHold = "withdrawn";
  } else if (exhausted) {
    recordHold = "exhausted";
  }
  const observation = {
    observationOrder: row.observationOrder,
    observedAt: row.observedAt,
    identityKind: row.identityKind,
    ...refusalOfObservation({ row, prior: active }),
    retryClass: row.retryClass,
    retryState,
    retryHoldReason: hold,
    retryAt: hold === null ? inherited.retryAt : null,
    retryClaimOrder: null,
    retryRuleVersion: inherited.retryRuleVersion,
    retryAttempts: inherited.retryAttempts,
    retryReadmissions: inherited.retryReadmissions,
    legacyRefusalCheckedAt: row.observedAt,
  };
  const budget = {
    observationOrder:
      record.observationOrder > row.observationOrder
        ? record.observationOrder
        : row.observationOrder,
    payloadHash: withdrawn ? null : row.payloadHash,
    payloadResets: record.payloadResets + (reset ? 1 : 0),
    holdReason: recordHold,
  };
  return { observation, budget };
};

/** Publisher observations move the active tuple without renewing its record's budget. */
const writeFailureEvidenceTx = async (
  tx: Transaction,
  row: FailureEvidenceRow,
  {
    recordFailureEvidenceAuditEvent,
    transitions,
  }: FailureEvidenceAuditedWrites,
): Promise<void> => {
  const evidence = caseLawIngestionFailureEvidence;
  const withdrawn =
    row.retryHoldReason === EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED;
  const unstableIdentity =
    row.identityKind === INGESTION_FAILURE_IDENTITY_KIND.CAPTURED_INPUT;
  // audit: skip — ingestion observation fences for retained publisher inputs
  if (unstableIdentity && !withdrawn) {
    const retired = await lockExistingFailureEvidenceRetryRecord(tx, row);
    if (retired?.holdReason === "withdrawn") {
      return;
    }
    await tx
      .insert(evidence)
      .values({
        ...row,
        retryState: EVIDENCE_RETRY_STATE.HELD,
        retryHoldReason: EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
        legacyRefusalCheckedAt: row.observedAt,
      })
      .onConflictDoNothing();
    return;
  }
  const record = await lockFailureEvidenceRetryRecord(
    tx,
    row,
    recordFailureEvidenceAuditEvent,
  );
  // The reserve path locks the record first, then its evidence tuple.
  if (withdrawn && typeof row.sourceDocumentId === "string") {
    await clearIngestionFailureEvidenceTx(tx, {
      sourceId: row.sourceId,
      sourceDocumentId: row.sourceDocumentId,
    });
  }
  if (record.holdReason === "withdrawn") {
    return;
  }
  const prior = await newestFailureEvidence(tx, row);
  // The record lock serializes inserts for the tuple. An already-retained
  // tuple needs no INSERT, even when its observation watermark advances.
  const [retained] = await tx
    .select({ payloadHash: evidence.payloadHash })
    .from(evidence)
    .where(
      and(
        eq(evidence.sourceId, row.sourceId),
        eq(evidence.recordIdentity, row.recordIdentity),
        eq(evidence.payloadHash, row.payloadHash),
        eq(evidence.errorType, row.errorType),
      ),
    )
    .limit(1);
  if (
    !withdrawn &&
    (record.observationOrder > row.observationOrder ||
      (prior !== undefined && prior.observationOrder >= row.observationOrder))
  ) {
    if (retained === undefined) {
      await tx
        .insert(evidence)
        .values({
          ...row,
          retryState: EVIDENCE_RETRY_STATE.HELD,
          retryHoldReason: EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED,
          legacyRefusalCheckedAt: row.observedAt,
        })
        .onConflictDoNothing();
    }
    return;
  }
  const { observation, budget } = planFailureEvidenceObservation({
    row,
    record,
    prior,
    withdrawn,
  });
  await writeFailureEvidenceRetryRecordTx(
    tx,
    row,
    budget,
    recordFailureEvidenceAuditEvent,
  );
  if (retained === undefined) {
    await tx
      .insert(evidence)
      .values({ ...row, ...observation })
      .onConflictDoNothing();
  }
  await transitions.observe({
    evidence,
    observation: row,
    values: observation,
  });
};

export const writeIngestionFailureRowsTx = async (
  tx: Transaction,
  failures: readonly IngestionFailureRow[],
): Promise<
  Result<IngestionFailureRowsWrite, IngestionFailureEvidenceError>
> => {
  if (failures.length === 0) {
    return Result.ok({ type: "written" });
  }
  const rows = failures.map(
    ({
      replayEvidence: _evidence,
      provisionalDecisionId: _provisional,
      identityKind: _kind,
      evidenceRetryClass: _retryClass,
      ...row
    }) => storableIngestionFailure(row),
  );
  const evidenceRows = failures.flatMap(
    ({
      replayEvidence,
      provisionalDecisionId,
      recordIdentity,
      identityKind,
      evidenceRetryClass,
      sourceId,
      errorType,
    }) =>
      replayEvidence === undefined ||
      identityKind === undefined ||
      recordIdentity === undefined ||
      recordIdentity === null
        ? []
        : [
            {
              ...replayEvidence,
              provisionalDecisionId,
              recordIdentity,
              identityKind,
              sourceId,
              errorType: storableText(errorType, 128),
              retryClass:
                replayEvidence.refusedTextRule === undefined
                  ? (evidenceRetryClass ?? EVIDENCE_RETRY_CLASS.UNCLASSIFIED)
                  : EVIDENCE_RETRY_CLASS.PERMANENT,
            },
          ],
  );
  const identified = rows.filter(
    ({ recordIdentity }) => typeof recordIdentity === "string",
  );
  const anonymous = rows.filter(
    ({ recordIdentity }) => typeof recordIdentity !== "string",
  );
  const protectedRows = [];
  const refusals = [];
  for (const { provisionalDecisionId, ...row } of evidenceRows) {
    // db-await-in-loop: lock each known decision before retaining its publisher bytes
    const protectedRow = await protectFailureEvidenceTx(
      tx,
      row,
      provisionalDecisionId,
    );
    if (Result.isError(protectedRow)) {
      refusals.push(protectedRow.error);
    } else if (protectedRow.value !== null) {
      protectedRows.push(protectedRow.value);
    }
  }
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  if (anonymous.length > 0) {
    // Rows without an identity insert as they always have.
    await tx.insert(caseLawIngestionFailures).values(anonymous);
  }
  if (identified.length > 0) {
    // A row that names its record's identity lands once: a replay of the
    // same record meets the partial unique index and keeps the row already
    // there. Only that index's conflict is absorbed.
    await tx
      .insert(caseLawIngestionFailures)
      .values(identified)
      .onConflictDoNothing({
        target: onlineUniqueIndexTarget(
          CASE_LAW_INGESTION_FAILURES_SOURCE_RECORD_UIDX,
          caseLawIngestionFailures,
        ),
        where: isNotNull(caseLawIngestionFailures.recordIdentity),
      });
  }
  const refusal = refusals.at(0);
  if (refusal !== undefined) {
    return Result.err(refusal);
  }
  // Erasure takes the same source and digest order before deleting its input.
  const orderedEvidence = protectedRows
    .map((row) => ({ row, recordKey: sha256Hex(row.recordIdentity) }))
    .toSorted((left, right) => {
      const recordOrder =
        compareCodeUnit(left.row.sourceId, right.row.sourceId) ||
        compareCodeUnit(left.recordKey, right.recordKey);
      if (
        recordOrder !== 0 ||
        left.row.observationOrder === right.row.observationOrder
      ) {
        return recordOrder;
      }
      return left.row.observationOrder < right.row.observationOrder ? -1 : 1;
    });
  await withFailureEvidenceRetryAudit(tx, async (writes) => {
    for (const { row } of orderedEvidence) {
      // db-await-in-loop: persist observations in stable record lock order
      await writeFailureEvidenceTx(tx, row, writes);
    }
  });
  return Result.ok(
    evidenceRows.length === failures.length
      ? { type: "written" }
      : { type: "unreplayable" },
  );
};

type ParkIngestionFailureOptions = {
  sourceId: SafeId<"caseLawSource">;
  input: IngestionResult;
  observation: { order: bigint; observedAt: Date };
  errorType: string;
  errorMessage: string;
  recordIdentity?: string;
  /** Defaults to every payload. */
  evidenceRetention?: FailureEvidenceRetention;
};

const unreadDetailWasSupersededTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
  order: bigint,
): Promise<boolean> => {
  const own = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
        gte(caseLawDecisions.sourceObservationOrder, order),
      ),
    )
    .limit(1);
  if (own.length > 0) {
    return true;
  }
  const attached = await tx
    .select({ id: caseLawHeldDecisionAttachments.hostDecisionId })
    .from(caseLawHeldDecisionAttachments)
    .where(
      and(
        eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
        eq(caseLawHeldDecisionAttachments.sourceDocumentId, sourceDocumentId),
        isNotNull(caseLawHeldDecisionAttachments.hostDecisionId),
        gte(caseLawHeldDecisionAttachments.observationOrder, order),
      ),
    )
    .limit(1);
  return attached.length > 0;
};

/**
 * Certify a review park once its exact input and diagnostics are durable.
 * Refusals may retain diagnostic metadata while leaving the item unsettled.
 */
export const parkIngestionFailureTx = async (
  tx: Transaction,
  {
    sourceId,
    input,
    observation,
    errorType,
    errorMessage,
    recordIdentity,
    evidenceRetention = FAILURE_EVIDENCE_RETENTION.EVERY_PAYLOAD,
  }: ParkIngestionFailureOptions,
): Promise<Result<void, IngestionFailureEvidenceError>> => {
  if (
    errorType === INGESTION_PARK_KIND.UNREAD_DETAIL &&
    input.sourceDocumentId !== undefined
  ) {
    await lockSourceIdentitiesTx(tx, sourceId, [input.sourceDocumentId]);
  }
  const captured = captureFailureEvidence({
    record: { type: "decision", decision: input },
    observation,
  });
  if (Result.isError(captured)) {
    return Result.err(
      new IngestionFailureEvidenceError({
        message: "Cannot retain the failed source input",
        reason: "capture",
        cause: captured.error,
      }),
    );
  }
  const identity = ingestionFailureRecordIdentity({
    sourceDocumentId: input.sourceDocumentId,
    recordIdentity,
    replayEvidence: captured.value,
  });
  if (identity === undefined) {
    return Result.err(
      new IngestionFailureEvidenceError({
        message: "Failed source input has no valid replay identity",
        reason: "unaddressable",
      }),
    );
  }
  const written = await writeIngestionFailureRowsTx(tx, [
    {
      sourceId,
      caseNumber: input.caseNumber,
      language: input.language,
      errorType,
      errorMessage,
      ...identity,
      replayEvidence: captured.value,
    },
  ]);
  if (Result.isError(written)) {
    return written;
  }
  if (written.value.type !== "written") {
    return panic("A captured and identified failure was not replayable");
  }
  switch (evidenceRetention) {
    case FAILURE_EVIDENCE_RETENTION.EVERY_PAYLOAD:
      break;
    case FAILURE_EVIDENCE_RETENTION.LATEST:
      await dropSupersededFailureEvidenceTx(tx, {
        sourceId,
        recordIdentity: identity.recordIdentity,
        errorType: storableText(errorType, INGESTION_FAILURE_LIMITS.errorType),
      });
      break;
    default:
      evidenceRetention satisfies never;
      return panic("Unhandled failure evidence retention");
  }
  return Result.ok(undefined);
};

type DropSupersededFailureEvidenceOptions = {
  sourceId: SafeId<"caseLawSource">;
  recordIdentity: string;
  errorType: string;
};

/** Keep only the latest observation's input of one parked record. */
const dropSupersededFailureEvidenceTx = async (
  tx: Transaction,
  { sourceId, recordIdentity, errorType }: DropSupersededFailureEvidenceOptions,
): Promise<void> => {
  const key = and(
    eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
    eq(caseLawIngestionFailureEvidence.recordIdentity, recordIdentity),
    eq(caseLawIngestionFailureEvidence.errorType, errorType),
  );
  const latest = tx
    .select({ order: max(caseLawIngestionFailureEvidence.observationOrder) })
    .from(caseLawIngestionFailureEvidence)
    .where(key);
  // audit: skip — ingestion lifecycle for retained publisher inputs
  await tx
    .delete(caseLawIngestionFailureEvidence)
    .where(
      and(
        key,
        sql`${caseLawIngestionFailureEvidence.observationOrder} < (${latest})`,
      ),
    );
};
