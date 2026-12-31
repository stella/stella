/**
 * Uploads that were open in a held matter before servers owed their keeping
 * (`oweHeldUploads`) get that work, by the same statement, in one pass.
 *
 * The job's first run comes two hours after the first server that knows it
 * registers it, when the servers of the release before have stopped, so what
 * they reserved is covered too. Holds and uploads of later servers owe their
 * own work beside it. Work already owed stays as it is, so a repeated batch
 * adds nothing; the last batch retires the job.
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { legalHolds, pendingUploads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { oweHeldUploads } from "@/api/lib/uploads/held-upload-work";

import {
  createOneShotBackfillTask,
  type OneShotBackfillOptions,
} from "./one-shot-backfill";

export const BACKFILL_HELD_UPLOADS_TASK =
  "uploads.backfillHeldUploads" as const;

/**
 * How long the first run waits; a run held for load is tried again within
 * minutes. Far longer than a rollout, which takes minutes. The bucket expires objects
 * at midnight in UTC, so a release in the two hours before it can lose what
 * would have expired that night.
 */
export const HELD_UPLOAD_BACKFILL_DELAY_MS = 2 * 60 * 60 * 1000;

/** Uploads one batch reads; the runtime may shrink it under load. */
const PAGE_ROWS = 500;

/**
 * Where the walk stands: `<upload>/<organization>` after a full page, and
 * `/<organization>` once that organization is done. An upload id never
 * contains the separator.
 */
const readCursor = (cursor: string) => {
  const separator = cursor.indexOf("/");
  return {
    lastUploadId: cursor.slice(0, separator),
    organizationId: cursor.slice(separator + 1),
  };
};

const oweNextPage = async (
  tx: Transaction,
  { cursor, size }: { cursor: string | null; size: number },
) => {
  const at = cursor === null ? null : readCursor(cursor);
  const underHold = await tx
    .select({ organizationId: legalHolds.organizationId })
    .from(legalHolds)
    .where(
      and(
        isNull(legalHolds.releasedAt),
        at === null
          ? undefined
          : sql`${legalHolds.organizationId} >= ${at.organizationId}`,
        at?.lastUploadId === ""
          ? sql`${legalHolds.organizationId} <> ${at.organizationId}`
          : undefined,
      ),
    )
    .orderBy(asc(legalHolds.organizationId))
    .limit(1);
  const organizationId = underHold.at(0)?.organizationId;
  if (organizationId === undefined) {
    return { cursor: null, done: true, value: 0 };
  }
  const uploads = await tx
    .select({ id: pendingUploads.id })
    .from(pendingUploads)
    .where(
      and(
        eq(pendingUploads.organizationId, organizationId),
        // The bucket has expired whatever an older upload staged.
        sql`${pendingUploads.createdAt} > now() - interval '48 hours'`,
        at !== null &&
          at.lastUploadId !== "" &&
          at.organizationId === organizationId
          ? sql`${pendingUploads.id} > ${at.lastUploadId}::uuid`
          : undefined,
      ),
    )
    .orderBy(asc(pendingUploads.id))
    .limit(size);
  await oweHeldUploads(tx, {
    organizationId,
    uploadIds: uploads.map(({ id }) => id),
  });
  const last = uploads.length === size ? uploads.at(-1)?.id : undefined;
  return {
    cursor: `${last ?? ""}/${organizationId}`,
    done: false,
    value: uploads.length,
  };
};

export const createHeldUploadBackfill = ({
  pageRows = PAGE_ROWS,
  ...options
}: OneShotBackfillOptions): SchedulerTask =>
  createOneShotBackfillTask(
    {
      name: SCHEDULER_BACKFILL_IDS.heldUploads,
      tableName: "pending_uploads",
      pageRows,
      batch: async ({ tx, cursor, size }) =>
        await oweNextPage(tx, { cursor, size }),
      events: {
        held: "scheduler.held_upload_backfill_held",
        leaseLost: "scheduler.held_upload_backfill_lease_lost",
        progress: "scheduler.held_uploads_backfilled",
        failure: "Held upload backfill failed",
      },
      attribute: "heldUploads",
    },
    options,
  );
