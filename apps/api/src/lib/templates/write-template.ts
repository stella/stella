import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { TemplateManifest } from "@stll/docx-engine/types";

import { abortableTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import {
  templateDeletionCleanupRequests,
  templates,
  templateVersions,
} from "@/api/db/schema";
import type { SafeHandlerGenerator } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockObjectCleanupIntentsForWriter,
  lockOrganizationObjectIntentsForWriter,
  reserveObjectCleanupIntentsForKey,
  retirePublishedObjectCleanupIntentsInTransaction,
  settleObjectCleanupIntentsAfterWriterInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { lockTemplateForMetadataEdit } from "@/api/lib/db/aggregate-lock";
import { deriveManifestFromDocx } from "@/api/lib/docx/derived-manifest";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { writeScannedObject } from "@/api/lib/file-scan/stored-object";
import type { ScannedObject } from "@/api/lib/file-scan/stored-object";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { CheckedFileWrite } from "@/api/lib/files/organization-file-usage";
import { libraryEdit } from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import {
  VERSION_CONFLICT_ERROR_CODE,
  versionConflictMessage,
} from "@/api/lib/optimistic-concurrency";
import {
  S3_OBJECT_WRITE_CERTAINTY,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import { buildTemplateWriteS3Key } from "@/api/lib/templates/storage-keys";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const MAX_WRITE_ATTEMPTS = 3;

type TemplateWriteSnapshot = Pick<
  typeof templates.$inferSelect,
  "s3Key" | "scanState" | "currentVersion"
>;

export type TemplateMetadataUpdate = Partial<
  Pick<
    typeof templates.$inferInsert,
    "name" | "categoryId" | "tags" | "whenToUse" | "whenNotToUse" | "languages"
  >
>;

type TemplateWriteResult = {
  row: Pick<
    typeof templates.$inferSelect,
    "id" | "name" | "fieldCount" | "updatedAt"
  >;
  manifest: TemplateManifest;
};

type WriteStoredTemplateOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  mode:
    | { type: "new-version"; expectedUpdatedAt: string }
    | { type: "current-version" };
  /** The person making the change: the template's last editor, and the
   *  author of the version a new-version write records. */
  editorId: SafeId<"user">;
  metadata?: TemplateMetadataUpdate;
  /** The document to publish, scanned. Only the file: the manifest this write
   *  records is derived from it here, so no caller can store a field list that
   *  disagrees with the document it stored beside it. */
  prepare: (
    snapshot: TemplateWriteSnapshot,
  ) =>
    | Result<{ file: ScannedFile }, HandlerError>
    | Promise<Result<{ file: ScannedFile }, HandlerError>>;
  recordAuditEvent: AuditRecorder;
  writeObject?: typeof writeS3ObjectWithRetry;
};

type TemplateWriteAttempt =
  ({ type: "published" } & TemplateWriteResult) | { type: "retry" };

// One optimistic attempt owns exactly one prepared candidate and intent.
const writeTemplateAttempt = async function* ({
  safeDb,
  organizationId,
  templateId,
  mode,
  editorId,
  metadata,
  prepare,
  recordAuditEvent,
  writeObject = writeS3ObjectWithRetry,
}: WriteStoredTemplateOptions): SafeHandlerGenerator<TemplateWriteAttempt> {
  const readSnapshot = async () =>
    await safeDb(
      async (tx) =>
        await tx.query.templates.findFirst({
          where: {
            id: { eq: templateId },
            organizationId: { eq: organizationId },
          },
          columns: {
            s3Key: true,
            scanState: true,
            currentVersion: true,
            updatedAt: true,
          },
        }),
    );

  const snapshot = yield* Result.await(readSnapshot());
  if (!snapshot) {
    return Result.err(
      new HandlerError({ status: 404, message: "Template not found" }),
    );
  }

  if (mode.type === "new-version") {
    const conflict = enforceWritePrecondition({
      type: "updatedAt",
      field: "expectedUpdatedAt",
      resource: "Template",
      expectedUpdatedAt: mode.expectedUpdatedAt,
      storedUpdatedAt: snapshot.updatedAt,
      recovery: "editor",
    });
    if (conflict) {
      return Result.err(conflict);
    }
  }

  const prepared = (
    await Result.tryPromise(async () => await prepare(snapshot))
  ).andThen((result) => result);
  if (Result.isError(prepared)) {
    // A concurrent configuration may reclaim the body we were reading.
    // Retry only when its pointer really changed; otherwise preserve the error.
    const latest = yield* Result.await(readSnapshot());
    if (
      latest &&
      (latest.s3Key !== snapshot.s3Key ||
        latest.currentVersion !== snapshot.currentVersion)
    ) {
      return Result.ok({ type: "retry" });
    }
    return Result.err(prepared.error);
  }
  const { file } = prepared.value;
  // The manifest is what this file declares, read here rather than taken from
  // the caller: `templates.manifest` is a cache of the stored document, and a
  // cache a caller can fill by hand is a second source of truth.
  const manifest = await deriveManifestFromDocx(file);
  const s3Key = buildTemplateWriteS3Key({
    organizationId,
    templateId,
    writeId: createSafeId<"templateVersion">(),
  });
  const reservation = await reserveObjectCleanupIntentsForKey({
    objectKey: s3Key,
    organizationId,
    safeDb,
    workspaceIds: [],
  });
  if (Result.isError(reservation)) {
    // The reservation policy requires a live template. Deletion can win after
    // preparation but before this insert; preserve the endpoint's 404 contract.
    const latest = yield* Result.await(readSnapshot());
    if (!latest) {
      return Result.err(
        new HandlerError({ status: 404, message: "Template not found" }),
      );
    }
    return Result.err(reservation.error);
  }
  const intentIds = reservation.value;
  // On any uncertain upload or transaction failure, leave the durable intent
  // alone. A lost COMMIT acknowledgement must never delete published bytes.
  const writeCandidate = async ({
    content,
    objectKey,
  }: CheckedFileWrite<ScannedFile>) =>
    await writeScannedObject(
      { file: content, key: objectKey, write: writeObject },
      { type: "cleanup-intent", intent: intentIds },
    );
  const { certainty, object: stored } = yield* Result.await(
    writeOrganizationFile({
      organizationId,
      objectKey: s3Key,
      sizeBytes: file.bytes.byteLength,
      content: file,
      write: writeCandidate,
    }),
  );
  switch (certainty) {
    case S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN:
      // An earlier timed-out PUT may still land after this version is later
      // replaced and erased. Never publish that key: keep its quarantine
      // intent so recovery can delete late writes, even after this request.
      return Result.err(
        new HandlerError({
          status: 503,
          code: "internal_error",
          message:
            "Template storage write could not be confirmed. Retry the operation.",
        }),
      );
    case S3_OBJECT_WRITE_CERTAINTY.CONFIRMED:
      break;
    default:
      certainty satisfies never;
      return panic(
        `Unhandled template storage certainty: ${String(certainty)}`,
      );
  }
  const outcome = yield* Result.await(
    abortableTx(safeDb, async (tx) => {
      await lockOrganizationObjectIntentsForWriter(tx, organizationId);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${templateId}))`,
      );
      await lockObjectCleanupIntentsForWriter(tx, intentIds);
      const publication = await lockTemplateForMetadataEdit(tx, {
        organizationId,
        templateId,
      });
      const locked = publication.rows.at(0);
      const conflict =
        locked && mode.type === "new-version"
          ? enforceWritePrecondition({
              type: "updatedAt",
              field: "expectedUpdatedAt",
              resource: "Template",
              expectedUpdatedAt: mode.expectedUpdatedAt,
              storedUpdatedAt: locked.updatedAt,
              recovery: "editor",
            })
          : null;
      if (
        conflict ||
        !locked ||
        locked.s3Key !== snapshot.s3Key ||
        locked.currentVersion !== snapshot.currentVersion
      ) {
        await settleObjectCleanupIntentsAfterWriterInTransaction({
          intentIds,
          tx,
          objectState: "cleanup-required",
        });
        if (conflict) {
          return { type: "conflict" as const, conflict };
        }
        return { type: "retry" as const };
      }

      let version: number;
      switch (mode.type) {
        case "new-version": {
          const count = await tx.$count(
            templateVersions,
            and(
              eq(templateVersions.organizationId, organizationId),
              eq(templateVersions.templateId, templateId),
            ),
          );
          if (count >= LIMITS.templateVersionsPerTemplate) {
            // No mutation precedes this rejection; the candidate stays owned
            // by its cleanup intent without aborting a partially written row.
            return { type: "version-limit" as const };
          }
          version = locked.currentVersion + 1;
          break;
        }
        case "current-version":
          version = locked.currentVersion;
          break;
        default: {
          mode satisfies never;
          return panic(`Unhandled template write mode: ${String(mode)}`);
        }
      }

      const rows = await tx
        .update(templates)
        .set({
          ...metadata,
          manifest,
          fieldCount: manifest.fields.length,
          sizeBytes: file.bytes.byteLength,
          s3Key: stored.key,
          scanState: stored.scanState,
          currentVersion: version,
          ...libraryEdit(editorId),
        })
        .where(publication.where())
        .returning({
          id: templates.id,
          name: templates.name,
          fieldCount: templates.fieldCount,
          updatedAt: templates.updatedAt,
        });
      const row =
        rows.at(0) ?? panic("Locked template publication returned no row");

      switch (mode.type) {
        case "new-version":
          await tx.insert(templateVersions).values({
            id: createSafeId<"templateVersion">(),
            organizationId,
            templateId,
            version,
            s3Key: stored.key,
            scanState: stored.scanState,
            manifest,
            fieldCount: manifest.fields.length,
            createdBy: editorId,
          });
          break;
        case "current-version": {
          const versions = await tx
            .update(templateVersions)
            .set({
              s3Key: stored.key,
              scanState: stored.scanState,
              manifest,
              fieldCount: manifest.fields.length,
            })
            .where(
              and(
                eq(templateVersions.organizationId, organizationId),
                eq(templateVersions.templateId, templateId),
                eq(templateVersions.version, version),
                eq(templateVersions.s3Key, snapshot.s3Key),
              ),
            )
            .returning({ id: templateVersions.id });
          if (versions.length !== 1) {
            panic(
              "Template current version does not match its publication snapshot",
            );
          }
          // Older persisted keys may be shared. Reclaim only when history no
          // longer references this exact key, under the same deletion fence.
          const references = await tx.$count(
            templateVersions,
            and(
              eq(templateVersions.organizationId, organizationId),
              eq(templateVersions.templateId, templateId),
              eq(templateVersions.s3Key, snapshot.s3Key),
            ),
          );
          if (references === 0) {
            await tx.insert(templateDeletionCleanupRequests).values({
              id: createSafeId<"templateDeletionCleanupRequest">(),
              organizationId,
              s3Keys: [snapshot.s3Key],
            });
          }
          break;
        }
        default: {
          mode satisfies never;
          return panic(`Unhandled template write mode: ${String(mode)}`);
        }
      }
      const changes: Record<string, { old: unknown; new: unknown }> = {
        s3Key: { old: locked.s3Key, new: s3Key },
        fieldCount: { old: null, new: manifest.fields.length },
        ...(mode.type === "new-version"
          ? { currentVersion: { old: locked.currentVersion, new: version } }
          : {}),
        ...Object.fromEntries(
          Object.entries(metadata ?? {}).map(([key, value]) => [
            key,
            { old: null, new: value },
          ]),
        ),
      };
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
        resourceId: templateId,
        workspaceId: null,
        changes,
      });
      await retirePublishedObjectCleanupIntentsInTransaction({
        intentIds,
        tx,
      });
      return { type: "published" as const, row };
    }),
  );
  switch (outcome.type) {
    case "conflict":
      return Result.err(outcome.conflict);
    case "published":
      return Result.ok({ type: "published", row: outcome.row, manifest });
    case "retry":
      return Result.ok({ type: "retry" });
    case "version-limit":
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Version limit reached for this template",
        }),
      );
    default:
      outcome satisfies never;
      return panic(
        `Unhandled template publication outcome: ${String(outcome)}`,
      );
  }
};

/** Prepare and upload without a transaction, then publish against the exact
 * snapshot transformed. Competing attempts never share storage keys.
 * @yields Typed preparation, storage, or database failures.
 */
export const writeStoredTemplate = async function* (
  options: WriteStoredTemplateOptions,
): SafeHandlerGenerator<TemplateWriteResult> {
  // Retry the whole state transition, not individual database statements:
  // every conflict needs fresh input bytes and its own cleanup ownership.
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const outcome = yield* Result.await(
      Result.gen(() => writeTemplateAttempt(options)),
    );
    if (outcome.type === "published") {
      return Result.ok({ row: outcome.row, manifest: outcome.manifest });
    }
    // A replacement carries the editor's bytes. Only a transformation
    // prepared from the live snapshot can be replayed over a moved pointer.
    if (options.mode.type === "new-version") {
      return Result.err(
        new HandlerError({
          status: 409,
          code: VERSION_CONFLICT_ERROR_CODE,
          message: versionConflictMessage({
            resource: "Template",
            recovery: "editor",
          }),
        }),
      );
    }
  }
  return Result.err(
    new HandlerError({
      status: 409,
      message: "Template changed during this write. Retry the operation.",
    }),
  );
};

type RecordTemplateFileScannedOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  object: ScannedObject;
};

/**
 * Records that a stored file passed the scan on read, on every template and
 * version row that names it. The bytes and the publication pointer stay as
 * they are, so none of the publication coordination above applies.
 */
export const recordTemplateFileScanned = async ({
  safeDb,
  organizationId,
  object,
}: RecordTemplateFileScannedOptions): Promise<Result<void, SafeDbError>> =>
  await safeDb(async (tx) => {
    // audit: skip — records the scan verdict for bytes already stored; the template's content and metadata do not change
    // last-editor: none - the scan verdict for stored bytes, not a change anyone made
    await tx
      .update(templates)
      .set({ scanState: object.scanState })
      .where(
        and(
          eq(templates.organizationId, organizationId),
          eq(templates.s3Key, object.key),
          eq(templates.scanState, "unscanned"),
        ),
      );
    await tx
      .update(templateVersions)
      .set({ scanState: object.scanState })
      .where(
        and(
          eq(templateVersions.organizationId, organizationId),
          eq(templateVersions.s3Key, object.key),
          eq(templateVersions.scanState, "unscanned"),
        ),
      );
  });
