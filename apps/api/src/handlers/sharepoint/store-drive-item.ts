/**
 * The bytes of one SharePoint file, checked and stored like an upload: the
 * same scan, encryption detection and document version owner. The import
 * and the pull of a synced link share it, so both store a file the same way.
 */
import { panic, Result } from "better-result";
import type { InferOk } from "better-result";

import { OCTET_STREAM_MIME_TYPE } from "@stll/api-contract/mime-types";
import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { SharepointSource } from "@/api/handlers/sharepoint/file-links";
import type { SharepointDriveItem } from "@/api/handlers/sharepoint/graph-client";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import type { BufferWriteAuthority } from "@/api/lib/entities/buffer-write-authority";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { EntityVersionTargetErrorCode } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { FileVersionWritePolicy } from "@/api/lib/entity-versions/write-file-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { HandlerErrorCode } from "@/api/lib/errors/tagged-errors";
import {
  FileScanRejectedError,
  scanUpload,
} from "@/api/lib/file-scan/scan-upload";
import {
  detectFileEncryption,
  uploadFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import {
  OrganizationFileUsageError,
  organizationFileUsageHandlerError,
} from "@/api/lib/files/organization-file-usage";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

export const DRIVE_ITEM_REJECTION = {
  rejected: "file_rejected",
  scanFailed: "file_scan_failed",
  unreadable: "file_unreadable",
} as const;

/** Which flow stores a SharePoint file; its telemetry carries the name. */
export const DRIVE_ITEM_SURFACE = {
  import: "import",
  pull: "pull",
} as const;

type DriveItemSurface =
  (typeof DRIVE_ITEM_SURFACE)[keyof typeof DRIVE_ITEM_SURFACE];

const DETECT_ENCRYPTION_OPERATION = {
  import: "sharepointImport.detectEncryption",
  pull: "sharepointPull.detectEncryption",
} as const satisfies Record<DriveItemSurface, string>;

/** Bytes checked like an upload: scanned, then their encryption detected. */
export const inspectDriveItemBytes = async ({
  bytes,
  item,
  surface,
}: {
  bytes: Uint8Array;
  item: SharepointDriveItem;
  surface: DriveItemSurface;
}) => {
  const mimeType = item.mimeType ?? OCTET_STREAM_MIME_TYPE;
  const scanned = await scanUpload({
    bytes,
    ownership: "transfer",
    declaredMimeType: mimeType,
    fileName: item.name,
  });
  if (Result.isError(scanned)) {
    return Result.err(
      FileScanRejectedError.is(scanned.error)
        ? new HandlerError({
            ...scanned.error.rejection,
            status: 422,
            code: DRIVE_ITEM_REJECTION.rejected,
          })
        : new HandlerError({
            status: 422,
            code: DRIVE_ITEM_REJECTION.scanFailed,
            message: "File security scan failed",
          }),
    );
  }
  const encryption = uploadFileEncryption(
    await detectFileEncryption({ mimeType, scanned: scanned.value }),
    handlerErrorContext(DETECT_ENCRYPTION_OPERATION[surface], {
      mimeType,
      sizeBytes: String(scanned.value.bytes.byteLength),
    }),
  );
  if (encryption === null) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: DRIVE_ITEM_REJECTION.unreadable,
        message: "The file appears corrupted",
      }),
    );
  }
  return Result.ok({ scanned: scanned.value, encryption, mimeType });
};

export type InspectedDriveItemBytes = InferOk<
  Awaited<ReturnType<typeof inspectDriveItemBytes>>
>;

const ENTITY_VERSION_TARGET_HANDLER_CODES = {
  "current-version-changed": "current_version_changed",
  "current-version-not-found": "current_version_not_found",
  "document-too-large": "document_too_large",
  "edit-session-open": "edit_session_open",
  "entity-not-found": "entity_not_found",
  "entity-read-only": "entity_read_only",
  "external-link-changed": SHAREPOINT_REFUSAL_CODE.linkChanged,
  "missing-file-field": "missing_file_field",
  "source-version-not-found": "source_version_not_found",
  "target-file-not-found": "target_file_not_found",
  "unsaved-shared-edit": "edit_session_open",
  "workspace-not-active": "workspace_not_active",
} as const satisfies Record<EntityVersionTargetErrorCode, HandlerErrorCode>;

/** Every way a document writer refuses a SharePoint file. */
export type DriveItemStoreError =
  | { _tag: "DocumentTooLargeError" }
  | { _tag: "EntityLimitError" }
  | { _tag: "InvalidParentError" }
  | { _tag: "MissingFilePropertyError" }
  | {
      _tag: "EntityVersionTargetError";
      code: EntityVersionTargetErrorCode;
      message: string;
    }
  | DocumentWriteRefusedError
  | OrganizationFileUsageError;

export const driveItemStoreFailure = (
  error: DriveItemStoreError,
): HandlerError => {
  if (error instanceof OrganizationFileUsageError) {
    return organizationFileUsageHandlerError(error);
  }
  if (DocumentWriteRefusedError.is(error)) {
    return documentWriteRefusalHandlerError(error);
  }
  switch (error._tag) {
    case "DocumentTooLargeError":
      return new HandlerError({
        status: 413,
        code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
        message: "The file exceeds the document size limit",
      });
    case "EntityLimitError":
      return new HandlerError({
        status: 409,
        code: "entity_limit_reached",
        message: "The matter has reached its document limit",
      });
    case "InvalidParentError":
      return new HandlerError({
        status: 404,
        code: "folder_not_found",
        message: "The target folder was not found",
      });
    case "MissingFilePropertyError":
      return new HandlerError({
        status: 422,
        code: "matter_cannot_store_documents",
        message: "The matter cannot store documents",
      });
    case "EntityVersionTargetError":
      return new HandlerError({
        status: 409,
        code: ENTITY_VERSION_TARGET_HANDLER_CODES[error.code],
        message: error.message,
      });
    default:
      return panic("Unhandled SharePoint store failure");
  }
};

const importStoreThrew = failureSink({
  event: "sharepoint_import.store_threw",
  expected: [],
});

const pullStoreThrew = failureSink({
  event: "sharepoint_pull.store_threw",
  expected: [],
});

export const STORE_THREW = Symbol("store-threw");

/**
 * Runs one document write. A writer that throws (object storage, a lost
 * connection) has failed this file only: it is observed and reported for
 * this file, and the files after it are still stored. `recognize` names the
 * throws a caller expects, which are returned instead of observed.
 */
export const storeOrFail = async <T, Recognized = never>(
  surface: DriveItemSurface,
  write: () => Promise<T>,
  recognize?: (cause: unknown) => Recognized | undefined,
): Promise<T | typeof STORE_THREW | Recognized> => {
  const written = await Result.tryPromise(write);
  if (Result.isError(written)) {
    const recognized = recognize?.(written.error.cause);
    if (recognized !== undefined) {
      return recognized;
    }
    switch (surface) {
      case DRIVE_ITEM_SURFACE.import:
        observeFailure(written.error, { sink: importStoreThrew });
        break;
      case DRIVE_ITEM_SURFACE.pull:
        observeFailure(written.error, { sink: pullStoreThrew });
        break;
      default:
        surface satisfies never;
        return panic("Unhandled SharePoint store surface");
    }
    return STORE_THREW;
  }
  return written.value;
};

type CreateDriveItemDocumentOptions = {
  authority: BufferWriteAuthority;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  parentId: SafeId<"entity"> | null;
  name: string;
  inspected: InspectedDriveItemBytes;
  source: SharepointSource;
  /** Runs in the document's transaction, after its first version is written. */
  afterCreate: NonNullable<
    Parameters<typeof createEntityFromBuffer>[0]["afterCreate"]
  >;
};

/** Stores the file as a new document. */
export const createDriveItemDocument = async ({
  authority,
  scopedDb,
  organizationId,
  workspaceId,
  userId,
  recordAuditEvent,
  parentId,
  name,
  inspected: { scanned, encryption, mimeType },
  source,
  afterCreate,
}: CreateDriveItemDocumentOptions) =>
  await createEntityFromBuffer({
    authority,
    scopedDb,
    organizationId,
    workspaceId,
    userId,
    recordAuditEvent,
    buffer: scanned.bytes,
    fileName: name,
    mimeType,
    encryption,
    parentId,
    scanWarnings: scanned.scanWarnings ?? undefined,
    source,
    afterCreate,
  });

type WriteDriveItemVersionOptions = {
  authority: BufferWriteAuthority;
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  name: string;
  inspected: InspectedDriveItemBytes;
  source: SharepointSource;
  /**
   * `replace-current-file` for a member's import; `linked-file-pull` for a
   * background pull, which an open editor refuses;
   * `replace-current-file-from-version` for the pull after a refused push,
   * which replaces only the version that push sent.
   */
  writePolicy: Extract<
    FileVersionWritePolicy,
    {
      type:
        | "replace-current-file"
        | "linked-file-pull"
        | "replace-current-file-from-version";
    }
  >;
  /** Runs in the version's transaction, after the version is written. */
  afterWrite: (
    tx: Transaction,
    written: { entityVersionId: SafeId<"entityVersion"> },
  ) => Promise<void>;
};

/** Stores the file as the document's new current version. */
export const writeDriveItemVersion = async ({
  authority,
  safeDb,
  organizationId,
  workspaceId,
  entityId,
  userId,
  recordAuditEvent,
  name,
  inspected: { scanned, encryption, mimeType },
  source,
  writePolicy,
  afterWrite,
}: WriteDriveItemVersionOptions) =>
  await createEntityVersionFromBuffer({
    authority,
    safeDb,
    organizationId,
    workspaceId,
    entityId,
    userId,
    recordAuditEvent,
    buffer: scanned.bytes,
    fileName: name,
    mimeType,
    encryption,
    source,
    writePolicy,
    scanWarnings: scanned.scanWarnings ?? undefined,
    afterWrite,
  });
