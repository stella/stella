import { Result } from "better-result";
import { and, asc, eq, inArray, ne, or } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import type {
  TimeApprovalRefusal,
  TimeReturnRefusal,
} from "@stll/api-contract/time-entries";

import type { SafeDb } from "@/api/db/safe-db-types";
import { BILLING_STATUS, timeEntries, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import { getTimePolicyViolation, lockTimePolicy } from "@/api/lib/billing-time";
import type { TimePolicy } from "@/api/lib/billing-time";
import { recordBillingCapCrossingsForMatters } from "@/api/lib/billing/arrangements";
import {
  canApproveAssignedTimeEntry,
  namedApproverDecides,
} from "@/api/lib/billing/time-entry-authorization";
import {
  guardRunningTimeEntries,
  timeEntryIsRunning,
} from "@/api/lib/billing/time-entry-running";
import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { assertUnchangedSince } from "@/api/lib/optimistic-concurrency";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { formatTodayInTimeZone } from "@/api/lib/timezone";

const approvalEntryProjection = {
  id: timeEntries.id,
  workspaceId: timeEntries.workspaceId,
  userId: timeEntries.userId,
  status: timeEntries.status,
  activityGroup: timeEntries.activityGroup,
  billable: timeEntries.billable,
  currency: timeEntries.currency,
  timezoneId: timeEntries.timezoneId,
  dateWorked: timeEntries.dateWorked,
  narrative: timeEntries.narrative,
  approverUserId: timeEntries.approverUserId,
  approvedByUserId: timeEntries.approvedByUserId,
  approvedAt: timeEntries.approvedAt,
  returnComment: timeEntries.returnComment,
  returnedByUserId: timeEntries.returnedByUserId,
  returnedAt: timeEntries.returnedAt,
  updatedAt: timeEntries.updatedAt,
} as const;

type ApprovalEntry = Pick<
  typeof timeEntries.$inferSelect,
  keyof typeof approvalEntryProjection
> & {
  running: boolean;
  /** Whether the entry's own approver may still decide it. */
  approverDecides: boolean;
};

/**
 * The review lifecycle every status change of a time entry follows; this
 * module owns it. A timekeeper submits a draft; an approver approves a
 * submitted entry or returns it (or an approved one) to draft with a reason.
 * Approving a draft directly is the solo path only: an approver acting on
 * their own entry. Billing and write-off leave from approved.
 */
export const TIME_ENTRY_REVIEW_TRANSITIONS = {
  submit: { from: [BILLING_STATUS.DRAFT], to: BILLING_STATUS.SUBMITTED },
  approve: {
    from: [BILLING_STATUS.SUBMITTED, BILLING_STATUS.DRAFT],
    to: BILLING_STATUS.APPROVED,
  },
  return: {
    from: [BILLING_STATUS.SUBMITTED, BILLING_STATUS.APPROVED],
    to: BILLING_STATUS.DRAFT,
  },
} as const;

const APPROVABLE_STATUSES: readonly string[] =
  TIME_ENTRY_REVIEW_TRANSITIONS.approve.from;
const RETURNABLE_STATUSES: readonly string[] =
  TIME_ENTRY_REVIEW_TRANSITIONS.return.from;

/**
 * Whether the entry's status lets this action proceed. Approving an approved
 * entry and returning an already returned draft replay safely; a draft is
 * approvable only by its own timekeeper (who is their own approver).
 */
const reviewStatusRefusal = ({
  entry,
  currentUserId,
  action,
}: {
  entry: ApprovalEntry;
  currentUserId: SafeId<"user">;
  action: "approve" | "return";
}): TimeReturnRefusal | null => {
  if (action === "approve") {
    if (entry.status === BILLING_STATUS.APPROVED) {
      return null;
    }
    if (!APPROVABLE_STATUSES.includes(entry.status)) {
      return "wrong_status";
    }
    return entry.status === BILLING_STATUS.DRAFT &&
      entry.userId !== currentUserId
      ? "not_submitted"
      : null;
  }
  if (RETURNABLE_STATUSES.includes(entry.status)) {
    return null;
  }
  if (entry.status === BILLING_STATUS.DRAFT) {
    return entry.returnedAt === null ? "not_submitted" : null;
  }
  return "wrong_status";
};
/**
 * Audits each entry a review write actually moved, one event per entry, with
 * the changes its decision made.
 */
const auditReviewMoves =
  (
    entries: readonly ApprovalEntry[],
    recordAuditEvent: AuditRecorder,
    changesOf: (entry: ApprovalEntry) => Record<string, AuditChange>,
  ) =>
  async (
    tx: Transaction,
    rows: readonly { id: SafeId<"timeEntry">; status: string }[],
  ) => {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    await recordAuditEvent(
      tx,
      rows.flatMap(({ id }) => {
        const entry = byId.get(id);
        return entry === undefined
          ? []
          : [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
                resourceId: id,
                workspaceId: entry.workspaceId,
                changes: changesOf(entry),
              },
            ];
      }),
    );
  };
type AuditChange = { old: unknown; new: unknown };

// A returned draft can be returned again with a new reason, so the write
// admits drafts too; `reviewStatusRefusal` keeps never-returned drafts out.
const RETURN_WRITE_FROM = [
  BILLING_STATUS.SUBMITTED,
  BILLING_STATUS.APPROVED,
  BILLING_STATUS.DRAFT,
] as const;

type ApprovalActor = {
  memberRole: AuthorizedMemberRole;
  currentUserId: SafeId<"user">;
};
type ReviewRefusalOptions = ApprovalActor & {
  entry: ApprovalEntry;
  policy: TimePolicy;
  now: Date;
};

/**
 * What refuses either decision: the actor is not the entry's approver, its
 * status does not allow the move, a timer runs on it, or its date is locked
 * or invalid. Each reason here is one a return can report.
 */
const reviewRefusal = (
  { entry, memberRole, currentUserId }: ReviewRefusalOptions,
  action: "approve" | "return",
): TimeReturnRefusal | null => {
  if (
    !canApproveAssignedTimeEntry({
      memberRole,
      currentUserId,
      approverUserId: entry.approverUserId,
      approverDecides: entry.approverDecides,
    })
  ) {
    return "not_approver";
  }
  const statusRefusal = reviewStatusRefusal({ entry, currentUserId, action });
  if (statusRefusal) {
    return statusRefusal;
  }
  if (entry.running) {
    return "running_timer";
  }
  return null;
};

const periodRefusal = (
  { entry, policy, now }: ReviewRefusalOptions,
  narrative: string | undefined,
): TimeReturnRefusal | null => {
  const today = formatTodayInTimeZone({ timezoneId: entry.timezoneId, now });
  if (today.isErr()) {
    return "invalid_entry";
  }
  const violation = getTimePolicyViolation({
    policy,
    dateWorked: entry.dateWorked,
    today: today.value,
    canApprove: true,
    narrative,
  });
  if (violation) {
    return violation.code === "time_period_locked"
      ? "time_period_locked"
      : "invalid_entry";
  }
  return null;
};

/** Why one entry cannot be approved; approval also needs a price and a narrative. */
const timeApprovalRefusal = (
  options: ReviewRefusalOptions,
): TimeApprovalRefusal | null => {
  const { entry } = options;
  const refusal = reviewRefusal(options, "approve");
  if (refusal) {
    return refusal;
  }
  if (
    entry.activityGroup === TIME_ENTRY_ACTIVITY_GROUP.CLIENT &&
    entry.billable &&
    entry.currency === UNPRICED_TIME_ENTRY_CURRENCY
  ) {
    return "unpriced";
  }
  return periodRefusal(options, entry.narrative);
};

/** Why one entry cannot be returned to draft. */
const timeReturnRefusal = (
  options: ReviewRefusalOptions,
): TimeReturnRefusal | null =>
  reviewRefusal(options, "return") ?? periodRefusal(options, undefined);

/**
 * Locks the reviewed entries in id order, after the caller took the policy,
 * timer-owner and matter locks: internal work, and client work whose matter
 * is not being deleted. Ids outside the organization are simply absent.
 */
const lockReviewedEntries = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  uniqueIds: readonly SafeId<"timeEntry">[],
): Promise<ReadonlyMap<SafeId<"timeEntry">, ApprovalEntry>> => {
  const rows = await tx
    .select({
      ...approvalEntryProjection,
      running: timeEntryIsRunning(),
    })
    .from(timeEntries)
    .leftJoin(
      workspaces,
      and(
        eq(workspaces.id, timeEntries.workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .where(
      and(
        eq(timeEntries.organizationId, organizationId),
        inArray(timeEntries.id, [...uniqueIds]),
        or(
          eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.INTERNAL),
          and(
            eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
            ne(workspaces.status, "deleting"),
          ),
        ),
      ),
    )
    .orderBy(asc(timeEntries.id))
    .limit(uniqueIds.length)
    .for("update", { of: timeEntries });
  // A statement of its own, after the lock: it sees access that ended while
  // the lock was awaited, and the locked entries keep their approver.
  const decided = await tx
    .select({ id: timeEntries.id })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.organizationId, organizationId),
        inArray(timeEntries.id, [...uniqueIds]),
        namedApproverDecides({
          organizationId,
          approvers: { type: "selected", ids: uniqueIds },
        }),
      ),
    )
    .limit(uniqueIds.length);
  const decidedIds = new Set(decided.map(({ id }) => id));
  return new Map(
    rows.map((row) => [
      row.id,
      { ...row, approverDecides: decidedIds.has(row.id) },
    ]),
  );
};

/** What the reviewer read of an entry before deciding on it. */
type ReviewedVersion = {
  id: SafeId<"timeEntry">;
  updatedAt: string | null;
};

/**
 * Whether the entry changed since the reviewer read it. An entry without a
 * version is decided on as it stands: agents and older clients send none.
 */
const changedSince = (versions: readonly ReviewedVersion[] = []) => {
  const byId = new Map(versions.map(({ id, updatedAt }) => [id, updatedAt]));
  return ({ id, updatedAt }: ApprovalEntry) =>
    assertUnchangedSince({
      storedUpdatedAt: updatedAt,
      expectedUpdatedAt: byId.get(id),
      resource: "Time entry",
    }) !== null;
};

type ApproveTimeEntryBatchOptions = ApprovalActor & {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  ids: SafeId<"timeEntry">[];
  expectedVersions?: readonly ReviewedVersion[] | undefined;
  recordAuditEvent: AuditRecorder;
};
type TimeApprovalOutcome =
  | { id: SafeId<"timeEntry">; status: "approved" }
  | {
      id: SafeId<"timeEntry">;
      status: "refused";
      reason: TimeApprovalRefusal;
    };

export const approveTimeEntryBatch = async ({
  safeDb,
  organizationId,
  ids,
  expectedVersions,
  recordAuditEvent,
  memberRole,
  currentUserId,
}: ApproveTimeEntryBatchOptions) => {
  const now = new Date();
  const isChanged = changedSince(expectedVersions);
  const uniqueIds = [...new Set(ids)];
  return await safeDb(async (tx) => {
    const policy = await lockTimePolicy(tx, organizationId);
    const runningError = await guardRunningTimeEntries({
      tx,
      organizationId,
      actorUserId: currentUserId,
      selection: { type: "approval_batch", ids: uniqueIds },
    });
    if (runningError) {
      return Result.err(runningError);
    }
    const byId = await lockReviewedEntries(tx, organizationId, uniqueIds);
    const approved = [];
    const results: TimeApprovalOutcome[] = [];
    for (const id of uniqueIds) {
      const entry = byId.get(id);
      const reason = entry
        ? timeApprovalRefusal({
            entry,
            memberRole,
            currentUserId,
            policy,
            now,
          })
        : "not_found";
      if (reason) {
        results.push({ id, status: "refused", reason });
        continue;
      }
      // An approved entry is not written again, so its version is moot.
      if (entry && entry.status !== BILLING_STATUS.APPROVED) {
        if (isChanged(entry)) {
          results.push({ id, status: "refused", reason: "version_conflict" });
          continue;
        }
        approved.push(entry);
      }
      results.push({ id, status: "approved" });
    }
    if (approved.length > 0) {
      await transitionBatch({
        tx,
        spec: TRANSITIONS.timeEntries,
        ids: approved.map(({ id }) => id),
        options: {
          from: TIME_ENTRY_REVIEW_TRANSITIONS.approve.from,
          to: TIME_ENTRY_REVIEW_TRANSITIONS.approve.to,
          guard: eq(timeEntries.organizationId, organizationId),
          set: {
            approvedByUserId: currentUserId,
            approvedAt: now,
            returnedAt: null,
            returnedByUserId: null,
            returnComment: null,
          },
        },
        recordTransitionAuditEvent: auditReviewMoves(
          approved,
          recordAuditEvent,
          (entry) => ({
            status: { old: entry.status, new: BILLING_STATUS.APPROVED },
            approvedByUserId: {
              old: entry.approvedByUserId,
              new: currentUserId,
            },
            approvedAt: { old: entry.approvedAt, new: now },
            returnComment: { old: entry.returnComment, new: null },
          }),
        ),
      });
    }
    const matters = new Set(
      approved.flatMap((entry) =>
        entry.workspaceId === null ? [] : [entry.workspaceId],
      ),
    );
    await recordBillingCapCrossingsForMatters(tx, {
      workspaceIds: [...matters],
      recordAuditEvent,
    });
    return Result.ok({ results });
  });
};

type ReturnTimeEntryBatchOptions = ApproveTimeEntryBatchOptions & {
  /** The reason the timekeepers see, already trimmed and validated. */
  comment: string;
};
type TimeReturnOutcome =
  | { id: SafeId<"timeEntry">; status: "returned" }
  | {
      id: SafeId<"timeEntry">;
      status: "refused";
      reason: TimeReturnRefusal;
    };

/** Whether the entry already carries this return, so repeating it is a no-op. */
const alreadyReturned = (
  entry: ApprovalEntry,
  comment: string,
  currentUserId: SafeId<"user">,
) =>
  entry.status === BILLING_STATUS.DRAFT &&
  entry.returnComment === comment &&
  entry.returnedByUserId === currentUserId;

/**
 * Returns up to a batch of submitted or approved entries to draft with one
 * reason, under the same authorization and locks as approval. Each id answers
 * returned or refused with its reason; each changed entry is audited on its
 * own. Repeating a return with the same reason changes nothing.
 */
export const returnTimeEntryBatch = async ({
  safeDb,
  organizationId,
  ids,
  expectedVersions,
  comment,
  recordAuditEvent,
  memberRole,
  currentUserId,
}: ReturnTimeEntryBatchOptions) => {
  const now = new Date();
  const isChanged = changedSince(expectedVersions);
  const uniqueIds = [...new Set(ids)];
  return await safeDb(async (tx) => {
    const policy = await lockTimePolicy(tx, organizationId);
    const runningError = await guardRunningTimeEntries({
      tx,
      organizationId,
      actorUserId: currentUserId,
      selection: { type: "approval_batch", ids: uniqueIds },
    });
    if (runningError) {
      return Result.err(runningError);
    }
    const byId = await lockReviewedEntries(tx, organizationId, uniqueIds);
    const changed: ApprovalEntry[] = [];
    const matters = new Set<SafeId<"workspace">>();
    const results: TimeReturnOutcome[] = [];
    for (const id of uniqueIds) {
      const entry = byId.get(id);
      if (!entry) {
        results.push({ id, status: "refused", reason: "not_found" });
        continue;
      }
      const reason = timeReturnRefusal({
        entry,
        memberRole,
        currentUserId,
        policy,
        now,
      });
      if (reason) {
        results.push({ id, status: "refused", reason });
        continue;
      }
      const isRepeat = alreadyReturned(entry, comment, currentUserId);
      if (!isRepeat && isChanged(entry)) {
        results.push({ id, status: "refused", reason: "version_conflict" });
        continue;
      }
      results.push({ id, status: "returned" });
      if (entry.workspaceId !== null) {
        matters.add(entry.workspaceId);
      }
      if (!isRepeat) {
        changed.push(entry);
      }
    }
    if (changed.length > 0) {
      await transitionBatch({
        tx,
        spec: TRANSITIONS.timeEntries,
        ids: changed.map(({ id }) => id),
        options: {
          from: RETURN_WRITE_FROM,
          to: TIME_ENTRY_REVIEW_TRANSITIONS.return.to,
          guard: eq(timeEntries.organizationId, organizationId),
          set: {
            approvedByUserId: null,
            approvedAt: null,
            returnedAt: now,
            returnedByUserId: currentUserId,
            returnComment: comment,
          },
        },
        recordTransitionAuditEvent: auditReviewMoves(
          changed,
          recordAuditEvent,
          (entry) => ({
            status: { old: entry.status, new: BILLING_STATUS.DRAFT },
            returnComment: { old: entry.returnComment, new: comment },
            returnedByUserId: {
              old: entry.returnedByUserId,
              new: currentUserId,
            },
            returnedAt: { old: entry.returnedAt, new: now },
            approvedAt: { old: entry.approvedAt, new: null },
            approvedByUserId: { old: entry.approvedByUserId, new: null },
          }),
        ),
      });
    }
    await recordBillingCapCrossingsForMatters(tx, {
      workspaceIds: [...matters],
      recordAuditEvent,
    });
    return Result.ok({ results });
  });
};
