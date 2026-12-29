// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { panic } from "better-result";
import { and, asc, desc, eq, gt, or, sql, type SQLWrapper } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawFailureEvidenceRetryRecords as records,
  caseLawIngestionFailureEvidence as evidence,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { EVIDENCE_RETRY_HOLD_REASON } from "@/api/lib/case-law/failure-evidence-retry-values";
import { BACKGROUND_REPLAY_LIMITS } from "@/api/lib/case-law/replay-policy";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawFailureEvidenceRetryBudget } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  type RetainedEvidenceTransitions,
  withRetainedEvidenceTransitions,
} from "@/api/lib/db/transitions";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import type { FailureEvidenceIdentity } from "./failure-evidence-retry-types";

const MAX_PAYLOAD_RESETS = 1;
export const MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS =
  (MAX_PAYLOAD_RESETS + 1) *
  BACKGROUND_REPLAY_LIMITS.maxRowAttempts *
  (BACKGROUND_REPLAY_LIMITS.maxRowReadmissions + 1);

const emptyFailureEvidenceAccounting = () => ({ initialized: 0, updated: 0 });

export type RecordFailureEvidenceAuditEvent = (
  operation: keyof ReturnType<typeof emptyFailureEvidenceAccounting>,
  count: number,
) => void;

export type FailureEvidenceAuditedWrites = {
  recordFailureEvidenceAuditEvent: RecordFailureEvidenceAuditEvent;
  transitions: RetainedEvidenceTransitions;
};

/** Record one counts-only event for the batch or retry operation in its transaction. */
export const withFailureEvidenceRetryAudit = async <T>(
  tx: Transaction,
  work: (writes: FailureEvidenceAuditedWrites) => Promise<T>,
): Promise<T> => {
  const counts = emptyFailureEvidenceAccounting();
  const result = await withRetainedEvidenceTransitions(
    tx,
    async (transitions) =>
      await work({
        recordFailureEvidenceAuditEvent: (operation, count) => {
          counts[operation] += count;
        },
        transitions,
      }),
  );
  await recordSystemAudit(tx, "system:case-law-evidence-retry-accounting", {
    subject: createSafeId<"systemScriptRun">(),
    counts,
  });
  return result;
};

type RecordIdentity = Pick<
  FailureEvidenceIdentity,
  "sourceId" | "recordIdentity"
>;
type ObservedRecord = RecordIdentity & {
  observationOrder: bigint;
  payloadHash: string;
};

const failureEvidenceRecordPredicate = ({
  sourceId,
  recordIdentity,
}: RecordIdentity) =>
  sql`${records.sourceId} = ${sourceId} AND ${records.recordKey} = ${sha256Hex(recordIdentity)}`;

export const writeFailureEvidenceRetryRecordTx = async (
  tx: Transaction,
  observation: RecordIdentity,
  values: PgUpdateSetSource<typeof records>,
  recordFailureEvidenceAuditEvent: RecordFailureEvidenceAuditEvent,
): Promise<void> => {
  const write = replayWrite(records, values);
  const updated = await tx
    .update(records)
    .set(write.set)
    .where(and(failureEvidenceRecordPredicate(observation), write.setWhere))
    .returning({ key: records.recordKey });
  recordFailureEvidenceAuditEvent("updated", updated.length);
};

type NewestEvidenceOrderColumns = Record<
  "observationOrder" | "retryHoldReason" | "errorType" | "payloadHash",
  SQLWrapper
>;

export const newestFailureEvidenceOrder = (
  columns: NewestEvidenceOrderColumns,
) => [
  desc(columns.observationOrder),
  sql`${columns.retryHoldReason} IS NOT DISTINCT FROM ${EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED}`,
  asc(columns.errorType),
  asc(columns.payloadHash),
];

export const newestFailureEvidence = async (
  tx: Transaction,
  { sourceId, recordIdentity }: RecordIdentity,
) =>
  (
    await tx
      .select({
        observationOrder: evidence.observationOrder,
        payloadHash: evidence.payloadHash,
        retryState: evidence.retryState,
        retryClass: evidence.retryClass,
        retryAt: evidence.retryAt,
        retryAttempts: evidence.retryAttempts,
        retryReadmissions: evidence.retryReadmissions,
        retryRuleVersion: evidence.retryRuleVersion,
        retryHoldReason: evidence.retryHoldReason,
        refusedTextRule: evidence.refusedTextRule,
        refusedTextRuleVersion: evidence.refusedTextRuleVersion,
      })
      .from(evidence)
      .where(
        and(
          eq(evidence.sourceId, sourceId),
          eq(evidence.recordIdentity, recordIdentity),
        ),
      )
      .orderBy(() => [...newestFailureEvidenceOrder(evidence)])
      .limit(1)
  ).at(0);

const legacyAttemptTotal = async (
  tx: Transaction,
  { sourceId, recordIdentity }: RecordIdentity,
) => {
  const spent = await readBounded(
    tx
      .select({
        attempts: evidence.retryAttempts,
        readmissions: evidence.retryReadmissions,
      })
      .from(evidence)
      .where(
        and(
          eq(evidence.sourceId, sourceId),
          eq(evidence.recordIdentity, recordIdentity),
          or(gt(evidence.retryAttempts, 0), gt(evidence.retryReadmissions, 0)),
        ),
      ),
    MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS - 1,
  );
  // Every selected observation spent at least one attempt. The extra row already exhausts the record.
  if (spent.type === "overflow") {
    return MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS;
  }
  return Math.min(
    MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS,
    spent.rows.reduce(
      (total, { attempts, readmissions }) =>
        total +
        attempts +
        readmissions * BACKGROUND_REPLAY_LIMITS.maxRowAttempts,
      0,
    ),
  );
};

/** Lock an existing record without letting stale settlements recreate it. */
export const lockExistingFailureEvidenceRetryRecord = async (
  tx: Transaction,
  observation: RecordIdentity,
) =>
  await lockCaseLawFailureEvidenceRetryBudget({
    tx,
    records,
    key: failureEvidenceRecordPredicate(observation),
  });

/** Acquire the record before reading or writing its tuple's retry state. */
export const lockFailureEvidenceRetryRecord = async (
  tx: Transaction,
  observation: ObservedRecord,
  recordFailureEvidenceAuditEvent: RecordFailureEvidenceAuditEvent,
) => {
  const existing = await lockExistingFailureEvidenceRetryRecord(
    tx,
    observation,
  );
  if (existing !== undefined) {
    return existing;
  }
  const prior = await newestFailureEvidence(tx, observation);
  const totalAttempts = await legacyAttemptTotal(tx, observation);
  const initialized = await tx
    .insert(records)
    .values({
      sourceId: observation.sourceId,
      recordKey: sha256Hex(observation.recordIdentity),
      observationOrder: prior?.observationOrder ?? observation.observationOrder,
      payloadHash: prior?.payloadHash ?? observation.payloadHash,
      totalAttempts,
      holdReason:
        prior?.retryHoldReason === EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED
          ? "exhausted"
          : null,
    })
    .onConflictDoNothing()
    .returning({ key: records.recordKey });
  recordFailureEvidenceAuditEvent("initialized", initialized.length);
  return (
    (await lockExistingFailureEvidenceRetryRecord(tx, observation)) ??
    panic("Cannot acquire failure evidence retry record")
  );
};

type RetryRecord = NonNullable<
  Awaited<ReturnType<typeof lockExistingFailureEvidenceRetryRecord>>
>;

export const canResetFailureEvidencePayload = (
  record: Pick<
    RetryRecord,
    "payloadResets" | "payloadHash" | "totalAttempts" | "holdReason"
  >,
  payloadHash: string,
) =>
  record.payloadHash !== payloadHash &&
  record.totalAttempts > 0 &&
  record.totalAttempts < MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS &&
  record.payloadResets < MAX_PAYLOAD_RESETS &&
  record.holdReason !== "withdrawn";
