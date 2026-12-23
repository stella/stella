import { panic, Result } from "better-result";
import { and, asc, inArray, lte, sql } from "drizzle-orm";

import { mapWithConcurrency } from "@stll/concurrency";

import { contactExtractionUploads } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { errorTag } from "@/api/lib/errors/error-tag";
import { brandPersistedContactExtractionUploadId } from "@/api/lib/safe-id-boundaries";
import { walkDueRows } from "@/api/lib/scheduler/due-row-walk";
import {
  schedulerFailureCause,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { contactExtractionUploadKey } from "@/api/lib/uploads/contact-extraction-upload";
import { deleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";
import type { DeleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";

export const SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK =
  "contacts.sweepExtractionUploads" as const;

/**
 * How long past its expiry an upload is left alone. A PUT that started just
 * before the expiry has landed by then, and an extraction that claimed the
 * upload before it expired has long given its lease up.
 */
export const CONTACT_EXTRACTION_UPLOAD_GRACE_MS = 15 * 60 * 1000;
export const CONTACT_EXTRACTION_SWEEP_PAGE_SIZE = 50;
const SWEEP_PAGES = 20;
const SWEEP_MAX_DURATION_MS = 60_000;
const DELETE_CONCURRENCY = 10;

const expiryCursor = createTimestampIdCursorCodec({
  column: contactExtractionUploads.expiresAt,
  brandId: brandPersistedContactExtractionUploadId,
});

const expiredBy = (cutoff: string) =>
  lte(contactExtractionUploads.expiresAt, sql`${cutoff}::timestamptz`);

type ExpiredPageOptions = { after: string | null; cutoff: string };

const readExpiredPage = async (
  db: SchedulerDb,
  { after, cutoff }: ExpiredPageOptions,
) => {
  const cursor =
    after === null
      ? null
      : (expiryCursor.decode(after) ??
        panic("The contact extraction sweep cursor is invalid"));
  return await withAggregateTransaction(
    db,
    async (tx) =>
      await readCursorPage(
        tx
          .select({
            id: contactExtractionUploads.id,
            organizationId: contactExtractionUploads.organizationId,
            expiresAt: expiryCursor.cursorValue.as("expires_at_cursor"),
          })
          .from(contactExtractionUploads)
          .where(
            and(
              expiredBy(cutoff),
              cursor === null
                ? undefined
                : expiryCursor.keysetAfter({
                    cursor,
                    idColumn: contactExtractionUploads.id,
                    direction: "ascending",
                  }),
            ),
          )
          .orderBy(
            asc(contactExtractionUploads.expiresAt),
            asc(contactExtractionUploads.id),
          ),
        {
          limit: CONTACT_EXTRACTION_SWEEP_PAGE_SIZE,
          cursorForItem: ({ expiresAt, id }) =>
            expiryCursor.encode(expiresAt, id),
        },
      ),
  );
};

type SweepDependencies = {
  deleteObject?: DeleteStagedObject;
  now?: () => number;
};

/**
 * Delete uploads for contact extraction once they have expired, used or not:
 * the object first, then its row. An upload that cannot be deleted keeps its
 * row and is tried again once per lap over the expired uploads, so any number
 * of them never keeps the uploads behind them. The query leaves holds out: a
 * hold covers a matter or a document, and these keys name neither. The check
 * at the deletion still has the last word.
 */
export const createSweepContactExtractionUploadsTask =
  ({
    deleteObject,
    now = () => performance.now(),
  }: SweepDependencies = {}): SchedulerTask =>
  async (context) => {
    const { db, dueAt, logger, runId, signal } = context;
    const cutoff = new Date(
      dueAt.toDate().getTime() - CONTACT_EXTRACTION_UPLOAD_GRACE_MS,
    ).toISOString();
    const deadline = now() + SWEEP_MAX_DURATION_MS;
    const counts = { swept: 0, held: 0 };
    const failures: Error[] = [];
    const end = await walkDueRows({
      context,
      readPage: async (after) => await readExpiredPage(db, { after, cutoff }),
      maxPages: SWEEP_PAGES,
      isOverdue: () => now() >= deadline,
      work: async (uploads) => {
        const deletions = await mapWithConcurrency({
          items: uploads,
          limit: DELETE_CONCURRENCY,
          operation: async (upload) => ({
            id: upload.id,
            deletion: await deleteStagedObject({
              deleteObject,
              key: contactExtractionUploadKey({
                organizationId: upload.organizationId,
                uploadId: upload.id,
              }),
              signal,
            }),
          }),
        });
        const cleared: SafeId<"contactExtractionUpload">[] = [];
        for (const { id, deletion } of deletions) {
          if (Result.isOk(deletion)) {
            cleared.push(id);
            continue;
          }
          if (LegalHoldActiveError.is(deletion.error)) {
            counts.held += 1;
            continue;
          }
          failures.push(schedulerFailureCause(deletion.error));
          logger.warn("contact_extraction.sweep_delete_failed", {
            "contactExtractionUpload.id": id,
            "error.type": errorTag(deletion.error),
          });
        }
        if (cleared.length > 0) {
          counts.swept += await withAggregateTransaction(db, async (tx) => {
            const removed = await tx
              .delete(contactExtractionUploads)
              .where(
                and(
                  inArray(contactExtractionUploads.id, cleared),
                  expiredBy(cutoff),
                ),
              )
              .returning({ id: contactExtractionUploads.id });
            await recordSystemAudit(
              tx,
              "system:contact-extraction-upload-sweep",
              { subject: runId, counts: { sweptUploads: removed.length } },
            );
            return removed.length;
          });
        }
      },
    });

    logger.info("scheduler.contact_extraction_uploads_swept", {
      "contactExtractionUploads.swept": counts.swept,
      "contactExtractionUploads.held": counts.held,
      "contactExtractionUploads.failed": failures.length,
      "contactExtractionUploads.end": end,
    });
    const firstFailure = failures.at(0);
    return firstFailure === undefined
      ? Result.ok(undefined)
      : Result.err(
          new SchedulerTaskFailure({
            cause: firstFailure,
            message: "Expired contact extraction uploads could not be deleted",
          }),
        );
  };

export const sweepContactExtractionUploads =
  createSweepContactExtractionUploadsTask();
