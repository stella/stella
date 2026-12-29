import { panic } from "better-result";
import { and, asc, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  SHARED_TEXT_RULE_IDS,
  sharedTextRuleVersion,
  type SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { backoffDelay } from "@stll/concurrency/backoff-delay";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { anyOf } from "@/api/db/predicates";
import {
  caseLawFailureEvidenceRetryRecords as records,
  caseLawIngestionFailureEvidence as evidence,
  caseLawReplayEvidenceDailyRows as dailyRows,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  EVIDENCE_RETRY_CLASS,
  EVIDENCE_RETRY_HOLD_REASON,
  EVIDENCE_RETRY_STATE,
  type EvidenceRetryHoldReason,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import { INGESTION_FAILURE_IDENTITY_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { BACKGROUND_REPLAY_LIMITS } from "@/api/lib/case-law/replay-policy";
import {
  lockCaseLawDecisionRows,
  lockCaseLawFailureEvidenceClaim,
} from "@/api/lib/db/aggregate-lock";
import { recordReplayMaintenanceAuditEvent } from "@/api/lib/legal-search/case-law-replay-audit";

import {
  lockExistingFailureEvidenceRetryRecord,
  lockFailureEvidenceRetryRecord,
  MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS,
  newestFailureEvidenceOrder,
  withFailureEvidenceRetryAudit,
  writeFailureEvidenceRetryRecordTx,
} from "./failure-evidence-retry-record";
import type {
  FailureEvidenceClaim,
  FailureEvidenceDispatchStop,
  FailureEvidenceIdentity,
  FailureEvidenceReplayOutcome,
  FailureEvidenceReservation,
  FailureEvidenceSettlement,
} from "./failure-evidence-retry-types";

export {
  backfillLegacyFailureEvidenceRefusals,
  hasPendingLegacyFailureEvidenceClassification,
} from "./failure-evidence-legacy-refusals";
export { MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS } from "./failure-evidence-retry-record";

type FailureEvidenceDueScope = {
  sourceId: FailureEvidenceIdentity["sourceId"];
  now: number;
  versions?: SharedTextRuleVersionVector;
  phase?: "any" | "reserved";
  utcDay?: string;
};

const AUTOMATIC_CLASSES = [
  EVIDENCE_RETRY_CLASS.TRANSIENT,
  EVIDENCE_RETRY_CLASS.INTERNAL,
];
const RULE_CLASSES = [
  EVIDENCE_RETRY_CLASS.PERMANENT,
  EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
];
const ACTIVE_STATES = [
  EVIDENCE_RETRY_STATE.PENDING,
  EVIDENCE_RETRY_STATE.RESERVED,
  EVIDENCE_RETRY_STATE.WAITING,
];
const VERSION_RELEASED_HOLDS = [
  EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
  EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
];

const ruleTargets = (versions: SharedTextRuleVersionVector) =>
  SHARED_TEXT_RULE_IDS.map((rule) => ({
    rule,
    baseline: sharedTextRuleVersion(rule, null),
    target: sharedTextRuleVersion(rule, versions),
  })).filter(({ baseline, target }) => target > baseline);

const targetRuleVersion = (versions: SharedTextRuleVersionVector) => {
  const targets = ruleTargets(versions);
  if (targets.length === 0) {
    return sql<number | null>`NULL::integer`;
  }
  return sql<number | null>`CASE
    WHEN ${inArray(evidence.retryClass, AUTOMATIC_CLASSES)} THEN NULL
    ${sql.join(
      targets.map(
        ({ rule, target }) =>
          sql`WHEN ${evidence.refusedTextRule} = ${rule} THEN ${target}::integer`,
      ),
      sql` `,
    )} ELSE NULL END`;
};

const claimDigest = (versions: SharedTextRuleVersionVector) =>
  sql<string>`encode(sha256(convert_to(jsonb_build_array(
    ${evidence.sourceId}, ${evidence.recordIdentity}, ${evidence.payloadHash},
    ${evidence.errorType}, ${evidence.observationOrder}::text,
    ${targetRuleVersion(versions)}
  )::text, 'UTF8')), 'hex')`;

const LEGACY_EVIDENCE_ALIAS = "latest_retained_evidence";
const legacyEvidence = alias(evidence, LEGACY_EVIDENCE_ALIAS);

// Old captures have no ledger yet. Select the same tuple pickup would use to seed it.
const currentRetainedEvidence = sql`COALESCE(
  (SELECT ${records.observationOrder} = ${evidence.observationOrder}
     AND ${records.payloadHash} IS NOT DISTINCT FROM ${evidence.payloadHash}
     AND ${records.holdReason} IS DISTINCT FROM 'withdrawn'
     AND NOT (${records.totalAttempts} >= ${MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS}
       AND ${evidence.retryState} = ${EVIDENCE_RETRY_STATE.HELD}
       AND ${evidence.retryHoldReason} IS NOT DISTINCT FROM ${EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED})
   FROM ${records}
   WHERE ${records.sourceId} = ${evidence.sourceId}
     AND ${records.recordKey} = encode(sha256(convert_to(${evidence.recordIdentity}, 'UTF8')), 'hex')),
  (${evidence.payloadHash}, ${evidence.errorType}) = (
    SELECT ${legacyEvidence.payloadHash}, ${legacyEvidence.errorType}
    FROM ${evidence} AS ${sql.identifier(LEGACY_EVIDENCE_ALIAS)}
    WHERE ${legacyEvidence.sourceId} = ${evidence.sourceId}
      AND ${legacyEvidence.recordIdentity} = ${evidence.recordIdentity}
    ORDER BY ${sql.join(newestFailureEvidenceOrder(legacyEvidence), sql`, `)}
    LIMIT 1
  )
)`;

export const failureEvidenceDuePredicate = ({
  sourceId,
  now,
  versions = SHARED_TEXT_RULE_CURRENT_VERSIONS,
  phase = "any",
  utcDay,
}: FailureEvidenceDueScope) => {
  const ordinaryDue = or(
    isNull(evidence.retryAt),
    sql`${evidence.retryAt} <= to_timestamp(${now}::double precision / 1000)`,
  );
  const ruleDue = ruleTargets(versions).map(({ rule, baseline, target }) =>
    and(
      eq(evidence.refusedTextRule, rule),
      sql`coalesce(${evidence.refusedTextRuleVersion}, ${baseline}) < ${target}`,
      or(
        and(
          inArray(evidence.retryState, ACTIVE_STATES),
          ordinaryDue,
          sql`${evidence.retryRuleVersion} IS NOT DISTINCT FROM ${target}`,
        ),
        and(
          sql`coalesce(${evidence.retryRuleVersion}, ${baseline}) < ${target}`,
          or(
            inArray(evidence.retryState, ACTIVE_STATES),
            and(
              eq(evidence.retryState, EVIDENCE_RETRY_STATE.HELD),
              inArray(evidence.retryHoldReason, VERSION_RELEASED_HOLDS),
            ),
          ),
        ),
      ),
    ),
  );
  return and(
    eq(evidence.sourceId, sourceId),
    ne(evidence.identityKind, INGESTION_FAILURE_IDENTITY_KIND.CAPTURED_INPUT),
    currentRetainedEvidence,
    phase === "reserved"
      ? eq(evidence.retryState, EVIDENCE_RETRY_STATE.RESERVED)
      : undefined,
    or(
      and(
        inArray(evidence.retryClass, AUTOMATIC_CLASSES),
        inArray(evidence.retryState, ACTIVE_STATES),
        ordinaryDue,
      ),
      ruleDue.length > 0
        ? and(inArray(evidence.retryClass, RULE_CLASSES), anyOf(ruleDue))
        : undefined,
    ),
    utcDay === undefined
      ? undefined
      : sql`exists (
        select 1 from ${dailyRows}
        where ${dailyRows.sourceId} = ${evidence.sourceId}
          and ${dailyRows.budgetDay} = ${utcDay}
          and ${dailyRows.claimId} = ${claimDigest(versions)}
      )`,
  );
};

const evidenceIdentityPredicate = (row: FailureEvidenceIdentity) =>
  and(
    eq(evidence.sourceId, row.sourceId),
    eq(evidence.recordIdentity, row.recordIdentity),
    eq(evidence.payloadHash, row.payloadHash),
    eq(evidence.errorType, row.errorType),
  );

export const failureEvidenceClaimPredicate = (claim: FailureEvidenceClaim) =>
  and(
    evidenceIdentityPredicate(claim),
    eq(evidence.observationOrder, claim.observationOrder),
    eq(evidence.retryClaimOrder, claim.observationOrder),
    eq(evidence.retryClass, claim.retryClass),
    eq(evidence.retryState, EVIDENCE_RETRY_STATE.RESERVED),
    eq(evidence.retryAttempts, claim.attempt),
    eq(evidence.retryReadmissions, claim.readmissions),
    sql`${evidence.retryRuleVersion} IS NOT DISTINCT FROM ${claim.retryRuleVersion}`,
  ) ?? panic("Retained evidence claims require exact identity");

/** Hold the retained input through its canonical decision write. */
export const lockRetainedFailureEvidenceForDecisionWrite = async (
  tx: Transaction,
  {
    claim,
    existing,
  }: {
    claim: FailureEvidenceClaim | undefined;
    existing: { id: SafeId<"caseLawDecision"> } | undefined;
  },
): Promise<boolean> => {
  if (claim === undefined) {
    return true;
  }
  // The failure writer and erasure both acquire the decision row first.
  if (existing !== undefined) {
    await lockCaseLawDecisionRows({ tx, decisionIds: [existing.id] });
  }
  return await lockCaseLawFailureEvidenceClaim({
    tx,
    evidence,
    claim: failureEvidenceClaimPredicate(claim),
  });
};

export const hasDueFailureEvidenceRetry = async (
  tx: Transaction,
  scope: FailureEvidenceDueScope,
) => {
  const rows = await tx
    .select({ due: sql`1` })
    .from(evidence)
    .where(failureEvidenceDuePredicate(scope))
    .limit(1);
  return rows.length > 0;
};

export const buildFailureEvidenceRetryBacklogQuery = (
  tx: Transaction,
  scope: FailureEvidenceDueScope,
) => {
  const due = failureEvidenceDuePredicate(scope);
  return tx
    .select({
      retryClass: evidence.retryClass,
      retryState: evidence.retryState,
      holdReason: evidence.retryHoldReason,
      count: count(),
      legacyUncheckedCount:
        sql<number>`count(*) filter (where ${evidence.retryClass} = ${EVIDENCE_RETRY_CLASS.UNCLASSIFIED} AND ${evidence.legacyRefusalCheckedAt} IS NULL)`.mapWith(
          Number,
        ),
      dueCount: sql<number>`count(*) filter (where ${due})`.mapWith(Number),
    })
    .from(evidence)
    .where(eq(evidence.sourceId, scope.sourceId))
    .groupBy(
      evidence.retryClass,
      evidence.retryState,
      evidence.retryHoldReason,
    );
};

const failureDelay = (attempt: number) =>
  backoffDelay(attempt - 1, {
    baseMs: BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs,
    maxMs: BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs,
  });

const held = (reason: EvidenceRetryHoldReason) => ({
  retryState: EVIDENCE_RETRY_STATE.HELD,
  retryAt: null,
  retryClaimOrder: null,
  retryHoldReason: reason,
});

const afterExhaustedAttempts = (readmissions: number, now: number) =>
  readmissions >= BACKGROUND_REPLAY_LIMITS.maxRowReadmissions
    ? held(EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED)
    : {
        retryState: EVIDENCE_RETRY_STATE.WAITING,
        retryAttempts: 0,
        retryReadmissions: readmissions + 1,
        retryAt: new Date(now + BACKGROUND_REPLAY_LIMITS.rowReadmissionDelayMs),
        retryClaimOrder: null,
        retryHoldReason: null,
      };

export const failureEvidenceRetryAfterAttempt = (
  {
    attempt,
    readmissions,
  }: Pick<FailureEvidenceClaim, "attempt" | "readmissions">,
  now: number,
) =>
  attempt >= BACKGROUND_REPLAY_LIMITS.maxRowAttempts
    ? afterExhaustedAttempts(readmissions, now)
    : {
        retryState: EVIDENCE_RETRY_STATE.WAITING,
        retryAt: new Date(now + failureDelay(attempt)),
        retryClaimOrder: null,
        retryHoldReason: null,
      };

type ReserveFailureEvidenceOptions = FailureEvidenceDueScope & {
  utcDay: string;
  budgetAvailable: boolean;
};

type FailureEvidenceAdmission =
  | { type: "reserved"; reservation: FailureEvidenceReservation }
  | { type: "empty" }
  | { type: "budget-exhausted" };

const selectDueEvidence = (
  tx: Transaction,
  versions: SharedTextRuleVersionVector,
  due: ReturnType<typeof failureEvidenceDuePredicate>,
) =>
  tx
    .select({
      sourceId: evidence.sourceId,
      recordIdentity: evidence.recordIdentity,
      payloadHash: evidence.payloadHash,
      errorType: evidence.errorType,
      observationOrder: evidence.observationOrder,
      retryClass: evidence.retryClass,
      retryState: evidence.retryState,
      retryAttempts: evidence.retryAttempts,
      retryReadmissions: evidence.retryReadmissions,
      retryClaimOrder: evidence.retryClaimOrder,
      retryRuleVersion: evidence.retryRuleVersion,
      targetRuleVersion: targetRuleVersion(versions),
      claimId: claimDigest(versions),
    })
    .from(evidence)
    .where(due);

/** The caller holds the source checkpoint and day allowance locks for selection and charging. */
export const reserveFailureEvidenceRetry = async (
  tx: Transaction,
  {
    utcDay,
    budgetAvailable,
    versions = SHARED_TEXT_RULE_CURRENT_VERSIONS,
    ...scope
  }: ReserveFailureEvidenceOptions,
): Promise<FailureEvidenceAdmission> => {
  const [row] = await selectDueEvidence(
    tx,
    versions,
    failureEvidenceDuePredicate({
      ...scope,
      versions,
      ...(budgetAvailable ? {} : { utcDay }),
    }),
  )
    .orderBy(
      asc(evidence.retryClass),
      asc(evidence.retryState),
      sql`${evidence.retryAt} ASC NULLS FIRST`,
      asc(evidence.observationOrder),
    )
    .limit(1);
  if (row === undefined) {
    return { type: budgetAvailable ? "empty" : "budget-exhausted" };
  }
  const charged = await tx
    .insert(dailyRows)
    .values({
      sourceId: row.sourceId,
      budgetDay: utcDay,
      claimId: row.claimId,
      createdAt: new Date(scope.now),
    })
    .onConflictDoNothing()
    .returning({ id: dailyRows.claimId });
  if (charged.length !== 0) {
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId: row.sourceId,
      action: "daily-row-charged",
      resourceId: row.claimId,
      details: {},
      createdAt: new Date(scope.now),
    });
  }
  const {
    sourceId,
    recordIdentity,
    payloadHash,
    errorType,
    observationOrder,
    claimId,
    targetRuleVersion: version,
  } = row;
  return {
    type: "reserved",
    reservation: {
      sourceId,
      recordIdentity,
      payloadHash,
      errorType,
      observationOrder,
      claimId,
      targetRuleVersion: version,
      utcDay,
    },
  };
};

type PickUpFailureEvidenceOptions = {
  reservation: FailureEvidenceReservation;
  now: () => number;
  versions?: SharedTextRuleVersionVector;
  beforeDispatch: () => Promise<FailureEvidenceDispatchStop | null>;
};

type FailureEvidencePickup =
  | { type: "ready"; claim: FailureEvidenceClaim }
  | { type: "empty" }
  | { type: "stopped"; status: FailureEvidenceDispatchStop }
  | { type: "held"; outcome: "retry-exhausted" };

/** Pickup spends an attempt only after the tick is ready to dispatch its charged row. */
export const pickUpFailureEvidenceRetry = async (
  tx: Transaction,
  {
    reservation,
    now,
    versions = SHARED_TEXT_RULE_CURRENT_VERSIONS,
    beforeDispatch,
  }: PickUpFailureEvidenceOptions,
): Promise<FailureEvidencePickup> =>
  await withFailureEvidenceRetryAudit(
    tx,
    async ({ recordFailureEvidenceAuditEvent, transitions }) => {
      const { sourceId, utcDay } = reservation;
      const due = and(
        failureEvidenceDuePredicate({ sourceId, utcDay, now: now(), versions }),
        evidenceIdentityPredicate(reservation),
        eq(evidence.observationOrder, reservation.observationOrder),
        eq(claimDigest(versions), reservation.claimId),
      );
      const [row] = await selectDueEvidence(tx, versions, due).limit(1);
      if (
        row === undefined ||
        row.targetRuleVersion !== reservation.targetRuleVersion
      ) {
        return { type: "empty" };
      }

      const budget = await lockFailureEvidenceRetryRecord(
        tx,
        row,
        recordFailureEvidenceAuditEvent,
      );
      if (
        budget.observationOrder !== row.observationOrder ||
        budget.payloadHash !== row.payloadHash ||
        budget.holdReason === "withdrawn"
      ) {
        return { type: "empty" };
      }
      const newRuleTarget =
        row.targetRuleVersion !== null &&
        row.targetRuleVersion > (row.retryRuleVersion ?? 0);
      const attempts = newRuleTarget ? 0 : row.retryAttempts;
      const readmissions = newRuleTarget ? 0 : row.retryReadmissions;
      const claim: FailureEvidenceClaim = {
        sourceId: row.sourceId,
        claimId: row.claimId,
        recordIdentity: row.recordIdentity,
        payloadHash: row.payloadHash,
        errorType: row.errorType,
        observationOrder: row.observationOrder,
        targetRuleVersion: row.targetRuleVersion,
        retryRuleVersion: row.targetRuleVersion ?? row.retryRuleVersion,
        attempt: attempts + 1,
        readmissions,
        retryClass:
          row.targetRuleVersion === null
            ? row.retryClass
            : EVIDENCE_RETRY_CLASS.PERMANENT,
      };
      const recordExhausted =
        budget.totalAttempts >= MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS ||
        (budget.holdReason === "exhausted" && !newRuleTarget);
      const stopped = await beforeDispatch();
      if (stopped !== null) {
        return { type: "stopped", status: stopped };
      }
      const dispatchedAt = now();
      const reserve = {
        retryClass: claim.retryClass,
        retryState: EVIDENCE_RETRY_STATE.RESERVED,
        retryAttempts: claim.attempt,
        retryReadmissions: claim.readmissions,
        retryAt: new Date(dispatchedAt + failureDelay(claim.attempt)),
        retryClaimOrder: claim.observationOrder,
        retryRuleVersion: claim.retryRuleVersion,
        retryHoldReason: null,
      } as const;
      let next: ReturnType<typeof afterExhaustedAttempts> | typeof reserve =
        reserve;
      if (recordExhausted) {
        next = held(EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED);
      } else if (attempts >= BACKGROUND_REPLAY_LIMITS.maxRowAttempts) {
        next = afterExhaustedAttempts(readmissions, dispatchedAt);
      }

      const predicate =
        and(
          due,
          evidenceIdentityPredicate(row),
          eq(evidence.observationOrder, row.observationOrder),
          eq(evidence.retryClass, row.retryClass),
          eq(evidence.retryState, row.retryState),
          eq(evidence.retryAttempts, row.retryAttempts),
          eq(evidence.retryReadmissions, row.retryReadmissions),
          sql`${evidence.retryClaimOrder} IS NOT DISTINCT FROM ${row.retryClaimOrder}`,
          sql`${evidence.retryRuleVersion} IS NOT DISTINCT FROM ${row.retryRuleVersion}`,
        ) ?? panic("Retained evidence reservation has no predicate");
      if (
        !(await transitions.retry({
          evidence,
          predicate,
          from: row.retryState,
          values: next,
        }))
      ) {
        return { type: "empty" };
      }
      switch (next.retryState) {
        case EVIDENCE_RETRY_STATE.HELD:
        case EVIDENCE_RETRY_STATE.WAITING:
          if (next.retryState === EVIDENCE_RETRY_STATE.HELD) {
            await writeFailureEvidenceRetryRecordTx(
              tx,
              claim,
              {
                holdReason: "exhausted",
              },
              recordFailureEvidenceAuditEvent,
            );
          }
          await recordReplayMaintenanceAuditEvent(tx, {
            sourceId: claim.sourceId,
            action: "receipt-failed",
            resourceId: claim.claimId,
            details: {
              kind: "retry-exhausted",
              readmissions: claim.readmissions,
            },
            createdAt: new Date(dispatchedAt),
          });
          return { type: "held", outcome: "retry-exhausted" };
        case EVIDENCE_RETRY_STATE.RESERVED: {
          await writeFailureEvidenceRetryRecordTx(
            tx,
            claim,
            {
              totalAttempts: budget.totalAttempts + 1,
              holdReason: null,
            },
            recordFailureEvidenceAuditEvent,
          );
          await recordReplayMaintenanceAuditEvent(tx, {
            sourceId: claim.sourceId,
            action: "receipt-reserved",
            resourceId: claim.claimId,
            details: {
              attempts: claim.attempt,
              readmissions: claim.readmissions,
            },
            createdAt: new Date(dispatchedAt),
          });
          return { type: "ready", claim };
        }
        default:
          next satisfies never;
          return panic("Unhandled retained evidence reservation state");
      }
    },
  );

const heldFailureEvidenceSettlement = (
  settlement: Extract<FailureEvidenceSettlement, { type: "held" }>,
) => ({
  ...held(settlement.reason),
  ...(settlement.reason === EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL ||
  settlement.refusal !== undefined
    ? {
        retryClass: EVIDENCE_RETRY_CLASS.PERMANENT,
        refusedTextRule: settlement.refusal?.ruleId ?? null,
        refusedTextRuleVersion: settlement.refusal?.version ?? null,
      }
    : {}),
  ...(settlement.refusal === undefined
    ? {}
    : {
        retryRuleVersion: sql`CASE
          WHEN ${evidence.refusedTextRule} IS NOT NULL
            AND ${evidence.refusedTextRule} <> ${settlement.refusal.ruleId}
          THEN NULL ELSE ${evidence.retryRuleVersion} END`,
      }),
});

type SettleFailureEvidenceOptions = {
  claim: FailureEvidenceClaim;
  settlement: FailureEvidenceSettlement;
  now: number;
};

export const settleFailureEvidenceRetry = async (
  tx: Transaction,
  { claim, settlement, now }: SettleFailureEvidenceOptions,
): Promise<FailureEvidenceReplayOutcome> =>
  await withFailureEvidenceRetryAudit(
    tx,
    async ({ recordFailureEvidenceAuditEvent, transitions }) => {
      const budget = await lockExistingFailureEvidenceRetryRecord(tx, claim);
      if (
        budget === undefined ||
        budget.observationOrder !== claim.observationOrder ||
        budget.payloadHash !== claim.payloadHash ||
        budget.holdReason === "withdrawn"
      ) {
        return "superseded";
      }
      const owned = failureEvidenceClaimPredicate(claim);
      if (settlement.type === "applied") {
        const retired = await tx
          .delete(evidence)
          .where(owned)
          .returning({ sourceId: evidence.sourceId });
        if (retired.length === 0) {
          return "superseded";
        }
        await recordReplayMaintenanceAuditEvent(tx, {
          sourceId: claim.sourceId,
          action: "receipt-applied",
          resourceId: claim.claimId,
          details: {
            attempts: claim.attempt,
            readmissions: claim.readmissions,
          },
          createdAt: new Date(now),
        });
        return "applied";
      }
      const recordExhausted =
        budget.totalAttempts >= MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS;
      let next:
        | ReturnType<typeof heldFailureEvidenceSettlement>
        | ReturnType<typeof failureEvidenceRetryAfterAttempt>;
      if (settlement.type === "held") {
        next = heldFailureEvidenceSettlement(settlement);
        if (recordExhausted) {
          next.retryHoldReason = EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED;
        }
      } else if (recordExhausted) {
        next = held(EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED);
      } else {
        next = failureEvidenceRetryAfterAttempt(claim, now);
      }
      if (
        !(await transitions.retry({
          evidence,
          predicate: owned,
          from: EVIDENCE_RETRY_STATE.RESERVED,
          values: next,
        }))
      ) {
        return "superseded";
      }
      if (next.retryHoldReason === EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED) {
        await writeFailureEvidenceRetryRecordTx(
          tx,
          claim,
          {
            holdReason: "exhausted",
          },
          recordFailureEvidenceAuditEvent,
        );
      }
      await recordReplayMaintenanceAuditEvent(tx, {
        sourceId: claim.sourceId,
        action:
          settlement.type === "held" ? "receipt-blocked" : "receipt-failed",
        resourceId: claim.claimId,
        details: { attempts: claim.attempt, readmissions: claim.readmissions },
        createdAt: new Date(now),
      });
      if (settlement.type === "held") {
        if (settlement.reason === EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED) {
          return "superseded";
        }
        return recordExhausted ? "retry-exhausted" : "blocked";
      }
      return recordExhausted ||
        claim.attempt >= BACKGROUND_REPLAY_LIMITS.maxRowAttempts
        ? "retry-exhausted"
        : "retryable";
    },
  );
