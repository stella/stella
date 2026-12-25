/**
 * Brings one linked document up to date with its SharePoint file: reads the
 * item, downloads it, and stores a new document version when the bytes
 * differ from those the document last took. The link moves only if no other
 * write moved it since it was read (`generation`), so a late pull cannot
 * overwrite a newer import, check or pull; its version is rolled back.
 */
import { panic, Result, UnhandledException } from "better-result";
import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_FAILURE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_LINK_SYNC_RESULT,
  SHAREPOINT_REFUSAL_CODE,
  type SharepointFileLinkFailure,
  type SharepointFileLinkStatus,
} from "@stll/api-contract/sharepoint";
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { entities, fields, sharepointFileLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  linkStatusAuditEvent,
  type SharepointSource,
} from "@/api/handlers/sharepoint/file-links";
import {
  downloadSharepointFile,
  DRIVE_ITEM_READ,
  endsSharepointBatch,
  getSharepointDriveItemIfChanged,
  REQUEST_RETRY_AFTER_MAX_MS,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import {
  DRIVE_ITEM_REJECTION,
  DRIVE_ITEM_SURFACE,
  type DriveItemStoreError,
  driveItemStoreFailure,
  inspectDriveItemBytes,
  STORE_THREW,
  storeOrFail,
  writeDriveItemVersion,
} from "@/api/handlers/sharepoint/store-drive-item";
import { sameContentTag } from "@/api/handlers/sharepoint/sync/link-observation";
import {
  LINK_REVISION_COLUMNS,
  type LinkRevision,
  readWrittenRevision,
} from "@/api/handlers/sharepoint/sync/link-revision";
import { isPushInFlight } from "@/api/handlers/sharepoint/sync/push-link";
import { recordPulledOver } from "@/api/handlers/sharepoint/sync/sync-conflicts";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import {
  authorizeBufferWrite,
  type BufferWriteAuthority,
} from "@/api/lib/entities/buffer-write-authority";
import { hasOpenDocxEditSession } from "@/api/lib/entity-versions/write-file-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  moveSavedFolioCollabRoom,
  readSavedFolioCollabRoom,
} from "@/api/lib/folio-collab-rooms";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";

/** The link as the pull read it; every write is fenced on `generation`. */
export type PullableLink = {
  id: SafeId<"sharepointFileLink">;
  entityId: SafeId<"entity">;
  driveId: string;
  itemId: string;
  status: SharepointFileLinkStatus;
  remoteEtag: string;
  remoteCtag: string | null;
  webUrl: string;
  remoteContentHash: string;
  /** The version SharePoint's file last matched; a newer one was never pushed. */
  syncedVersionId: SafeId<"entityVersion"> | null;
  generation: number;
};

/** Why a pull runs, which decides what it may replace. */
type PullTrigger =
  /** A check or a refresh: a document open for editing defers it. */
  | { type: "refresh" }
  /**
   * SharePoint refused a push of the current version because its file
   * changed. A file whose content is unchanged settles the link's tags even
   * while the document is edited, so the push can write again; changed
   * content waits, as at a check, until nobody edits the document. A newer
   * version defers it to the next check.
   */
  | { type: "refused-push"; versionId: SafeId<"entityVersion"> };

/** Who stores the pulled version, and on whose authority. */
export type PullWriter = {
  safeDb: SafeDb;
  authority: BufferWriteAuthority;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

export const PULL_OUTCOME = {
  ...SHAREPOINT_LINK_SYNC_RESULT,
  /** The file cannot become a version until SharePoint holds another one. */
  refused: "refused",
  /** This file failed for now; the link is unchanged and tried again later. */
  retry: "retry",
} as const;

/** A `revision` is the link as the pull's own transaction wrote it. */
export type PullOutcome =
  | {
      type: typeof PULL_OUTCOME.pulled;
      versionNumber: number;
      revision: LinkRevision;
    }
  | { type: typeof PULL_OUTCOME.inSync; revision: LinkRevision }
  | { type: typeof PULL_OUTCOME.deferred; downloaded: boolean }
  | { type: typeof PULL_OUTCOME.superseded }
  | {
      type: typeof PULL_OUTCOME.refused;
      failure: SharepointFileLinkFailure;
      error: HandlerError;
      /** Null when the refusal left the link as it was. */
      revision: LinkRevision | null;
    }
  | { type: typeof PULL_OUTCOME.retry; error: HandlerError };

const DEFERRED_BEFORE_DOWNLOAD = {
  type: PULL_OUTCOME.deferred,
  downloaded: false,
} as const;
const DEFERRED_AFTER_DOWNLOAD = {
  type: PULL_OUTCOME.deferred,
  downloaded: true,
} as const;
const SUPERSEDED = { type: PULL_OUTCOME.superseded } as const;

/** What a pull may replace, as the document stands before any Graph call. */
type DocumentTarget =
  /** A push owns the link and may still be uploading: its record stands. */
  | { type: "pushing" }
  | {
      type: "writable";
      expectedCurrentVersionId: SafeId<"entityVersion">;
      filePropertyId: SafeId<"property">;
    }
  /**
   * Open for editing after a refused push: SharePoint's tags may settle,
   * changed content waits.
   */
  | { type: "edited" }
  /** Open for editing, read-only, newer or gone: the next check tries again. */
  | { type: "held" }
  /** The current version holds no file to replace. */
  | { type: "no-file" };

type ReadDocumentTargetOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  linkId: SafeId<"sharepointFileLink">;
  trigger: PullTrigger;
  now: Date;
};

/**
 * The document's current version and file property, unless a push owns the
 * link, an editor holds the document open or it takes no versions now. The
 * document checks are a pre-check that spares a download: the version writer
 * decides under its own lock. The push check is not: a push uploading now
 * leaves SharePoint's previous file in place, which a check would record as
 * the link's and so move the generation the push settles on.
 */
const readDocumentTarget = async (
  tx: Transaction,
  { workspaceId, entityId, linkId, trigger, now }: ReadDocumentTargetOptions,
): Promise<DocumentTarget> => {
  if (await isPushInFlight(tx, { workspaceId, linkId, now })) {
    return { type: "pushing" };
  }
  const rows = await tx
    .select({
      currentVersionId: entities.currentVersionId,
      readOnly: entities.readOnly,
      filePropertyId: fields.propertyId,
    })
    .from(entities)
    .leftJoin(
      fields,
      and(
        eq(fields.entityVersionId, entities.currentVersionId),
        eq(fields.workspaceId, workspaceId),
        sql`${fields.content}->>'type' = 'file'`,
      ),
    )
    .where(
      and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
    )
    .limit(1);
  const document = rows.at(0);
  if (document === undefined || document.readOnly) {
    return { type: "held" };
  }
  const { currentVersionId, filePropertyId } = document;
  if (currentVersionId === null || filePropertyId === null) {
    return { type: "no-file" };
  }
  if (
    trigger.type === "refused-push" &&
    currentVersionId !== trigger.versionId
  ) {
    return { type: "held" };
  }
  // A pull never moves the file under an editor, a collaboration room
  // included: its next version would start from a version that is no
  // longer current. The next check pulls once nobody edits it.
  const edited = await hasOpenDocxEditSession({
    tx,
    workspaceId,
    entityId,
    filePropertyId,
  });
  if (!edited) {
    return {
      type: "writable",
      expectedCurrentVersionId: currentVersionId,
      filePropertyId,
    };
  }
  switch (trigger.type) {
    // A check spares the download.
    case "refresh":
      return { type: "held" };
    // A push refused over unchanged content writes again once the link
    // holds SharePoint's tags.
    case "refused-push":
      return { type: "edited" };
    default:
      trigger satisfies never;
      return panic("Unhandled SharePoint pull trigger");
  }
};

type RemoteRecord = {
  remoteEtag: string;
  remoteCtag: string | null;
  webUrl: string;
};

type SettleOptions = {
  tx: Transaction;
  writer: PullWriter;
  link: PullableLink;
  remote: RemoteRecord;
  /** The version now holding the file, when the pull wrote one. */
  version: { id: SafeId<"entityVersion">; contentHash: string } | null;
};

/**
 * Records that the document holds SharePoint's current file. Returns the link
 * as written, or null when it moved on since the pull read it.
 */
const settleInSync = async ({
  tx,
  writer,
  link,
  remote,
  version,
}: SettleOptions): Promise<LinkRevision | null> => {
  const record = {
    remoteEtag: remote.remoteEtag,
    remoteCtag: remote.remoteCtag,
    webUrl: remote.webUrl,
    ...(version === null
      ? {}
      : {
          remoteContentHash: version.contentHash,
          syncedVersionId: version.id,
        }),
  };
  if (link.status === SHAREPOINT_FILE_LINK_STATUS.inSync) {
    // audit: skip - moves only the link's remote tags; a written version carries its own audited event with this source
    const updated = await tx
      .update(sharepointFileLinks)
      .set({
        ...record,
        generation: link.generation + 1,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(sharepointFileLinks.id, link.id),
          eq(sharepointFileLinks.workspaceId, writer.workspaceId),
          eq(sharepointFileLinks.generation, link.generation),
        ),
      )
      .returning(LINK_REVISION_COLUMNS);
    return updated.at(0) ?? null;
  }
  const moved = await transition({
    tx,
    spec: TRANSITIONS.sharepointFileLinks,
    id: link.id,
    options: {
      from: [link.status],
      to: SHAREPOINT_FILE_LINK_STATUS.inSync,
      fence: link.generation,
      nextFence: link.generation + 1,
      set: {
        ...record,
        seenEtag: null,
        seenAt: null,
        observedAt: null,
        failureCode: null,
      },
    },
    recordTransitionAuditEvent: async (auditTx) => {
      await writer.recordAuditEvent(
        auditTx,
        linkStatusAuditEvent({
          workspaceId: writer.workspaceId,
          entityId: link.entityId,
          linkId: link.id,
          from: link.status,
          to: SHAREPOINT_FILE_LINK_STATUS.inSync,
        }),
      );
    },
  });
  return moved.type === "transitioned"
    ? await readWrittenRevision(tx, {
        linkId: link.id,
        workspaceId: writer.workspaceId,
      })
    : null;
};

type RefuseOptions = {
  writer: PullWriter;
  link: PullableLink;
  failure: SharepointFileLinkFailure;
  error: HandlerError;
  /** The ETag of the file that cannot be pulled; the check waits on it. */
  eTag: string;
  now: Date;
};

/**
 * A synced link whose newer file cannot be pulled waits as `pull_failed`
 * until SharePoint holds another version. Any other link is left as it is:
 * only the caller of a refresh hears why.
 */
const refuse = async ({
  writer,
  link,
  failure,
  error,
  eTag,
  now,
}: RefuseOptions): Promise<Result<PullOutcome, SafeDbError>> => {
  const refused = {
    type: PULL_OUTCOME.refused,
    failure,
    error,
  } as const;
  if (link.status !== SHAREPOINT_FILE_LINK_STATUS.remoteAhead) {
    return Result.ok({ ...refused, revision: null });
  }
  const written = await writer.safeDb(async (tx) => {
    await authorizeBufferWrite(writer.authority, tx);
    const moved = await transition({
      tx,
      spec: TRANSITIONS.sharepointFileLinks,
      id: link.id,
      options: {
        from: [SHAREPOINT_FILE_LINK_STATUS.remoteAhead],
        to: SHAREPOINT_FILE_LINK_STATUS.pullFailed,
        fence: link.generation,
        nextFence: link.generation + 1,
        set: {
          seenEtag: eTag,
          seenAt: now,
          observedAt: null,
          failureCode: failure,
        },
      },
      recordTransitionAuditEvent: async (auditTx) => {
        await writer.recordAuditEvent(
          auditTx,
          linkStatusAuditEvent({
            workspaceId: writer.workspaceId,
            entityId: link.entityId,
            linkId: link.id,
            from: link.status,
            to: SHAREPOINT_FILE_LINK_STATUS.pullFailed,
          }),
        );
      },
    });
    return moved.type === "transitioned"
      ? await readWrittenRevision(tx, {
          linkId: link.id,
          workspaceId: writer.workspaceId,
        })
      : null;
  });
  return written.map((revision) =>
    revision === null ? SUPERSEDED : { ...refused, revision },
  );
};

type RefuseWith = (
  failure: SharepointFileLinkFailure,
  error: HandlerError,
) => Promise<Result<PullOutcome, SafeDbError>>;

/**
 * What the version writer's refusal means for the link: a file that cannot
 * become a version is recorded until it changes, the document's state
 * defers the pull to the next check, and anything else backs off.
 */
const storeRefusalOutcome = async (
  error: DriveItemStoreError,
  refuseWith: RefuseWith,
): Promise<Result<PullOutcome, SafeDbError>> => {
  const handlerError = driveItemStoreFailure(error);
  const retry = { type: PULL_OUTCOME.retry, error: handlerError } as const;
  if (error._tag !== "EntityVersionTargetError") {
    return Result.ok(retry);
  }
  const { code } = error;
  switch (code) {
    case "document-too-large":
      return await refuseWith(
        SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge,
        handlerError,
      );
    case "missing-file-field":
    case "target-file-not-found":
      return await refuseWith(
        SHAREPOINT_FILE_LINK_FAILURE.documentUnavailable,
        handlerError,
      );
    // An editor opened it, it changed or became read-only, its matter was
    // archived, or it was deleted (its link goes with it) since the
    // pre-check.
    case "edit-session-open":
    case "current-version-changed":
    case "external-link-changed":
    case "entity-read-only":
    case "workspace-not-active":
    case "entity-not-found":
      return Result.ok(DEFERRED_AFTER_DOWNLOAD);
    case "current-version-not-found":
    case "source-version-not-found":
      return Result.ok(retry);
    default:
      code satisfies never;
      return panic("Unhandled document version refusal");
  }
};

const downloadFailureOutcome = async (
  error: SharepointGraphError,
  refuseWith: RefuseWith,
): Promise<Result<PullOutcome, SharepointGraphError | SafeDbError>> => {
  if (endsSharepointBatch(error)) {
    return Result.err(error);
  }
  return error.code === SHAREPOINT_REFUSAL_CODE.fileTooLarge
    ? await refuseWith(SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge, error)
    : Result.ok({ type: PULL_OUTCOME.retry, error });
};

const inspectFailureOutcome = async (
  error: HandlerError,
  refuseWith: RefuseWith,
): Promise<Result<PullOutcome, SharepointGraphError | SafeDbError>> => {
  // A rejected or unreadable file stays so; a failed scan may pass next time.
  if (error.code === DRIVE_ITEM_REJECTION.rejected) {
    return await refuseWith(SHAREPOINT_FILE_LINK_FAILURE.fileRejected, error);
  }
  if (error.code === DRIVE_ITEM_REJECTION.unreadable) {
    return await refuseWith(SHAREPOINT_FILE_LINK_FAILURE.fileUnreadable, error);
  }
  return Result.ok({ type: PULL_OUTCOME.retry, error });
};

/** SharePoint's file holds the content the link last matched. */
const settleUnchanged = async (
  writer: PullWriter,
  link: PullableLink,
  remote: RemoteRecord,
): Promise<Result<PullOutcome, SafeDbError>> => {
  const settled = await writer.safeDb(async (tx) => {
    await authorizeBufferWrite(writer.authority, tx);
    return await settleInSync({ tx, writer, link, remote, version: null });
  });
  return settled.map((revision) =>
    revision === null ? SUPERSEDED : { type: PULL_OUTCOME.inSync, revision },
  );
};

/**
 * A collaboration room idle on the version a pull replaces moves on with
 * it, so its next editor starts from SharePoint's file and can publish
 * again. The room is read before the write; the step this returns runs in
 * the version's transaction.
 */
type ReadRoomMoveOptions = {
  writer: PullWriter;
  link: PullableLink;
  writable: { filePropertyId: SafeId<"property"> };
  signal: AbortSignal | undefined;
};

const readRoomMove = async ({
  writer,
  link,
  writable,
  signal,
}: ReadRoomMoveOptions) => {
  const room = await readSavedFolioCollabRoom({
    safeDb: writer.safeDb,
    organizationId: writer.organizationId,
    workspaceId: writer.workspaceId,
    entityId: link.entityId,
    propertyId: writable.filePropertyId,
    signal,
  });
  return room.map(
    (saved) => async (tx: Transaction, versionId: SafeId<"entityVersion">) => {
      if (saved === null) {
        return;
      }
      await moveSavedFolioCollabRoom({
        tx,
        room: saved,
        versionId,
        organizationId: writer.organizationId,
        workspaceId: writer.workspaceId,
        recordAuditEvent: writer.recordAuditEvent,
      });
    },
  );
};

/** The version's transaction was rolled back: the link moved meanwhile. */
const ROLLED_BACK_SUPERSEDED = Symbol("rolled-back-superseded");

type PullLinkOptions = {
  graphAccess: Parameters<
    typeof getSharepointDriveItemIfChanged
  >[0]["graphAccess"];
  link: PullableLink;
  writer: PullWriter;
  trigger: PullTrigger;
  now: Date;
  retryAfterMaxMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

type RefuseUnpullableDriveItemOptions = {
  kind: (typeof SHAREPOINT_ITEM_KIND)[keyof typeof SHAREPOINT_ITEM_KIND];
  size: number | null;
  refuseWith: RefuseWith;
};

const refuseUnpullableDriveItem = async ({
  kind,
  size,
  refuseWith,
}: RefuseUnpullableDriveItemOptions): Promise<Result<
  PullOutcome,
  SafeDbError
> | null> => {
  if (kind !== SHAREPOINT_ITEM_KIND.file) {
    return await refuseWith(
      SHAREPOINT_FILE_LINK_FAILURE.notAFile,
      new HandlerError({
        status: 422,
        code: SHAREPOINT_REFUSAL_CODE.notAFile,
        message: "The linked item is no longer a file",
        hint: "Unlink the document with sharepoint.links.delete, or import the file from where it is now with sharepoint.imports.create.",
      }),
    );
  }
  if (size === null || size > FILE_SIZE_LIMIT_BYTES.document) {
    return await refuseWith(
      SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge,
      new HandlerError({
        status: 413,
        code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
        message: `The file exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte document size limit`,
        hint: "Save a smaller file in SharePoint: the next check pulls it. To stop taking the file's changes, use sharepoint.links.update with mode snapshot.",
      }),
    );
  }
  return null;
};

// A push records the committed revision before it reads back any bytes
// rewritten by SharePoint. The hash still describes the upload in that gap.
const knownRevisionForPull = (link: PullableLink, target: DocumentTarget) =>
  link.syncedVersionId === null || target.type === "no-file"
    ? null
    : link.remoteEtag;

type StorePulledVersionOptions = Pick<
  Parameters<typeof writeDriveItemVersion>[0],
  "name" | "inspected"
> & {
  writer: PullWriter;
  link: PullableLink;
  remote: RemoteRecord;
  source: SharepointSource;
  writable: Extract<DocumentTarget, { type: "writable" }>;
  /** Moves an idle collaboration room to the version; see `readRoomMove`. */
  moveRoom: (
    tx: Transaction,
    versionId: SafeId<"entityVersion">,
  ) => Promise<void>;
  refuseWith: RefuseWith;
};

/** Stores the file as the next version and settles the link with it. */
const storePulledVersion = async ({
  writer,
  link,
  remote,
  source,
  name,
  inspected,
  writable,
  moveRoom,
  refuseWith,
}: StorePulledVersionOptions): Promise<Result<PullOutcome, SafeDbError>> => {
  const settlement: { superseded: boolean; revision: LinkRevision | null } = {
    superseded: false,
    revision: null,
  };
  const written = await storeOrFail(
    DRIVE_ITEM_SURFACE.pull,
    async () =>
      await writeDriveItemVersion({
        authority: writer.authority,
        safeDb: writer.safeDb,
        organizationId: writer.organizationId,
        workspaceId: writer.workspaceId,
        entityId: link.entityId,
        userId: writer.userId,
        recordAuditEvent: writer.recordAuditEvent,
        name,
        inspected,
        source,
        writePolicy: {
          type: "linked-file-pull",
          expectedCurrentVersionId: writable.expectedCurrentVersionId,
          filePropertyId: writable.filePropertyId,
        },
        afterWrite: async (tx, { entityVersionId }) => {
          settlement.revision = await settleInSync({
            tx,
            writer,
            link,
            remote,
            version: { id: entityVersionId, contentHash: source.contentHash },
          });
          if (settlement.revision === null) {
            settlement.superseded = true;
            tx.rollback();
          }
          await recordPulledOver(tx, {
            recorder: writer,
            link,
            localVersionId: writable.expectedCurrentVersionId,
            remoteVersionId: entityVersionId,
          });
          await moveRoom(tx, entityVersionId);
        },
      }),
    // The writer's safeDb reports the hook's rollback as an unhandled
    // database failure caused by it.
    (cause) =>
      settlement.superseded &&
      UnhandledException.is(cause) &&
      cause.cause instanceof TransactionRollbackError
        ? ROLLED_BACK_SUPERSEDED
        : undefined,
  );
  if (written === STORE_THREW) {
    // storeOrFail observed the throw with its own grade; the next check
    // pulls again.
    return Result.ok({
      type: PULL_OUTCOME.retry,
      error: new HandlerError({
        status: 503,
        code: "upstream_unavailable",
        message: "The document version could not be stored",
      }),
    });
  }
  if (written === ROLLED_BACK_SUPERSEDED) {
    return Result.ok(SUPERSEDED);
  }
  if (Result.isError(written)) {
    return await storeRefusalOutcome(written.error, refuseWith);
  }
  return Result.ok({
    type: PULL_OUTCOME.pulled,
    versionNumber: written.value.versionNumber,
    revision: settlement.revision ?? panic("A stored pull settled its link"),
  });
};

/**
 * Pulls one link. Lost access or throttling ends the caller's batch as an
 * error; anything else is this link's outcome.
 */
export const pullLink = async ({
  graphAccess,
  link,
  writer,
  trigger,
  now,
  retryAfterMaxMs,
  signal,
}: PullLinkOptions): Promise<
  Result<PullOutcome, SharepointGraphError | SafeDbError>
> => {
  const target = await writer.safeDb(
    async (tx) =>
      await readDocumentTarget(tx, {
        workspaceId: writer.workspaceId,
        entityId: link.entityId,
        linkId: link.id,
        trigger,
        now,
      }),
  );
  if (Result.isError(target)) {
    return Result.err(target.error);
  }
  if (target.value.type === "pushing") {
    return Result.ok(SUPERSEDED);
  }
  if (target.value.type === "held" || signal?.aborted) {
    return Result.ok(DEFERRED_BEFORE_DOWNLOAD);
  }

  const ref = { driveId: link.driveId, itemId: link.itemId };
  const read = await getSharepointDriveItemIfChanged({
    graphAccess,
    ...ref,
    ifNoneMatch: knownRevisionForPull(link, target.value),
    retryAfterMaxMs: retryAfterMaxMs ?? REQUEST_RETRY_AFTER_MAX_MS,
    signal,
  });
  if (Result.isError(read)) {
    return endsSharepointBatch(read.error)
      ? Result.err(read.error)
      : Result.ok({ type: PULL_OUTCOME.retry, error: read.error });
  }
  if (read.value.type === DRIVE_ITEM_READ.notModified) {
    return await settleUnchanged(writer, link, link);
  }
  const item = read.value.item;
  const { eTag, cTag, webUrl, size, kind, name } = item;
  if (eTag === null || webUrl === null) {
    return Result.ok({
      type: PULL_OUTCOME.retry,
      error: new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message: "Microsoft Graph did not report the file's version",
      }),
    });
  }
  const refuseWith: RefuseWith = async (failure, error) =>
    await refuse({ writer, link, failure, error, eTag, now });
  if (target.value.type === "no-file") {
    return await refuseWith(
      SHAREPOINT_FILE_LINK_FAILURE.documentUnavailable,
      driveItemStoreFailure({
        _tag: "EntityVersionTargetError",
        code: "missing-file-field",
        message: "The linked document holds no file to replace",
      }),
    );
  }
  const writable = target.value;
  const unpullable = await refuseUnpullableDriveItem({
    kind,
    size,
    refuseWith,
  });
  if (unpullable !== null) {
    return unpullable;
  }
  const remote = { remoteEtag: eTag, remoteCtag: cTag, webUrl };
  if (link.syncedVersionId !== null && sameContentTag(link.remoteCtag, cTag)) {
    return await settleUnchanged(writer, link, remote);
  }
  const bytes = await downloadSharepointFile({
    graphAccess,
    ...ref,
    maxBytes: FILE_SIZE_LIMIT_BYTES.document,
    retryAfterMaxMs,
    signal,
  });
  if (Result.isError(bytes)) {
    return await downloadFailureOutcome(bytes.error, refuseWith);
  }
  if (signal?.aborted) {
    return Result.ok(DEFERRED_AFTER_DOWNLOAD);
  }
  // Hash before the scan takes ownership of the buffer.
  const contentHash = sha256Hex(bytes.value);
  if (contentHash === link.remoteContentHash) {
    return await settleUnchanged(writer, link, remote);
  }

  const inspected = await inspectDriveItemBytes({
    surface: DRIVE_ITEM_SURFACE.pull,
    bytes: bytes.value,
    item,
  });
  if (Result.isError(inspected)) {
    return await inspectFailureOutcome(inspected.error, refuseWith);
  }
  if (signal?.aborted) {
    return Result.ok(DEFERRED_AFTER_DOWNLOAD);
  }
  // Changed content waits until nobody edits the document.
  if (writable.type === "edited") {
    return Result.ok(DEFERRED_AFTER_DOWNLOAD);
  }

  const source = {
    kind: "sharepoint",
    driveId: item.driveId,
    itemId: item.id,
    eTag,
    webUrl,
    contentHash,
  } satisfies SharepointSource;
  const moveRoom = await readRoomMove({ writer, link, writable, signal });
  if (Result.isError(moveRoom)) {
    return Result.err(moveRoom.error);
  }
  if (signal?.aborted) {
    return Result.ok(DEFERRED_AFTER_DOWNLOAD);
  }
  return await storePulledVersion({
    writer,
    link,
    remote,
    source,
    name,
    inspected: inspected.value,
    writable,
    moveRoom: moveRoom.value,
    refuseWith,
  });
};
