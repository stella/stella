import { panic, Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import { styleSets } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { lockStyleSetForEdit } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { writeScannedObject } from "@/api/lib/file-scan/stored-object";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { CheckedFileWrite } from "@/api/lib/files/organization-file-usage";
import { completeHandlerReceipt } from "@/api/lib/idempotency/request-receipts";
import type { HandlerRequestReceipt } from "@/api/lib/idempotency/request-receipts";
import { libraryEdit } from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { assertUnchangedSince } from "@/api/lib/optimistic-concurrency";
import {
  enqueueStyleSetPackageCleanup,
  eraseStyleSetPackage,
  STYLE_SET_PACKAGE_ABANDON_DELAY_MS,
} from "@/api/lib/style-set-package-cleanup-queue";
import {
  buildStyleSetKey,
  STYLE_SET_DOWNLOAD_TTL_SECONDS,
  styleSetColumns,
  styleSetExportFileName,
} from "@/api/lib/style-sets";

type CreateStoredStyleSetOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  name: string;
  /** The package, scanned (see `scanStyleSetPackage`). */
  file: ScannedFile;
  recordAuditEvent: AuditRecorder;
  requestReceipt: HandlerRequestReceipt | undefined;
  enqueueCleanup?: typeof enqueueStyleSetPackageCleanup | undefined;
};

/**
 * Claim the cleanup of a package before it is written.
 *
 * The object and the row that names it cannot commit together. Whatever runs
 * last can be lost to a crash, so the only ordering with no orphan in it is
 * to make the storage write the *second* step: the queued job outlives this
 * process, and its worker deletes the object only if no row ended up naming
 * it. A cleanup that cannot be claimed fails the request before anything is
 * written, which leaves nothing behind either.
 *
 * The job alone collects the package of a save that did not answer: such a
 * request cannot tell a refused row from a stored one.
 */
const claimPackageCleanup = async (
  s3Key: string,
  styleSetId: SafeId<"styleSet">,
  enqueueCleanup: typeof enqueueStyleSetPackageCleanup = enqueueStyleSetPackageCleanup,
) =>
  await Result.tryPromise({
    try: async () =>
      await enqueueCleanup({
        s3Key,
        styleSetId,
        delayMs: STYLE_SET_PACKAGE_ABANDON_DELAY_MS,
      }),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Could not prepare the style set package cleanup.",
        cause,
      }),
  });

/**
 * Delete a package whose row the database answered it did not store. Only for
 * an answered refusal; a failure costs a delay, since the claimed job remains.
 */
const discardRefusedPackage = async (s3Key: string) => {
  const discarded = Result.flatten(
    await Result.tryPromise({
      try: async () => await eraseStyleSetPackage(s3Key),
      catch: (cause) =>
        new HandlerError({
          status: 500,
          message: "Could not clean up the refused style set package.",
          cause,
        }),
    }),
  );
  if (Result.isError(discarded)) {
    captureError(
      discarded.error,
      handlerErrorContext("stylesets.discardRefusedPackage.discarded_error"),
    );
  }
};

export const createStoredStyleSet = async ({
  safeDb,
  organizationId,
  userId,
  name,
  file,
  recordAuditEvent,
  requestReceipt,
  enqueueCleanup,
}: CreateStoredStyleSetOptions) =>
  await Result.gen(async function* () {
    const styleSetId = createSafeId<"styleSet">();
    const s3Key = buildStyleSetKey({ organizationId, styleSetId });

    yield* Result.await(claimPackageCleanup(s3Key, styleSetId, enqueueCleanup));
    const writePackage = async ({
      content,
      objectKey,
    }: CheckedFileWrite<ScannedFile>) =>
      await writeScannedObject(
        { file: content, key: objectKey },
        { type: "style-set-cleanup", styleSetId },
      );
    const { object: stored } = yield* Result.await(
      writeOrganizationFile({
        organizationId,
        objectKey: s3Key,
        sizeBytes: file.bytes.byteLength,
        content: file,
        write: writePackage,
      }),
    );

    const inserted = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${organizationId}))`,
        );
        const count = await tx.$count(
          styleSets,
          and(
            eq(styleSets.organizationId, organizationId),
            isNull(styleSets.deletedAt),
          ),
        );
        if (count >= LIMITS.styleSetsCount) {
          return Result.ok(null);
        }

        const [row] = await tx
          .insert(styleSets)
          .values({
            id: styleSetId,
            organizationId,
            name,
            fileName: styleSetExportFileName(name),
            s3Key: stored.key,
            scanState: stored.scanState,
            sizeBytes: file.bytes.byteLength,
            createdBy: userId,
            updatedBy: userId,
          })
          .returning(styleSetColumns);

        if (!row) {
          return panic("Style set insert returned no row");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
          resourceId: row.id,
          workspaceId: null,
          changes: {
            created: {
              old: null,
              new: { name: row.name, sizeBytes: row.sizeBytes },
            },
          },
        });

        const created = {
          id: row.id,
          name: row.name,
          updatedAt: row.updatedAt,
        };
        const completed = await completeHandlerReceipt(tx, {
          requestReceipt,
          body: created,
        });
        return completed.map(() => created);
      }),
    );

    if (!inserted) {
      await discardRefusedPackage(s3Key);
      return Result.err(
        new HandlerError({ status: 400, message: "Style set limit reached" }),
      );
    }

    return Result.ok(inserted);
  });

type ReplacementName =
  { type: "preserve" } | { type: "replace"; value: string };

type ReplaceStoredStyleSetOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  styleSetId: SafeId<"styleSet">;
  replacementName: ReplacementName;
  /** The replacement package, scanned (see `scanStyleSetPackage`). */
  file: ScannedFile;
  /** `updatedAt` of the style set the replacement was made from. */
  expectedUpdatedAt: string;
  /** The person replacing it, recorded as its last editor. */
  editorId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  enqueueCleanup?: typeof enqueueStyleSetPackageCleanup | undefined;
};

type CheckReplaceableOptions = Pick<
  ReplaceStoredStyleSetOptions,
  "safeDb" | "organizationId" | "styleSetId" | "expectedUpdatedAt"
> & { enqueueCleanup: typeof enqueueStyleSetPackageCleanup };

/**
 * Refuses a replacement before its package is stored; the locked read of the
 * write decides.
 */
const checkReplaceable = async ({
  safeDb,
  organizationId,
  styleSetId,
  expectedUpdatedAt,
  enqueueCleanup,
}: CheckReplaceableOptions) =>
  await Result.gen(async function* () {
    const existing = yield* Result.await(
      safeDb(async (tx) => {
        const [styleSet] = await tx
          .select({
            cleanupS3Key: styleSets.cleanupS3Key,
            updatedAt: styleSets.updatedAt,
          })
          .from(styleSets)
          .where(
            and(
              eq(styleSets.id, styleSetId),
              eq(styleSets.organizationId, organizationId),
              isNull(styleSets.deletedAt),
            ),
          )
          .limit(1);
        return styleSet;
      }),
    );
    if (!existing) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "style_set_not_found",
          message: "Style set not found",
        }),
      );
    }

    const outdated = assertUnchangedSince({
      storedUpdatedAt: existing.updatedAt,
      expectedUpdatedAt,
      resource: "Style set",
    });
    if (outdated) {
      return Result.err(outdated);
    }

    if (existing.cleanupS3Key) {
      const cleanupS3Key = existing.cleanupS3Key;
      yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await enqueueCleanup({
              s3Key: cleanupS3Key,
              styleSetId,
              delayMs: Math.max(
                0,
                existing.updatedAt.getTime() +
                  STYLE_SET_DOWNLOAD_TTL_SECONDS * 1000 -
                  Temporal.Now.instant().epochMilliseconds,
              ),
            }),
          catch: (cause) =>
            new HandlerError({
              status: 500,
              message: "Could not schedule the previous style set cleanup.",
              cause,
            }),
        }),
      );
      return Result.err(
        new HandlerError({
          status: 409,
          code: "style_set_cleanup_pending",
          message: "Previous style set cleanup is still pending",
        }),
      );
    }
    return Result.ok();
  });

export const replaceStoredStyleSet = async ({
  safeDb,
  organizationId,
  styleSetId,
  replacementName,
  file,
  expectedUpdatedAt,
  editorId,
  recordAuditEvent,
  enqueueCleanup = enqueueStyleSetPackageCleanup,
}: ReplaceStoredStyleSetOptions) =>
  await Result.gen(async function* () {
    yield* Result.await(
      checkReplaceable({
        safeDb,
        organizationId,
        styleSetId,
        expectedUpdatedAt,
        enqueueCleanup,
      }),
    );

    const s3Key = buildStyleSetKey({ organizationId, styleSetId });
    yield* Result.await(claimPackageCleanup(s3Key, styleSetId, enqueueCleanup));
    const writePackage = async ({
      content,
      objectKey,
    }: CheckedFileWrite<ScannedFile>) =>
      await writeScannedObject(
        { file: content, key: objectKey },
        { type: "style-set-cleanup", styleSetId },
      );
    const { object: stored } = yield* Result.await(
      writeOrganizationFile({
        organizationId,
        objectKey: s3Key,
        sizeBytes: file.bytes.byteLength,
        content: file,
        write: writePackage,
      }),
    );

    const replaced = yield* Result.await(
      safeDb(async (tx) => {
        await lockStyleSetForEdit(tx, styleSetId);
        const [locked] = await tx
          .select({
            name: styleSets.name,
            s3Key: styleSets.s3Key,
            cleanupS3Key: styleSets.cleanupS3Key,
            sizeBytes: styleSets.sizeBytes,
            updatedAt: styleSets.updatedAt,
          })
          .from(styleSets)
          .where(
            and(
              eq(styleSets.id, styleSetId),
              eq(styleSets.organizationId, organizationId),
              isNull(styleSets.deletedAt),
            ),
          )
          .limit(1);
        if (!locked) {
          return null;
        }
        const conflict = assertUnchangedSince({
          storedUpdatedAt: locked.updatedAt,
          expectedUpdatedAt,
          resource: "Style set",
        });
        if (conflict) {
          return { type: "version-conflict" as const, error: conflict };
        }
        if (locked.cleanupS3Key) {
          return { type: "cleanup-pending" as const };
        }

        const replacementValues =
          replacementName.type === "replace"
            ? {
                name: replacementName.value,
                fileName: styleSetExportFileName(replacementName.value),
              }
            : {};

        const [row] = await tx
          .update(styleSets)
          .set({
            ...replacementValues,
            s3Key: stored.key,
            scanState: stored.scanState,
            cleanupS3Key: locked.s3Key,
            sizeBytes: file.bytes.byteLength,
            ...libraryEdit(editorId),
          })
          .where(
            and(
              eq(styleSets.id, styleSetId),
              eq(styleSets.organizationId, organizationId),
              isNull(styleSets.deletedAt),
            ),
          )
          .returning(styleSetColumns);

        if (row) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
            resourceId: row.id,
            workspaceId: null,
            changes: {
              ...(replacementName.type === "replace" && {
                name: { old: locked.name, new: row.name },
              }),
              sizeBytes: { old: locked.sizeBytes, new: row.sizeBytes },
            },
          });
        }

        return row
          ? { type: "replaced" as const, row, oldS3Key: locked.s3Key }
          : null;
      }),
    );

    if (replaced?.type !== "replaced") {
      await discardRefusedPackage(s3Key);
    }
    if (!replaced) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "style_set_not_found",
          message: "Style set not found",
        }),
      );
    }
    if (replaced.type === "cleanup-pending") {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "style_set_cleanup_pending",
          message: "Previous style set cleanup is still pending",
        }),
      );
    }
    if (replaced.type === "version-conflict") {
      return Result.err(replaced.error);
    }

    const cleanupResult = await Result.tryPromise({
      try: async () =>
        await enqueueCleanup({
          s3Key: replaced.oldS3Key,
          styleSetId,
        }),
      catch: (cause) =>
        new HandlerError({
          status: 500,
          message: "Could not schedule previous style set cleanup.",
          cause,
        }),
    });
    if (Result.isError(cleanupResult)) {
      captureError(
        cleanupResult.error,
        handlerErrorContext(
          "stylesets.replaceStoredStyleSet.cleanupResult_error",
        ),
      );
    }
    return Result.ok(replaced.row);
  });
