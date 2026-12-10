/**
 * One SharePoint file copied into a matter: a one-way, read-only snapshot.
 *
 * The bytes go through the same scan, encryption detection and document
 * write owners as an upload, so OCR, search indexing, permissions and audit
 * behave as for any uploaded file. Each stored version records the drive item,
 * its ETag and the SHA-256 of the copied bytes as a `sharepoint` document
 * source, and the item's link (`file-links.ts`) names the document and the
 * version holding those bytes, written in the same transaction. A later
 * import of the same item into the same matter compares the digests, so it
 * adds a version only when the file's content changed in SharePoint, or when
 * the copied version was deleted, and is a no-op otherwise. The ETag is
 * provenance only: it also changes on a rename or a metadata edit.
 */
import { panic, Result } from "better-result";
import type { InferOk } from "better-result";
import { and, desc, eq, sql, TransactionRollbackError } from "drizzle-orm";

import {
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";
import { sha256Hex } from "@stll/sha256/bun";

import { member } from "@/api/db/auth-schema";
import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import { entities, entityVersions, sharepointFileLinks } from "@/api/db/schema";
import {
  findLinkedCopy,
  LINK_RECORD_OUTCOME,
  type LinkRecordOutcome,
  recordLinkedVersion,
  recordUnchangedLinkedCopy,
  type SharepointLinkedCopy,
  type SharepointSource,
} from "@/api/handlers/sharepoint/file-links";
import {
  downloadSharepointFile,
  getSharepointDriveItem,
  type SharepointDriveItem,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import {
  authorizeDocumentWrite,
  authorizeDocumentWriteAccess,
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { EntityVersionTargetErrorCode } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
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
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

const GENERIC_MIME_TYPE = "application/octet-stream";

/** What an import does with one drive item, given what the matter holds. */
export type SharepointImportPlan =
  | { type: "create" }
  | { type: "version"; entityId: SafeId<"entity"> }
  | { type: "unchanged"; entityId: SafeId<"entity"> };

export const planSharepointImport = ({
  linked,
  contentHash,
}: {
  /** What the matter holds of this item, as its link records it. */
  linked: SharepointLinkedCopy;
  /** SHA-256 of the bytes SharePoint holds now. */
  contentHash: string;
}): SharepointImportPlan => {
  switch (linked.type) {
    case "none":
      return { type: "create" };
    case "copy":
      return linked.contentHash === contentHash
        ? { type: "unchanged", entityId: linked.entityId }
        : { type: "version", entityId: linked.entityId };
    case "copy-deleted":
      // The document stays the item's document: the copy comes back as a
      // new version of it, not as a second document.
      return { type: "version", entityId: linked.entityId };
    default: {
      linked satisfies never;
      return panic("Unhandled SharePoint linked copy");
    }
  }
};

/** One requested item's outcome; failures do not stop the other items. */
export type SharepointImportResult = {
  driveId: string;
  itemId: string;
} & (
  | {
      status: "created" | "versioned";
      entityId: SafeId<"entity">;
      name: string;
      versionNumber: number;
    }
  | { status: "unchanged"; entityId: SafeId<"entity">; name: string }
  | { status: "failed"; code: string; message: string }
  /** Not started within this request's time budget; send it again. */
  | { status: "deferred" }
);

type ImportTarget = {
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  workspace: AccessibleWorkspace | null;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  recordAuditEvent: AuditRecorder;
  parentId: SafeId<"entity"> | null;
};

type ItemLookup = Parameters<typeof findLinkedCopy>[0];

/**
 * Read-repair for items imported before links existed: their only record is
 * the `sharepoint` source of the versions they wrote. The newest such version
 * becomes the link's synced version, as the link would name it had it been
 * written with that import: a tombstoned one too, so the item keeps its
 * document and the next import adds a version to it. The link is attributed
 * to that version's author. This is the one request-path read that filters
 * JSONB. It runs on every link miss, the first import of any item included;
 * once an item is linked, its re-imports skip it. Remove it once a bounded
 * backfill has linked every earlier import. Returns the version it linked, or
 * `null` when the matter holds no earlier import of the item.
 */
const linkEarlierImport = async ({
  lookup: { safeDb, workspaceId, driveId, itemId },
  organizationId,
}: {
  lookup: ItemLookup;
  organizationId: SafeId<"organization">;
}) => {
  const containment = JSON.stringify({
    kind: "sharepoint",
    driveId,
    itemId,
  });
  return await safeDb(async (tx) => {
    const found = await tx
      .select({
        entityId: entityVersions.entityId,
        entityVersionId: entityVersions.id,
        // A version names its author without a foreign key, the link with
        // one: an author who is no longer a member of the organization, or
        // whose account is gone, leaves the link unattributed.
        createdBy: member.userId,
        source: entityVersions.source,
      })
      .from(entityVersions)
      .innerJoin(
        entities,
        and(
          eq(entities.id, entityVersions.entityId),
          eq(entities.workspaceId, workspaceId),
        ),
      )
      .leftJoin(
        member,
        and(
          eq(member.userId, entityVersions.createdBy),
          eq(member.organizationId, organizationId),
        ),
      )
      // Tombstoned versions included: a deleted copy keeps the item's document.
      .where(
        and(
          eq(entityVersions.workspaceId, workspaceId),
          sql`${entityVersions.source} @> ${containment}::text::jsonb`,
        ),
      )
      .orderBy(desc(entityVersions.createdAt))
      .limit(1);
    const row = found.at(0);
    if (row === undefined) {
      return null;
    }
    if (row.source?.kind !== "sharepoint") {
      return panic(
        "A SharePoint containment match must be a SharePoint source",
      );
    }
    // A concurrent import may have linked the item first; its link stands.
    // audit: skip - reconstructs the link from the source an earlier import recorded on its version
    await tx
      .insert(sharepointFileLinks)
      .values({
        organizationId,
        workspaceId,
        entityId: row.entityId,
        driveId,
        itemId,
        webUrl: row.source.webUrl,
        remoteEtag: row.source.eTag,
        remoteContentHash: row.source.contentHash,
        syncedVersionId: row.entityVersionId,
        createdBy: row.createdBy,
      })
      .onConflictDoNothing();
    return row.entityVersionId;
  });
};

/** What the matter holds of the item, linking an earlier import first. */
const findImportedCopy = async ({
  lookup,
  target,
}: {
  lookup: ItemLookup;
  target: ImportTarget;
}): Promise<Result<SharepointLinkedCopy, SafeDbError>> => {
  const linked = await findLinkedCopy(lookup);
  if (Result.isError(linked) || linked.value.type !== "none") {
    return linked;
  }
  const repaired = await linkEarlierImport({
    lookup,
    organizationId: target.organizationId,
  });
  if (Result.isError(repaired)) {
    return Result.err(repaired.error);
  }
  return repaired.value === null ? linked : await findLinkedCopy(lookup);
};

const failed = (
  { driveId, itemId }: { driveId: string; itemId: string },
  error: HandlerError,
): SharepointImportResult => ({
  driveId,
  itemId,
  status: "failed",
  code: error.code ?? `http_${error.status}`,
  message: error.message,
});

const ENTITY_VERSION_TARGET_HANDLER_CODES = {
  "current-version-changed": "current_version_changed",
  "current-version-not-found": "current_version_not_found",
  "document-too-large": "document_too_large",
  "edit-session-open": "edit_session_open",
  "entity-not-found": "entity_not_found",
  "entity-read-only": "entity_read_only",
  "missing-file-field": "missing_file_field",
  "source-version-not-found": "source_version_not_found",
  "target-file-not-found": "target_file_not_found",
  "workspace-not-active": "workspace_not_active",
} as const satisfies Record<EntityVersionTargetErrorCode, HandlerErrorCode>;

const storeFailure = (
  error:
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
    | OrganizationFileUsageError,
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
      return panic("Unhandled SharePoint import store failure");
  }
};

const storeThrewFailure = failureSink({
  event: "sharepoint_import.store_threw",
  expected: [],
});

const STORE_THREW = Symbol("store-threw");

/**
 * Another import of the same item linked its document between this import's
 * lookup and its write, so this import's document was rolled back.
 */
const ITEM_LINKED_CONCURRENTLY = Symbol("item-linked-concurrently");

/** What a write's transaction hook recorded for the item's link. */
type LinkWrite = { outcome: LinkRecordOutcome | null };

/**
 * Runs one document write. A writer that throws (object storage, a lost
 * connection) has failed this file only: it is observed and reported for
 * this file, and the files after it are still imported. `recognize` names
 * the throws a caller expects, which are returned instead of observed.
 */
const storeOrFail = async <T, Recognized = never>(
  write: () => Promise<T>,
  recognize?: (cause: unknown) => Recognized | undefined,
): Promise<T | typeof STORE_THREW | Recognized> => {
  const written = await Result.tryPromise(write);
  if (Result.isError(written)) {
    const recognized = recognize?.(written.error.cause);
    if (recognized !== undefined) {
      return recognized;
    }
    observeFailure(written.error, { sink: storeThrewFailure });
    return STORE_THREW;
  }
  return written.value;
};

const storeThrew = ({
  driveId,
  itemId,
}: {
  driveId: string;
  itemId: string;
}): SharepointImportResult => ({
  driveId,
  itemId,
  status: "failed",
  code: "store_failed",
  message: "The document could not be stored; import the file again",
});

/** Bytes checked like an upload: scanned, then their encryption detected. */
const inspectBytes = async ({
  bytes,
  item,
}: {
  bytes: Uint8Array;
  item: SharepointDriveItem;
}) => {
  const mimeType = item.mimeType ?? GENERIC_MIME_TYPE;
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
            code: "file_rejected",
          })
        : new HandlerError({
            status: 422,
            code: "file_scan_failed",
            message: "File security scan failed",
          }),
    );
  }
  const encryption = uploadFileEncryption(
    await detectFileEncryption({ mimeType, scanned: scanned.value }),
    handlerErrorContext("sharepointImport.detectEncryption", {
      mimeType,
      sizeBytes: String(scanned.value.bytes.byteLength),
    }),
  );
  if (encryption === null) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: "file_unreadable",
        message: "The file appears corrupted",
      }),
    );
  }
  return Result.ok({ scanned: scanned.value, encryption, mimeType });
};

type InspectedBytes = InferOk<Awaited<ReturnType<typeof inspectBytes>>>;

/** Graph failures that end the whole request rather than one item. */
const endsRequest = (error: SharepointGraphError): boolean =>
  error.code === SHAREPOINT_REFUSAL_CODE.reconnectRequired ||
  error.code === SHAREPOINT_REFUSAL_CODE.throttled;

type ImportFileOptions = {
  accessToken: Parameters<typeof getSharepointDriveItem>[0]["accessToken"];
  ref: { driveId: string; itemId: string };
  target: ImportTarget;
};

type StoreItemOptions = {
  plan: SharepointImportPlan;
  ref: { driveId: string; itemId: string };
  target: ImportTarget;
  name: string;
  inspected: InspectedBytes;
  source: SharepointSource;
  remoteCtag: string | null;
};

/**
 * The matter already holds the item's bytes: record the tags SharePoint
 * reports for them on the link, so a rename or an ETag the check could not
 * tell from new content stops reading as ahead.
 */
const recordUnchanged = async ({
  target,
  source,
  remoteCtag,
  ref,
  entityId,
  name,
}: {
  target: ImportTarget;
  source: SharepointSource;
  remoteCtag: string | null;
  ref: { driveId: string; itemId: string };
  entityId: SafeId<"entity">;
  name: string;
}): Promise<Result<SharepointImportResult, SafeDbError>> => {
  const recorded = await target.safeDb(
    async (tx) =>
      await recordUnchangedLinkedCopy(tx, {
        workspaceId: target.workspaceId,
        entityId,
        source,
        remoteCtag,
        recordAuditEvent: target.recordAuditEvent,
      }),
  );
  if (Result.isError(recorded)) {
    return Result.err(recorded.error);
  }
  return Result.ok({ ...ref, status: "unchanged", entityId, name });
};

/**
 * Carries out one plan. The link is written by the document writers' own
 * transaction hooks, so a document or version and its link commit together.
 */
const storeItem = async ({
  plan,
  ref,
  target,
  name,
  inspected: { scanned, encryption, mimeType },
  source,
  remoteCtag,
}: StoreItemOptions): Promise<
  Result<SharepointImportResult | typeof ITEM_LINKED_CONCURRENTLY, SafeDbError>
> => {
  const link = {
    organizationId: target.organizationId,
    workspaceId: target.workspaceId,
    source,
    remoteCtag,
    userId: target.userId,
    recordAuditEvent: target.recordAuditEvent,
  };
  switch (plan.type) {
    case "unchanged":
      return await recordUnchanged({
        target,
        source,
        remoteCtag,
        ref,
        entityId: plan.entityId,
        name,
      });
    case "create": {
      const linkWrite: LinkWrite = { outcome: null };
      const created = await storeOrFail(
        async () =>
          createEntityFromBuffer({
            authority: CALLER_AUTHORIZED,
            scopedDb: target.scopedDb,
            organizationId: target.organizationId,
            workspaceId: target.workspaceId,
            userId: target.userId,
            recordAuditEvent: target.recordAuditEvent,
            buffer: scanned.bytes,
            fileName: name,
            mimeType,
            encryption,
            parentId: target.parentId,
            scanWarnings: scanned.scanWarnings ?? undefined,
            source,
            afterCreate: async (tx, { entityId, entityVersionId }) => {
              linkWrite.outcome = await recordLinkedVersion(tx, {
                ...link,
                entityId,
                entityVersionId,
              });
              if (
                linkWrite.outcome === LINK_RECORD_OUTCOME.heldByAnotherDocument
              ) {
                // The document writer reclaims the rolled-back document's bytes.
                tx.rollback();
              }
            },
          }),
        // The hook rolled the creation back: another document holds the item.
        (cause) =>
          linkWrite.outcome === LINK_RECORD_OUTCOME.heldByAnotherDocument &&
          cause instanceof TransactionRollbackError
            ? ITEM_LINKED_CONCURRENTLY
            : undefined,
      );
      if (created === STORE_THREW) {
        return Result.ok(storeThrew(ref));
      }
      if (created === ITEM_LINKED_CONCURRENTLY) {
        return Result.ok(ITEM_LINKED_CONCURRENTLY);
      }
      return Result.ok(
        Result.isError(created)
          ? failed(ref, storeFailure(created.error))
          : {
              ...ref,
              status: "created",
              entityId: created.value.entityId,
              name: created.value.fileName,
              versionNumber: 1,
            },
      );
    }
    case "version": {
      const access = authorizeDocumentWriteAccess({
        authority: target.memberRole,
        workspace: target.workspace,
        operation: {
          type: "new_version",
          workspaceId: target.workspaceId,
          entityId: plan.entityId,
        },
      });
      if (Result.isError(access)) {
        return Result.ok(failed(ref, storeFailure(access.error)));
      }
      const authorized = await authorizeDocumentWrite({
        access: access.value,
        safeDb: target.safeDb,
      });
      if (Result.isError(authorized)) {
        return DocumentWriteRefusedError.is(authorized.error)
          ? Result.ok(failed(ref, storeFailure(authorized.error)))
          : Result.err(authorized.error);
      }
      const versioned = await storeOrFail(async () =>
        createEntityVersionFromBuffer({
          authority: CALLER_AUTHORIZED,
          safeDb: target.safeDb,
          organizationId: target.organizationId,
          workspaceId: target.workspaceId,
          entityId: plan.entityId,
          userId: target.userId,
          recordAuditEvent: target.recordAuditEvent,
          buffer: scanned.bytes,
          fileName: name,
          mimeType,
          encryption,
          source,
          writePolicy: { type: "replace-current-file" },
          scanWarnings: scanned.scanWarnings ?? undefined,
          afterWrite: async (tx, { entityVersionId }) => {
            const recorded = await recordLinkedVersion(tx, {
              ...link,
              entityId: plan.entityId,
              entityVersionId,
            });
            // The plan found this document through the item's link, and the
            // version writer holds the document's lock: nothing can have
            // moved the item to another document.
            if (recorded === LINK_RECORD_OUTCOME.heldByAnotherDocument) {
              panic("A versioned SharePoint document lost its item link");
            }
          },
        }),
      );
      if (versioned === STORE_THREW) {
        return Result.ok(storeThrew(ref));
      }
      return Result.ok(
        Result.isError(versioned)
          ? failed(ref, storeFailure(versioned.error))
          : {
              ...ref,
              status: "versioned",
              entityId: versioned.value.entityId,
              name: versioned.value.fileName,
              versionNumber: versioned.value.versionNumber,
            },
      );
    }
    default: {
      plan satisfies never;
      return panic("Unhandled SharePoint import plan");
    }
  }
};

/**
 * Imports one item. A revoked grant or Graph throttling fails the request so
 * the caller reconnects or retries it whole; a retry converges, since items
 * already copied at their current content are no-ops.
 */
export const importSharepointFile = async ({
  accessToken,
  ref,
  target,
}: ImportFileOptions): Promise<
  Result<SharepointImportResult, SharepointGraphError | SafeDbError>
> => {
  const item = await getSharepointDriveItem({ accessToken, ...ref });
  if (Result.isError(item)) {
    return endsRequest(item.error) ? item : Result.ok(failed(ref, item.error));
  }
  const { eTag, webUrl, size, kind, name } = item.value;
  if (kind !== SHAREPOINT_ITEM_KIND.file) {
    return Result.ok(
      failed(
        ref,
        new HandlerError({
          status: 422,
          code: SHAREPOINT_REFUSAL_CODE.notAFile,
          message: "Only files can be imported, not folders or notebooks",
        }),
      ),
    );
  }
  if (size === null || size > FILE_SIZE_LIMIT_BYTES.document) {
    return Result.ok(
      failed(
        ref,
        new HandlerError({
          status: 413,
          code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
          message: `The file exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte document size limit`,
        }),
      ),
    );
  }
  if (eTag === null || webUrl === null) {
    return Result.ok(
      failed(
        ref,
        new HandlerError({
          status: 502,
          code: "upstream_unavailable",
          message: "Microsoft Graph did not report the file's version",
        }),
      ),
    );
  }

  const lookup = {
    safeDb: target.safeDb,
    workspaceId: target.workspaceId,
    ...ref,
  };
  const imported = await findImportedCopy({ lookup, target });
  if (Result.isError(imported)) {
    return Result.err(imported.error);
  }
  const bytes = await downloadSharepointFile({
    accessToken,
    ...ref,
    maxBytes: FILE_SIZE_LIMIT_BYTES.document,
  });
  if (Result.isError(bytes)) {
    return endsRequest(bytes.error)
      ? bytes
      : Result.ok(failed(ref, bytes.error));
  }
  // Hash before the scan takes ownership of the buffer.
  const contentHash = sha256Hex(bytes.value);
  const plan = planSharepointImport({
    linked: imported.value,
    contentHash,
  });
  const source = {
    kind: "sharepoint",
    driveId: item.value.driveId,
    itemId: item.value.id,
    eTag,
    webUrl,
    contentHash,
  } satisfies SharepointSource;
  if (plan.type === "unchanged") {
    return await recordUnchanged({
      target,
      source,
      remoteCtag: item.value.cTag,
      ref,
      entityId: plan.entityId,
      name,
    });
  }
  const inspected = await inspectBytes({
    bytes: bytes.value,
    item: item.value,
  });
  if (Result.isError(inspected)) {
    return Result.ok(failed(ref, inspected.error));
  }
  const store = {
    ref,
    target,
    name,
    inspected: inspected.value,
    source,
    remoteCtag: item.value.cTag,
  } satisfies Omit<StoreItemOptions, "plan">;
  const stored = await storeItem({ ...store, plan });
  if (Result.isError(stored)) {
    return Result.err(stored.error);
  }
  if (stored.value !== ITEM_LINKED_CONCURRENTLY) {
    return Result.ok(stored.value);
  }
  // Another import of the item committed its document between this import's
  // lookup and its write: converge on that document. A second race in a row
  // is reported as a failed store, which a resend converges.
  const winner = await findLinkedCopy(lookup);
  if (Result.isError(winner)) {
    return Result.err(winner.error);
  }
  const retried = await storeItem({
    ...store,
    plan: planSharepointImport({ linked: winner.value, contentHash }),
  });
  if (Result.isError(retried)) {
    return Result.err(retried.error);
  }
  return Result.ok(
    retried.value === ITEM_LINKED_CONCURRENTLY
      ? storeThrew(ref)
      : retried.value,
  );
};
