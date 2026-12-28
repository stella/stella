import { Result } from "better-result";
import { and, eq, inArray, ne, sql } from "drizzle-orm";

import { pendingUploads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { retireOwedObjectDeletionsInTransaction } from "@/api/lib/buffer-intent-reconciliation";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { insertOwedObjectDeletion } from "@/api/lib/files/object-cleanup-intent-fence";
import { defineOwedWork, oweWorkOfRows } from "@/api/lib/idempotency/owed-work";
import type { OwedWorkPayload } from "@/api/lib/idempotency/owed-work";
import { keepStagedS3Object } from "@/api/lib/s3";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { tmpUploadKey } from "@/api/lib/uploads/runtime";
import type { TmpUploadKeyProps } from "@/api/lib/uploads/runtime";
import {
  lockLegalHoldOrganization,
  pendingUploadHeld,
} from "@/api/lib/workspaces/legal-holds/holds";

const KEEP_TIMEOUT_MS = 30 * 1000;

/**
 * How long after an upload's deadline its file can still arrive. The deadline
 * covers the longest PUT our clients make; storage itself only checks the URL
 * when a PUT starts and limits no PUT's length, so another client may take
 * longer. Six hours is far beyond any transfer of the largest document, and
 * leaves more than 17 hours to try again before the first expiry.
 */
const LATE_PUT_MARGIN_HOURS = 6;

/**
 * When the bucket may first expire what an upload staged: a day after the
 * PUT, rounded up to a midnight in UTC, and no PUT precedes its row. A day
 * that ends exactly at midnight is taken as rounded already.
 */
const firstExpiry = sql`(date_trunc('day', ${pendingUploads.createdAt} AT TIME ZONE 'UTC' + interval '1 day' - interval '1 microsecond') + interval '1 day') AT TIME ZONE 'UTC'`;

/** From when on no file arrives for the upload any more. */
const lastArrival = sql`${pendingUploads.expiresAt} + make_interval(hours => ${LATE_PUT_MARGIN_HOURS}::int)`;

type HeldUploads = { organizationId: SafeId<"organization"> } & (
  | {
      workspaceId: SafeId<"workspace">;
      /** The uploads just reserved; every upload of the matter when left out. */
      uploadIds?: readonly SafeId<"pendingUpload">[];
    }
  /** Uploads of any of the organization's matters. */
  | { workspaceId?: never; uploadIds: readonly SafeId<"pendingUpload">[] }
);

/**
 * Owe the keeping of what a hold retains of a matter's staged uploads, in the
 * transaction that places the hold or reserves the upload. Both have the
 * organization's hold fence, so whichever commits second sees the first. The
 * pass over earlier uploads (`BACKFILL_HELD_UPLOADS_TASK`) needs no fence: a
 * hold or upload that commits beside it owes its own work, work owed twice is
 * kept once, and the work reads under the fence whether a hold still keeps
 * the upload.
 *
 * The work is due once no file can arrive any more, at once for an upload past
 * that: a PUT to the signed URL brings the expiring tag back. That is well
 * before the first expiry, which ends the wait; work still unfinished then is
 * reported.
 */
export const oweHeldUploads = async (
  tx: Pick<Transaction, "insert">,
  { organizationId, uploadIds, workspaceId }: HeldUploads,
): Promise<void> => {
  if (uploadIds?.length === 0) {
    return;
  }
  const staged = and(
    eq(pendingUploads.organizationId, organizationId),
    workspaceId === undefined
      ? undefined
      : eq(pendingUploads.workspaceId, workspaceId),
    uploadIds === undefined
      ? undefined
      : inArray(pendingUploads.id, [...uploadIds]),
    ne(pendingUploads.status, "finalized"),
    sql`${firstExpiry} > now()`,
    pendingUploadHeld,
  );
  await oweWorkOfRows(tx, {
    kind: "held_upload",
    rows: sql`SELECT ${pendingUploads.id} AS source_id, ${pendingUploads.organizationId} AS organization_id, jsonb_build_object('uploadId', ${pendingUploads.id}, 'cleanupId', gen_random_uuid()) AS payload, greatest(${lastArrival}, now()) AS run_at, ${firstExpiry} AS keep_until FROM ${pendingUploads} WHERE ${staged}`,
  });
};

type HeldUpload = {
  organizationId: SafeId<"organization">;
  payload: OwedWorkPayload<"held_upload">;
};

/**
 * Whether a hold keeps the upload; the deletion of its object is then owed,
 * which the cleanup carries out once no hold keeps it. It commits before the
 * object leaves the bucket's expiry, so no object is ever left without either.
 */
const oweCleanupOfHeld = async (
  db: SchedulerDb,
  { organizationId, payload: { cleanupId, uploadId } }: HeldUpload,
): Promise<TmpUploadKeyProps | null> =>
  await withAggregateTransaction(db, async (tx) => {
    await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
    const held = await tx
      .select({ workspaceId: pendingUploads.workspaceId })
      .from(pendingUploads)
      .where(
        and(
          eq(pendingUploads.id, uploadId),
          eq(pendingUploads.organizationId, organizationId),
          ne(pendingUploads.status, "finalized"),
          pendingUploadHeld,
        ),
      )
      .limit(1);
    const upload = held.at(0);
    if (upload === undefined) {
      return null;
    }
    const staged = {
      organizationId,
      uploadId,
      workspaceId: upload.workspaceId,
    };
    await insertOwedObjectDeletion(tx, {
      id: cleanupId,
      objectKey: tmpUploadKey(staged),
      organizationId,
      workspaceId: staged.workspaceId,
    });
    return staged;
  });

/**
 * Keep one held upload's object past the bucket's expiry. An upload no hold
 * keeps any more, or that became a document, ends the work. The storage
 * request runs outside the transaction, so no hold waits for it.
 */
export const heldUploadWork = defineOwedWork(
  "held_upload",
  async (owed, db) => {
    const staged = await oweCleanupOfHeld(db, owed);
    if (staged === null) {
      return Result.ok();
    }
    const outcome = await keepStagedS3Object(
      staged,
      AbortSignal.timeout(KEEP_TIMEOUT_MS),
    );
    if (outcome === "absent") {
      // Nobody sent a file, or a release let the cleanup take it.
      await withAggregateTransaction(db, async (tx) => {
        await retireOwedObjectDeletionsInTransaction({
          tx,
          intentIds: [owed.payload.cleanupId],
        });
      });
    }
    return Result.ok();
  },
  { retry: "until-expiry" },
);
