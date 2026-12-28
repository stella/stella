import { panic, Result, TaggedError } from "better-result";
import { and, asc, inArray, lte, ne, or, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { fileComparisonUploads } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import type { TimestampIdCursor } from "@/api/lib/db-pagination";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { errorTag } from "@/api/lib/errors/error-tag";
import { logger } from "@/api/lib/observability/logger";
import type { LoggerAttributes } from "@/api/lib/observability/logger";
import type { Page } from "@/api/lib/pagination";
import { brandPersistedFileComparisonUploadId } from "@/api/lib/safe-id-boundaries";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { deleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";
import type { DeleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";

/** Rows one page of the sweep takes, across every organization. */
export const FILE_COMPARISON_SWEEP_LIMIT = 50;

export type FileComparisonSweepSummary = {
  scanned: number;
  sweptUploads: number;
  failed: number;
};

export class FileComparisonSweepError extends TaggedError(
  "FileComparisonSweepError",
)<{
  message: string;
  cause: unknown;
  summary: FileComparisonSweepSummary;
}> {}

type SweepFailureDiagnostic =
  | {
      stage: "object";
      cause: unknown;
      uploadId: SafeId<"fileComparisonUpload">;
    }
  | { stage: "rows"; cause: unknown; failed: number };

const reportSweepFailure = (diagnostic: SweepFailureDiagnostic) => {
  const attributes: LoggerAttributes = {
    "sweep.stage": diagnostic.stage,
    "error.type": errorTag(diagnostic.cause),
  };
  switch (diagnostic.stage) {
    case "object":
      attributes["fileComparisonUpload.id"] = diagnostic.uploadId;
      break;
    case "rows":
      attributes["fileComparisonUploads.failed"] = diagnostic.failed;
      break;
    default:
      diagnostic satisfies never;
      panic("Unhandled comparison sweep failure stage");
  }
  logger.warn("file_comparison.sweep_delete_failed", attributes);
};

export type ExpiredFileComparisonUpload = {
  id: SafeId<"fileComparisonUpload">;
  organizationId: SafeId<"organization">;
};

export const fileComparisonExpiryCursor = createTimestampIdCursorCodec({
  column: fileComparisonUploads.expiresAt,
  brandId: brandPersistedFileComparisonUploadId,
});

const sweepableAt = (cutoff: Date) => {
  const boundary = sql`${cutoff.toISOString()}::timestamptz`;
  return and(
    lte(fileComparisonUploads.expiresAt, boundary),
    or(
      ne(fileComparisonUploads.status, "processing"),
      lte(fileComparisonUploads.claimExpiresAt, boundary),
    ),
  );
};

type ReadExpiredOptions = {
  after: TimestampIdCursor<SafeId<"fileComparisonUpload">> | null;
  cutoff: Date;
  limit?: number;
  safeDb: SafeDb;
};

/** One page of expired uploads, oldest first, after the walk's cursor. */
export const readExpiredFileComparisonUploads = async ({
  after,
  cutoff,
  limit = FILE_COMPARISON_SWEEP_LIMIT,
  safeDb,
}: ReadExpiredOptions): Promise<
  Result<
    Pick<Page<ExpiredFileComparisonUpload>, "items" | "nextCursor">,
    FileComparisonSweepError
  >
> => {
  const expired = await safeDb(
    async (tx) =>
      // due-rows: the scheduler task goes through these pages in laps
      await readCursorPage(
        tx
          .select({
            id: fileComparisonUploads.id,
            organizationId: fileComparisonUploads.organizationId,
            expiresAt:
              fileComparisonExpiryCursor.cursorValue.as("expires_at_cursor"),
          })
          .from(fileComparisonUploads)
          .where(
            and(
              sweepableAt(cutoff),
              after === null
                ? undefined
                : fileComparisonExpiryCursor.keysetAfter({
                    cursor: after,
                    idColumn: fileComparisonUploads.id,
                    direction: "ascending",
                  }),
            ),
          )
          .orderBy(
            asc(fileComparisonUploads.expiresAt),
            asc(fileComparisonUploads.id),
          ),
        {
          limit,
          cursorForItem: ({ expiresAt, id }) =>
            fileComparisonExpiryCursor.encode(expiresAt, id),
        },
      ),
  );
  return expired.mapError(
    (cause) =>
      new FileComparisonSweepError({
        message: "Comparison expiry scan failed",
        cause,
        summary: { scanned: 0, sweptUploads: 0, failed: 0 },
      }),
  );
};

type DeleteExpiredOptions = {
  cutoff: Date;
  deleteObject?: DeleteStagedObject | undefined;
  safeDb: SafeDb;
  signal?: AbortSignal | undefined;
  uploads: readonly ExpiredFileComparisonUpload[];
};

/**
 * Delete what expired: the object first, then the row that names it. The order
 * is the whole design — a row removed before its object leaves bytes nothing
 * can name, while an object removed before its row leaves a row the next lap
 * retries harmlessly, because deleting an absent key succeeds.
 *
 * Rows are read outside the delete so the object-store calls do not run inside
 * a transaction, and both statements are bounded, so a backlog drains over
 * several pages rather than in one long statement.
 */
export const deleteExpiredFileComparisonUploads = async ({
  cutoff,
  deleteObject,
  safeDb,
  signal,
  uploads,
}: DeleteExpiredOptions): Promise<
  Result<FileComparisonSweepSummary, FileComparisonSweepError>
> => {
  const summary = { scanned: uploads.length, sweptUploads: 0, failed: 0 };

  const cleared = await Promise.all(
    uploads.map(async (row) => {
      const key = fileComparisonObjectKey({
        organizationId: row.organizationId,
        uploadId: row.id,
      });
      const deletion = await deleteStagedObject({
        deleteObject,
        key,
        signal,
      });
      if (Result.isError(deletion)) {
        // The row stays, so the next lap retries this key.
        reportSweepFailure({
          stage: "object",
          uploadId: row.id,
          cause: deletion.error,
        });
        return Result.err(deletion.error);
      }
      return Result.ok(row.id);
    }),
  );

  const clearedIds: SafeId<"fileComparisonUpload">[] = [];
  let failure: FileComparisonSweepError | undefined;
  // Promise.all preserves scan order, so the first cause is deterministic.
  for (const deletion of cleared) {
    if (Result.isError(deletion)) {
      summary.failed += 1;
      failure ??= new FileComparisonSweepError({
        message: "Comparison expiry deletion failed",
        cause: deletion.error,
        summary,
      });
      continue;
    }
    clearedIds.push(deletion.value);
  }
  if (clearedIds.length === 0) {
    return failure ? Result.err(failure) : Result.ok(summary);
  }

  // audit: skip — expiry of the caller's own short-lived staging objects, whose
  // reservation and consumption are the audited events.
  const removed = await safeDb(
    async (tx) =>
      await tx
        .delete(fileComparisonUploads)
        .where(
          and(
            inArray(fileComparisonUploads.id, clearedIds),
            sweepableAt(cutoff),
          ),
        )
        .returning({ id: fileComparisonUploads.id }),
  );
  if (Result.isError(removed)) {
    summary.failed += clearedIds.length;
    reportSweepFailure({
      stage: "rows",
      failed: clearedIds.length,
      cause: removed.error,
    });
    failure ??= new FileComparisonSweepError({
      message: "Comparison expiry row removal failed",
      cause: removed.error,
      summary,
    });
  } else {
    summary.sweptUploads = removed.value.length;
  }
  return failure ? Result.err(failure) : Result.ok(summary);
};
