import { panic, TaggedError } from "better-result";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";

import type { AIRanOn } from "@stll/api-contract/ai-execution";
import { DAY_IN_MS } from "@stll/time";

import {
  aiExecutionRecords,
  type AIExecutionSubjectType,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { withSkipLockedBatch } from "@/api/lib/db/aggregate-lock";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";

/** The stored result an execution record describes. */
export type AIExecutionSubject =
  | {
      type: Extract<AIExecutionSubjectType, "chat_thread">;
      id: SafeId<"chatThread">;
      /** The matter the result lives in; null outside a matter. */
      workspaceId: SafeId<"workspace"> | null;
    }
  | {
      type: Extract<AIExecutionSubjectType, "skill_proposal">;
      id: SafeId<"agentSkillProposal">;
      /** A skill belongs to the organization, not a matter. */
      workspaceId: null;
    };

/**
 * The link that keeps a record alive while its subject exists; the subject's
 * deletion clears it. A subject type added to `AIExecutionSubject` names its
 * own link here.
 */
const subjectLink = (subject: AIExecutionSubject) => {
  switch (subject.type) {
    case "chat_thread":
      return { chatThreadId: subject.id };
    case "skill_proposal":
      return { agentSkillProposalId: subject.id };
    default:
      subject satisfies never;
      return panic("Unhandled execution record subject");
  }
};

/** A record whose subject is gone: every subject link is cleared. */
const UNLINKED = and(
  isNull(aiExecutionRecords.chatThreadId),
  isNull(aiExecutionRecords.agentSkillProposalId),
);

/**
 * Keep where one owned AI action's stored result was produced, in the
 * transaction that stores the result: the member's computer (desktop,
 * harness, runner run) or stella's cloud (and why not the computer). The
 * only writer of `ai_execution_records`; metadata only.
 */
export const recordAIExecution = async (
  tx: Transaction,
  {
    organizationId,
    subject,
    record,
  }: {
    organizationId: SafeId<"organization">;
    subject: AIExecutionSubject;
    record: AIExecutionRecord;
  },
) => {
  // audit: skip - metadata beside a stored result whose own write is audited in this transaction.
  await tx.insert(aiExecutionRecords).values({
    id: createSafeId<"aiExecutionRecord">(),
    organizationId,
    workspaceId: subject.workspaceId,
    actionKind: record.actionKind,
    subjectType: subject.type,
    subjectId: subject.id,
    ...subjectLink(subject),
    target: record.target,
    model: record.model,
    ...(record.target === "desktop"
      ? {
          harness: record.harness,
          desktopId: record.desktopId,
          runId: record.runId,
          fallbackReason: null,
        }
      : {
          harness: null,
          desktopId: null,
          runId: null,
          fallbackReason: record.fallbackReason,
        }),
  });
};

/**
 * Where a stored result was last produced by an action kind, as its response
 * says it: null when no record is kept.
 */
export const readAIExecution = async (
  tx: Transaction,
  {
    organizationId,
    subject,
    actionKind,
  }: {
    organizationId: SafeId<"organization">;
    subject: Pick<AIExecutionSubject, "type" | "id">;
    actionKind: AIExecutionRecord["actionKind"];
  },
): Promise<AIRanOn | null> => {
  const [latest] = await tx
    .select({
      target: aiExecutionRecords.target,
      harness: aiExecutionRecords.harness,
    })
    .from(aiExecutionRecords)
    .where(
      and(
        eq(aiExecutionRecords.organizationId, organizationId),
        eq(aiExecutionRecords.subjectType, subject.type),
        eq(aiExecutionRecords.subjectId, subject.id),
        eq(aiExecutionRecords.actionKind, actionKind),
      ),
    )
    .orderBy(desc(aiExecutionRecords.createdAt))
    .limit(1);
  if (latest === undefined) {
    return null;
  }
  return latest.target === "desktop" && latest.harness !== null
    ? { target: "desktop", harness: latest.harness }
    : { target: "cloud" };
};

/**
 * How long a record outlives its deleted subject, counted from when the
 * record was written. A record whose subject exists is never swept, so a
 * stored result always says where it was produced.
 */
export const AI_EXECUTION_RECORD_RETENTION_MS = 90 * DAY_IN_MS;

/** A stored result's record is missing although it was stored with one. */
class AIExecutionRecordMissingError extends TaggedError(
  "AIExecutionRecordMissingError",
)<{
  message: string;
  actionKind: AIExecutionRecord["actionKind"];
  subjectId: string;
}> {}

const RECORD_MISSING_SINK = failureSink({
  event: "ai_execution.record_missing",
  expected: [],
});

/**
 * Where a stored result answers it ran when its record is missing: a result
 * stored before records were kept, all of which were produced in stella's
 * cloud. A record missing for a newer result is a defect, reported, and
 * answered the same way rather than produced again.
 */
export const UNRECORDED_RAN_ON = { target: "cloud" } as const satisfies AIRanOn;

/**
 * Where a stored result was produced, for answering it: its record, or
 * `UNRECORDED_RAN_ON` with the missing record reported.
 */
export const readStoredResultRanOn = async (
  tx: Transaction,
  query: Parameters<typeof readAIExecution>[1],
): Promise<AIRanOn> => {
  const recorded = await readAIExecution(tx, query);
  if (recorded !== null) {
    return recorded;
  }
  observeFailure(
    new AIExecutionRecordMissingError({
      message: "A stored AI result has no execution record",
      actionKind: query.actionKind,
      subjectId: query.subject.id,
    }),
    { sink: RECORD_MISSING_SINK },
  );
  return UNRECORDED_RAN_ON;
};

/**
 * A record a newer one replaced: the same subject's result was produced again
 * by the same action kind, so the record no longer describes a stored result.
 */
const SUPERSEDED = sql`EXISTS (
  SELECT 1 FROM ${aiExecutionRecords} AS newer
  WHERE newer.organization_id = ${aiExecutionRecords.organizationId}
    AND newer.subject_type = ${aiExecutionRecords.subjectType}
    AND newer.subject_id = ${aiExecutionRecords.subjectId}
    AND newer.action_kind = ${aiExecutionRecords.actionKind}
    AND (newer.created_at, newer.id) > (${aiExecutionRecords.createdAt}, ${aiExecutionRecords.id})
)`;

type SweepDatabase = {
  transaction: <Value>(
    run: (tx: Transaction) => Promise<Value>,
  ) => Promise<Value>;
};

/** One bounded batch of records past the window that `sweepable` admits. */
const pruneBatch = async (
  database: SweepDatabase,
  {
    cutoff,
    limit,
    sweepable,
  }: { cutoff: Date; limit: number; sweepable: SQL | undefined },
): Promise<number> =>
  await withSkipLockedBatch({
    database,
    limit,
    select: (tx) =>
      tx
        .select({ id: aiExecutionRecords.id })
        .from(aiExecutionRecords)
        .where(
          and(
            sql`${aiExecutionRecords.createdAt} <= ${cutoff}::timestamptz`,
            sweepable,
          ),
        )
        .orderBy(asc(aiExecutionRecords.createdAt))
        .limit(limit)
        .$dynamic(),
    run: async (tx, rows) => {
      if (rows.length === 0) {
        return 0;
      }
      // audit: skip - retention of execution metadata past its window
      const deleted = await tx
        .delete(aiExecutionRecords)
        .where(
          and(
            sweepable,
            inArray(
              aiExecutionRecords.id,
              rows.map(({ id }) => id),
            ),
          ),
        )
        .returning({ id: aiExecutionRecords.id });
      return deleted.length;
    },
  });

/**
 * Delete records that are older than the retention window and that nothing
 * stored needs: their subject is gone, or a newer record replaced them. One
 * bounded batch at a time; the runner sweep calls it through the owner
 * connection.
 */
export const pruneAIExecutionRecords = async (
  database: SweepDatabase,
  { now, limit }: { now: Date; limit: number },
): Promise<number> => {
  const cutoff = new Date(now.getTime() - AI_EXECUTION_RECORD_RETENTION_MS);
  const unlinked = await pruneBatch(database, {
    cutoff,
    limit,
    sweepable: UNLINKED,
  });
  const superseded = await pruneBatch(database, {
    cutoff,
    limit,
    sweepable: SUPERSEDED,
  });
  return unlinked + superseded;
};
