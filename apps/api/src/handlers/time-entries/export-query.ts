import { Result } from "better-result";
import { and, asc, eq, gt, gte, lte, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { apiDateSchema } from "@stll/api-contract/api-date";
import type { Temporal } from "@stll/time";

import { timeEntryStatusSchema } from "@/api/db/billing-validators";
import { entityContextId } from "@/api/db/entity-feature-policies";
import { allOf } from "@/api/db/predicates";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { timeEntries } from "@/api/db/schema";
import { readInSnapshot } from "@/api/db/scoped";
import type { SnapshotSafeDb } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  selectTimekeeperNames,
  timekeeperIdsOf,
} from "@/api/lib/billing/timekeeper-names";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import type { CompleteRows } from "@/api/lib/db/complete-rows";
import { readAllPages } from "@/api/lib/db/read-all-pages";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import { readOrganizationTimeZone } from "@/api/lib/organization-time-zone";

export const timeEntryExportQuerySchema = v.object({
  dateFrom: v.optional(apiDateSchema),
  dateTo: v.optional(apiDateSchema),
  status: v.optional(timeEntryStatusSchema),
  workItemId: v.optional(resourceIdSchema("entity")),
});

type TimeEntryExportLimits = {
  /** Rows one statement fetches. */
  pageRows: number;
  /** The most entries a matter holds, which the insert enforces. */
  maxRows: number;
};

const TIME_ENTRY_EXPORT_LIMITS: TimeEntryExportLimits = {
  pageRows: LIMITS.timeEntryExportPageRows,
  maxRows: LIMITS.timeEntriesPerWorkspace,
};

export type TimeEntryExportHandlerProps = {
  safeDb: SnapshotSafeDb;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  query: v.InferOutput<typeof timeEntryExportQuerySchema>;
  /** The instant whose organization day dates the export. */
  at?: Temporal.Instant;
  limits?: TimeEntryExportLimits;
};

/** One rendered export and the number of entries it carries. */
export type TimeEntryExportFile<TBody extends string | Uint8Array> = {
  body: TBody;
  entryCount: number;
};

type TimeEntryExportConditionsOptions = Pick<
  TimeEntryExportHandlerProps,
  "workspaceId" | "query"
>;

/** The matter scope plus the caller's date, status, and work-item filters. */
const timeEntryExportConditions = ({
  workspaceId,
  query,
}: TimeEntryExportConditionsOptions) => {
  const conditions = [
    eq(timeEntries.workspaceId, workspaceId),
    eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
  ];

  if (query.dateFrom) {
    conditions.push(gte(timeEntries.dateWorked, query.dateFrom));
  }
  if (query.dateTo) {
    conditions.push(lte(timeEntries.dateWorked, query.dateTo));
  }
  if (query.status) {
    conditions.push(eq(timeEntries.status, query.status));
  }
  if (query.workItemId) {
    conditions.push(eq(timeEntries.workItemId, query.workItemId));
  }

  return conditions;
};

const selectExportEntries = (tx: Transaction) =>
  tx
    .select({
      id: timeEntries.id,
      activityGroup: timeEntries.activityGroup,
      userId: timeEntries.userId,
      workItemId: entityContextId(timeEntries.workItemId),
      dateWorked: timeEntries.dateWorked,
      durationMinutes: timeEntries.durationMinutes,
      billedMinutes: timeEntries.billedMinutes,
      rateAtEntry: timeEntries.rateAtEntry,
      noCharge: timeEntries.noCharge,
      currency: timeEntries.currency,
      narrative: timeEntries.narrative,
      invoiceNarrative: timeEntries.invoiceNarrative,
      billable: timeEntries.billable,
      status: timeEntries.status,
      taskCode: timeEntries.taskCode,
      activityCode: timeEntries.activityCode,
    })
    .from(timeEntries);

export type TimeEntryExportRow = Awaited<
  ReturnType<typeof selectExportEntries>
>[number];

/** What every export format renders: the whole selection, from one snapshot. */
export type TimeEntryExportData = {
  rows: CompleteRows<TimeEntryExportRow>;
  /** Names of the organization members who logged `rows`, by user id. */
  userMap: ReadonlyMap<string, string>;
  timeZone: Awaited<ReturnType<typeof readOrganizationTimeZone>>;
};

type ReadTimeEntryExportOptions = Omit<TimeEntryExportHandlerProps, "at"> & {
  /** Conditions the format adds to the caller's selection. */
  formatConditions?: readonly SQL[];
};

/** Every entry of the selection, ordered by date and then id. */
export const readTimeEntryExport = async ({
  safeDb,
  workspaceId,
  organizationId,
  query,
  limits = TIME_ENTRY_EXPORT_LIMITS,
  formatConditions = [],
}: ReadTimeEntryExportOptions) => {
  const selection = allOf([
    ...timeEntryExportConditions({ workspaceId, query }),
    ...formatConditions,
  ]);

  const read = await readInSnapshot(safeDb, async (tx) => {
    const entries = await readAllPages({
      tx,
      ...limits,
      pageAfter: (last: Pick<TimeEntryExportRow, "id" | "dateWorked"> | null) =>
        selectExportEntries(tx)
          .where(
            and(
              selection,
              last === null
                ? undefined
                : or(
                    gt(timeEntries.dateWorked, last.dateWorked),
                    and(
                      eq(timeEntries.dateWorked, last.dateWorked),
                      gt(timeEntries.id, last.id),
                    ),
                  ),
            ),
          )
          .orderBy(asc(timeEntries.dateWorked), asc(timeEntries.id)),
    });
    if (entries.type === "overflow") {
      return entries;
    }
    const userIds = timekeeperIdsOf(entries.rows);
    const users =
      userIds.size > 0
        ? await selectTimekeeperNames(tx, { organizationId, userIds })
        : [];
    return {
      type: "complete" as const,
      rows: entries.rows,
      userMap: new Map(users.map(({ id, name }) => [id, name])),
      timeZone: await readOrganizationTimeZone(tx, organizationId),
    };
  });

  return read.andThen((entries) =>
    entries.type === "overflow"
      ? Result.err(
          new HandlerError({
            status: 413,
            code: "too_many_entries",
            message: `The export exceeds ${String(entries.cap)} rows. Narrow the filters and try again.`,
          }),
        )
      : Result.ok(entries),
  );
};

type DeliverTimeEntryExportOptions<
  TBody extends string | Uint8Array,
  TAnswer,
> = {
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  workspaceId: SafeId<"workspace">;
  format: "csv" | "ledes" | "pdf";
  buildFile: () => Promise<
    Result<TimeEntryExportFile<TBody>, HandlerError | SafeDbError>
  >;
  /** What the caller receives for the file. It exists before it is recorded. */
  answer: (body: TBody) => Promise<Result<TAnswer, HandlerError>>;
};

/**
 * Builds one export inside the process's budget for whole files, and records
 * it with the number of entries it carries. The budget is taken before the
 * read, so an export that waits holds neither rows nor a connection.
 */
export async function* deliverTimeEntryExport<
  TBody extends string | Uint8Array,
  TAnswer,
>({
  safeDb,
  recordAuditEvent,
  workspaceId,
  format,
  buildFile,
  answer,
}: DeliverTimeEntryExportOptions<TBody, TAnswer>) {
  const release = await DOCUMENT_BYTES_ADMISSION.acquire(
    LIMITS.timeEntryExportBytesInFlight,
    LIMITS.documentBytesAdmissionWaitMs,
  );
  if (release === null) {
    return Result.err(
      new HandlerError({
        status: 429,
        code: "rate_limited",
        message: "Exports are busy.",
        hint: "Repeat the export in a moment.",
        retryAfterMs: LIMITS.documentBytesAdmissionWaitMs,
        retryable: true,
      }),
    );
  }
  try {
    const { body, entryCount } = yield* Result.await(buildFile());
    const answered = yield* Result.await(answer(body));
    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DOWNLOAD,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: workspaceId,
          metadata: { content: "time_entries", format, rowCount: entryCount },
        });
      }),
    );
    return Result.ok(answered);
  } finally {
    release();
  }
}
