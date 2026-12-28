import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import {
  chatThreadCompactions,
  matterDeletionRemainders,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  holdReleasedWithinGrace,
  MATTER_DERIVED_RECORDS,
  matterDerivedRecordDrawsOn,
  matterDerivedRecordHeld,
} from "@/api/lib/workspaces/legal-holds/holds";
import type { MatterDerivedRecord } from "@/api/lib/workspaces/legal-holds/holds";

export type DeletedMatter = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

const DERIVED_RECORDS: readonly MatterDerivedRecord[] = Object.values(
  MATTER_DERIVED_RECORDS,
);

const deletedName = (index: number): SQL =>
  sql.identifier(`deleted_${index}`).getSQL();

/**
 * One statement's `WITH` terms: the matter's derived records no hold retains,
 * deleted, and `kept`, whether a hold retains any. Every term reads the same
 * snapshot, so each record is in exactly one of the two. `may` is a further
 * condition on every deletion.
 */
const deletionTerms = (matter: DeletedMatter, may: SQL = sql`true`): SQL =>
  sql.join(
    [
      ...DERIVED_RECORDS.map(
        (record, index) =>
          sql`${deletedName(index)} AS (DELETE FROM ${record.table} WHERE ${matterDerivedRecordDrawsOn(record, matter)} AND NOT ${matterDerivedRecordHeld(record)} AND ${may} RETURNING 1)`,
      ),
      sql`kept AS MATERIALIZED (SELECT EXISTS (${sql.join(
        DERIVED_RECORDS.map(
          (record) =>
            sql`SELECT 1 FROM ${record.table} WHERE ${matterDerivedRecordDrawsOn(record, matter)} AND ${matterDerivedRecordHeld(record)}`,
        ),
        sql` UNION ALL `,
      )}) AS records)`,
    ],
    sql`, `,
  );

/**
 * Delete every derived record that draws on a matter being deleted, except
 * those a legal hold on another matter retains. When some remain, the matter
 * is recorded for `matterDeletionFinish`, so they go once the hold is
 * released. The caller holds the organization's hold fence and audits the
 * matter's deletion.
 */
export const matterDerivedRecordsDeletion = (matter: DeletedMatter): SQL =>
  sql`WITH ${deletionTerms(matter)} INSERT INTO ${matterDeletionRemainders} (workspace_id, organization_id) SELECT ${matter.workspaceId}::uuid, ${matter.organizationId} FROM kept WHERE kept.records`;

/**
 * The chats whose retained compactions draw on the matter. Such a compaction
 * is evidence, no longer the chat's working summary: the chat must not replay
 * what it says about the deleted matter.
 */
export const threadsCompactedFrom = (matter: DeletedMatter): SQL =>
  sql`SELECT ${chatThreadCompactions.threadId} FROM ${chatThreadCompactions} WHERE ${matterDerivedRecordDrawsOn(MATTER_DERIVED_RECORDS.chatThreadCompactions, matter)}`;

/**
 * Finish the deletion of one matter whose derived records a hold retained:
 * delete those no hold retains any more, and forget the matter once none is
 * left, or note that it was checked. While a hold of the organization was
 * released only lately, nothing goes. The caller has the organization's hold
 * fence.
 */
export const matterDeletionFinish = (matter: DeletedMatter): SQL => {
  const ofMatter = sql`${matterDeletionRemainders.workspaceId} = ${matter.workspaceId}`;
  const deleted = sql.join(
    DERIVED_RECORDS.map(
      (_, index) => sql`(SELECT count(*) FROM ${deletedName(index)})`,
    ),
    sql` + `,
  );
  const settled = sql`(SELECT NOT lately FROM grace)`;
  return sql`WITH grace AS MATERIALIZED (SELECT ${holdReleasedWithinGrace(matter.organizationId)} AS lately),
    ${deletionTerms(matter, settled)},
    finished AS (DELETE FROM ${matterDeletionRemainders} USING kept WHERE ${ofMatter} AND NOT kept.records AND ${settled} RETURNING 1),
    checked AS (UPDATE ${matterDeletionRemainders} SET checked_at = now() FROM kept WHERE ${ofMatter} AND (kept.records OR NOT ${settled}) RETURNING 1)
    SELECT (${deleted})::int AS deleted, EXISTS (SELECT 1 FROM finished) AS finished`;
};

const finishRowSchema = v.object({
  deleted: v.number(),
  finished: v.boolean(),
});

export const readMatterDeletionFinish = (result: unknown) => {
  const parsed = v.safeParse(finishRowSchema, executedRows(result).at(0));
  return parsed.success
    ? parsed.output
    : panic("The matter deletion finish returned an unexpected row");
};
