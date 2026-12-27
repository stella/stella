import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { systemAuditRuns } from "@/api/db/schema";
import type { SafeId, SafeIdType } from "@/api/lib/branded-types";

import {
  SYSTEM_AUDIT_CHANGED_IDS_MAX,
  SYSTEM_RUN_ACTOR_COUNTS,
} from "./actors";
import type { SystemAuditCounts, SystemRunActor } from "./actors";

export type SystemAuditEvent<A extends SystemRunActor> = {
  /** The scheduler run or standalone maintenance operation that made the change. */
  subject:
    | SafeId<"schedulerJobRun">
    | SafeId<"systemScriptRun">
    | SafeId<"caseLawRereadRun">;
  counts: SystemAuditCounts<A>;
  /** The records this run changed, for an actor that names them. */
  changedIds?: readonly SafeId<SafeIdType>[] | undefined;
};

type SystemAuditRow = typeof systemAuditRuns.$inferInsert;

/**
 * The row one run records, or null when the run changed nothing. Counts must
 * be exactly the actor's declared keys, each a non-negative integer, and the
 * records it names no more than one row holds.
 */
export const systemAuditRow = <A extends SystemRunActor>(
  actor: A,
  { subject, counts, changedIds }: SystemAuditEvent<A>,
): SystemAuditRow | null => {
  const declared: readonly string[] = SYSTEM_RUN_ACTOR_COUNTS[actor];
  const entries: [string, number][] = Object.entries(counts);
  if (
    entries.length !== declared.length ||
    entries.some(
      ([key, value]) =>
        !declared.includes(key) || !Number.isSafeInteger(value) || value < 0,
    )
  ) {
    return panic(`${actor} counts must be its declared non-negative integers`);
  }
  if (
    changedIds !== undefined &&
    changedIds.length > SYSTEM_AUDIT_CHANGED_IDS_MAX
  ) {
    return panic(
      `${actor} names more than ${SYSTEM_AUDIT_CHANGED_IDS_MAX} changed records in one run row`,
    );
  }
  if (entries.every(([, value]) => value === 0)) {
    return null;
  }
  return {
    id: Bun.randomUUIDv7(),
    actor,
    subject,
    counts: Object.fromEntries(entries),
    ...(changedIds === undefined ? {} : { changedIds: [...changedIds] }),
  };
};

/**
 * Where a run's row is written: a drizzle handle, or a connection that only
 * runs statements, such as the migrate connection a migrate-time repair holds.
 */
export type SystemAuditConnection =
  | Pick<PgAsyncDatabase<PgQueryResultHKT>, "insert">
  | { execute: (query: SQL) => PromiseLike<unknown> };

/**
 * Record what a system run changed: one `system_audit_runs` row per committed
 * transaction of a run, with counts, and nothing when every count is zero. A
 * run that pages records each page with the page's own changes, so stopping
 * between pages loses no count. The require-audit-on-mutation rule accepts a
 * function that calls this, and every module that `SYSTEM_AUDIT_MODULES`
 * attributes to the actor.
 */
export const recordSystemAudit = async <A extends SystemRunActor>(
  db: SystemAuditConnection,
  actor: A,
  event: SystemAuditEvent<A>,
): Promise<boolean> => {
  const row = systemAuditRow(actor, event);
  if (row === null) {
    return false;
  }
  if ("insert" in db) {
    await db.insert(systemAuditRuns).values(row);
    return true;
  }
  // Every value binds as a scalar, which the migrate connection requires.
  const cells = [
    { column: systemAuditRuns.id, value: sql`${row.id}::uuid` },
    { column: systemAuditRuns.actor, value: sql`${row.actor}` },
    { column: systemAuditRuns.subject, value: sql`${row.subject}` },
    {
      column: systemAuditRuns.counts,
      value: sql`${JSON.stringify(row.counts)}::text::jsonb`,
    },
    ...(row.changedIds === undefined
      ? []
      : [
          {
            column: systemAuditRuns.changedIds,
            value: sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(row.changedIds)}::text::jsonb)::uuid)`,
          },
        ]),
  ];
  await db.execute(
    sql`INSERT INTO ${systemAuditRuns} (${sql.join(
      cells.map(({ column }) => sql.identifier(column.name)),
      sql`, `,
    )}) VALUES (${sql.join(
      cells.map(({ value }) => value),
      sql`, `,
    )})`,
  );
  return true;
};
