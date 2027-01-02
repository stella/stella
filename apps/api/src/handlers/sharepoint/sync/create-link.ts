/**
 * Saves a document that has no SharePoint file as a new file in a folder,
 * and links the document to it, kept up to date by the member who saved it.
 * An attempt row commits before the upload, so a document has one new file
 * uploading at a time. The upload fails on a name the folder already holds,
 * so it never replaces a file. When the answer was lost, the file of that
 * name is adopted only if it holds the bytes the attempt sent.
 */
import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_REFUSAL,
} from "@stll/api-contract/sharepoint";
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  entities,
  SHAREPOINT_PUSH_ATTEMPT_KIND,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointFileLinks,
  sharepointPushAttempts,
} from "@/api/db/schema";
import type { AccessWarningOutcome } from "@/api/handlers/sharepoint/access-warning";
import { linkModeAuditEvent } from "@/api/handlers/sharepoint/file-links";
import {
  downloadSharepointFile,
  type DriveChild,
  getSharepointChildByName,
  type GraphAccess,
  GraphAccessRefused,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import {
  type CreatedDriveItem,
  createDriveItemWithContent,
  recordedRefusal,
  type SharepointCreateRefusal,
  UPLOAD_FAILURE,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  type PushWriter,
  withinPushLease,
} from "@/api/handlers/sharepoint/sync/push-link";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";

export const CREATE_OUTCOME = {
  created: "created",
  /** Another save of the document is still uploading. */
  busy: "busy",
  /** The document has a link already, or gained one meanwhile. */
  linked: "linked",
  /**
   * An earlier save of another version landed and is now the document's
   * link; this save sent nothing, so its version is not in the file.
   */
  recovered: "recovered",
  /** Another request settled this save's attempt first, or the document is gone. */
  superseded: "superseded",
  /** SharePoint did not create the file; the folder is as it was. */
  refused: "refused",
} as const;

export type CreateOutcome =
  | { type: typeof CREATE_OUTCOME.created }
  | { type: typeof CREATE_OUTCOME.busy }
  | { type: typeof CREATE_OUTCOME.linked }
  | { type: typeof CREATE_OUTCOME.recovered }
  | { type: typeof CREATE_OUTCOME.superseded }
  | { type: typeof CREATE_OUTCOME.refused; refusal: SharepointCreateRefusal };

/** What a create attempt sent where. */
type CreateAttempt = {
  id: SafeId<"sharepointPushAttempt">;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  destination: DriveChild;
  /** SHA-256 of the bytes sent. */
  contentHash: string;
};

const CLAIM = {
  claimed: "claimed",
  /** A started attempt outlived its lease; its outcome is resolved first. */
  unresolved: "unresolved",
  busy: "busy",
  linked: "linked",
  /** The document is gone. */
  superseded: "superseded",
} as const;

type Claim =
  | { type: typeof CLAIM.claimed; attempt: CreateAttempt }
  | { type: typeof CLAIM.unresolved; attempt: CreateAttempt }
  | { type: typeof CLAIM.busy }
  | { type: typeof CLAIM.linked }
  | { type: typeof CLAIM.superseded };

type ClaimOptions = {
  writer: PushWriter;
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  destination: DriveChild;
  contentHash: string;
  now: Date;
};

/**
 * Records the attempt unless the document is linked or another save of it
 * is open. The started-create unique index keeps a concurrent claim out; a
 * save that claimed and settled between this claim's reads and its insert
 * left no started attempt behind, so the link is read again after it.
 */
const claimCreate = async ({
  writer,
  entityId,
  versionId,
  destination,
  contentHash,
  now,
}: ClaimOptions): Promise<Result<Claim, SafeDbError>> =>
  await writer.safeDb(async (tx): Promise<Claim> => {
    // The matter before the document, as a deletion takes them: the attempt
    // refers to both.
    await lockForWrite(tx, {
      organizationIds: [],
      workspaceIds: [writer.workspaceId],
    });
    const documents = await tx
      .select({ id: entities.id })
      .from(entities)
      .where(
        and(
          eq(entities.id, entityId),
          eq(entities.workspaceId, writer.workspaceId),
        ),
      )
      .limit(1);
    if (documents.length === 0) {
      return { type: CLAIM.superseded };
    }
    const isLinked = async () =>
      (
        await tx
          .select({ id: sharepointFileLinks.id })
          .from(sharepointFileLinks)
          .where(
            and(
              eq(sharepointFileLinks.workspaceId, writer.workspaceId),
              eq(sharepointFileLinks.entityId, entityId),
            ),
          )
          .limit(1)
      ).length > 0;
    if (await isLinked()) {
      return { type: CLAIM.linked };
    }
    const started = await tx
      .select({
        id: sharepointPushAttempts.id,
        entityVersionId: sharepointPushAttempts.entityVersionId,
        driveId: sharepointPushAttempts.driveId,
        parentItemId: sharepointPushAttempts.parentItemId,
        fileName: sharepointPushAttempts.fileName,
        contentHash: sharepointPushAttempts.contentHash,
        updatedAt: sharepointPushAttempts.updatedAt,
      })
      .from(sharepointPushAttempts)
      .where(
        and(
          eq(sharepointPushAttempts.workspaceId, writer.workspaceId),
          eq(sharepointPushAttempts.entityId, entityId),
          eq(sharepointPushAttempts.kind, SHAREPOINT_PUSH_ATTEMPT_KIND.create),
          eq(
            sharepointPushAttempts.status,
            SHAREPOINT_PUSH_ATTEMPT_STATUS.started,
          ),
        ),
      )
      .limit(1);
    const open = started.at(0);
    if (open !== undefined) {
      if (withinPushLease(open.updatedAt, now)) {
        return { type: CLAIM.busy };
      }
      const { driveId, parentItemId, fileName } = open;
      if (
        driveId === null ||
        parentItemId === null ||
        fileName === null ||
        open.contentHash === null
      ) {
        // The kind check requires them on every create attempt.
        return panic("A SharePoint create attempt has no destination");
      }
      return {
        type: CLAIM.unresolved,
        attempt: {
          id: open.id,
          entityId,
          entityVersionId: open.entityVersionId,
          destination: { driveId, parentItemId, fileName },
          contentHash: open.contentHash,
        },
      };
    }
    const attempt: CreateAttempt = {
      id: createSafeId<"sharepointPushAttempt">(),
      entityId,
      entityVersionId: versionId,
      destination,
      contentHash,
    };
    // audit: skip - the attempt is the save's own record; its outcome is audited on the document when it settles
    const inserted = await tx
      .insert(sharepointPushAttempts)
      .values({
        id: attempt.id,
        organizationId: writer.organizationId,
        workspaceId: writer.workspaceId,
        kind: SHAREPOINT_PUSH_ATTEMPT_KIND.create,
        entityId,
        entityVersionId: versionId,
        driveId: destination.driveId,
        parentItemId: destination.parentItemId,
        fileName: destination.fileName,
        contentHash,
        actorUserId: writer.userId,
      })
      .onConflictDoNothing()
      .returning({ id: sharepointPushAttempts.id });
    if (inserted.length === 0) {
      return { type: CLAIM.busy };
    }
    if (await isLinked()) {
      // audit: skip - withdraws the attempt this transaction recorded; nothing was sent
      await tx
        .delete(sharepointPushAttempts)
        .where(eq(sharepointPushAttempts.id, attempt.id));
      return { type: CLAIM.linked };
    }
    return { type: CLAIM.claimed, attempt };
  });

/** What the organization's access policy asked of the save, and the answer. */
type SaveAccessWarning = Exclude<AccessWarningOutcome, { type: "unconfirmed" }>;

type SettleCreatedOptions = {
  writer: PushWriter;
  accessWarning: SaveAccessWarning;
  attempt: CreateAttempt;
  file: CreatedDriveItem;
};

/**
 * Records a file that holds the attempt's bytes: the attempt commits, and
 * the document is linked to the file with the attempt's version synced,
 * kept up to date by the member who saved it. A confirmation the save
 * carried is audited with the link.
 */
const settleCreated = async ({
  writer,
  accessWarning,
  attempt,
  file,
}: SettleCreatedOptions): Promise<Result<CreateOutcome, SafeDbError>> =>
  await writer.safeDb(async (tx): Promise<CreateOutcome> => {
    // The matter before the attempt and the document, as a deletion takes
    // them: the link refers to all three.
    await lockForWrite(tx, {
      organizationIds: [],
      workspaceIds: [writer.workspaceId],
    });
    const committed = await transition({
      tx,
      spec: TRANSITIONS.sharepointPushAttempts,
      id: attempt.id,
      options: {
        from: [SHAREPOINT_PUSH_ATTEMPT_STATUS.started],
        to: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
        set: { pushedEtag: file.eTag, pushedCtag: file.cTag },
      },
      recordTransitionAuditEvent: async (auditTx) => {
        await writer.recordAuditEvent(auditTx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: attempt.entityId,
          workspaceId: writer.workspaceId,
          metadata: {
            operation: "sharepoint_file_created",
            entityVersionId: attempt.entityVersionId,
            driveId: attempt.destination.driveId,
            itemId: file.id,
          },
        });
      },
    });
    if (committed.type !== "transitioned") {
      return { type: CREATE_OUTCOME.superseded };
    }
    const linkId = createSafeId<"sharepointFileLink">();
    // audit: skip - the link's mode and keeper are audited below, in the same transaction
    const linked = await tx
      .insert(sharepointFileLinks)
      .values({
        id: linkId,
        organizationId: writer.organizationId,
        workspaceId: writer.workspaceId,
        entityId: attempt.entityId,
        driveId: attempt.destination.driveId,
        itemId: file.id,
        webUrl: file.webUrl,
        remoteEtag: file.eTag,
        remoteCtag: file.cTag,
        remoteContentHash: attempt.contentHash,
        syncedVersionId: attempt.entityVersionId,
        createdBy: writer.userId,
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        syncUserId: writer.userId,
        nextCheckAt: sql`now()`,
      })
      .onConflictDoNothing()
      .returning({ id: sharepointFileLinks.id });
    if (linked.length === 0) {
      // An import linked the document meanwhile; the new file stays in the
      // folder, unlinked.
      return { type: CREATE_OUTCOME.linked };
    }
    await writer.recordAuditEvent(
      tx,
      linkModeAuditEvent({
        workspaceId: writer.workspaceId,
        entityId: attempt.entityId,
        linkId,
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        syncUserId: writer.userId,
      }),
    );
    if (accessWarning.type === "confirmed") {
      await writer.recordAuditEvent(tx, accessWarning.audit);
    }
    return { type: CREATE_OUTCOME.created };
  });

type SettleRefusedOptions = {
  writer: PushWriter;
  attempt: CreateAttempt;
  refusal: SharepointCreateRefusal;
};

/** Records a save SharePoint refused; nothing else changes. */
const settleRefused = async ({
  writer,
  attempt,
  refusal,
}: SettleRefusedOptions): Promise<Result<CreateOutcome, SafeDbError>> =>
  await writer.safeDb(async (tx): Promise<CreateOutcome> => {
    // audit: skip - a refused save changes nothing in SharePoint or the document
    const settled = await transition({
      tx,
      spec: TRANSITIONS.sharepointPushAttempts,
      id: attempt.id,
      options: {
        from: [SHAREPOINT_PUSH_ATTEMPT_STATUS.started],
        to: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
        set: { errorCode: recordedRefusal(refusal) },
      },
      recordTransitionAuditEvent: async () => {
        await Promise.resolve();
      },
    });
    return settled.type === "transitioned"
      ? { type: CREATE_OUTCOME.refused, refusal }
      : { type: CREATE_OUTCOME.superseded };
  });

const FOUND = {
  own: "own",
  missing: "missing",
  other: "other",
} as const;

type FoundFile =
  | { type: typeof FOUND.own; file: CreatedDriveItem }
  | { type: typeof FOUND.missing }
  | { type: typeof FOUND.other };

type FindOwnFileOptions = {
  graphAccess: GraphAccess;
  attempt: CreateAttempt;
  /** The bytes' length when known; a file of another size is not read. */
  size: number | null;
};

/**
 * The file now holding the attempt's name, and whether it holds the
 * attempt's bytes. SharePoint may rewrite an Office file it stores, so such
 * a file is not recognised here and stays the folder's.
 */
const findOwnFile = async ({
  graphAccess,
  attempt,
  size,
}: FindOwnFileOptions): Promise<Result<FoundFile, SharepointGraphError>> => {
  const child = await getSharepointChildByName({
    graphAccess,
    ...attempt.destination,
  });
  if (Result.isError(child)) {
    return !GraphAccessRefused.is(child.error) &&
      child.error.code === SHAREPOINT_REFUSAL_CODE.notFound
      ? Result.ok({ type: FOUND.missing })
      : Result.err(child.error);
  }
  const { id, kind, webUrl, eTag, cTag } = child.value;
  // No save sends more than a document holds, so a larger file is another's
  // and is not read.
  if (
    kind !== SHAREPOINT_ITEM_KIND.file ||
    webUrl === null ||
    eTag === null ||
    (child.value.size !== null &&
      child.value.size > FILE_SIZE_LIMIT_BYTES.document) ||
    (size !== null && child.value.size !== size)
  ) {
    return Result.ok({ type: FOUND.other });
  }
  const bytes = await downloadSharepointFile({
    graphAccess,
    driveId: attempt.destination.driveId,
    itemId: id,
    maxBytes: FILE_SIZE_LIMIT_BYTES.document,
  });
  if (Result.isError(bytes)) {
    // The file grew past the limit after it was listed.
    return !GraphAccessRefused.is(bytes.error) &&
      bytes.error.code === SHAREPOINT_REFUSAL_CODE.fileTooLarge
      ? Result.ok({ type: FOUND.other })
      : Result.err(bytes.error);
  }
  return Result.ok(
    sha256Hex(bytes.value) === attempt.contentHash
      ? { type: FOUND.own, file: { id, webUrl, eTag, cTag } }
      : { type: FOUND.other },
  );
};

type ResolveStaleOptions = {
  graphAccess: GraphAccess;
  writer: PushWriter;
  accessWarning: SaveAccessWarning;
  attempt: CreateAttempt;
};

/**
 * Settles a save whose answer never came: the file of its name is adopted
 * if it holds the attempt's bytes, and the attempt is refused otherwise.
 * Null when it was refused, so the caller may save again.
 */
const resolveStaleCreate = async ({
  graphAccess,
  writer,
  accessWarning,
  attempt,
}: ResolveStaleOptions): Promise<
  Result<CreateOutcome | null, SharepointGraphError | SafeDbError>
> => {
  const found = await findOwnFile({ graphAccess, attempt, size: null });
  if (Result.isError(found)) {
    return Result.err(found.error);
  }
  switch (found.value.type) {
    case FOUND.own:
      return await settleCreated({
        writer,
        accessWarning,
        attempt,
        file: found.value.file,
      });
    case FOUND.missing:
    case FOUND.other: {
      const refusal =
        found.value.type === FOUND.missing
          ? {
              kind: SHAREPOINT_WRITE_REFUSAL.upstream,
              message: "The folder holds no file of the save's name",
            }
          : { kind: SHAREPOINT_WRITE_REFUSAL.nameTaken };
      const settled = await settleRefused({ writer, attempt, refusal });
      return settled.map(() => null);
    }
    default:
      found.value satisfies never;
      return panic("Unhandled SharePoint file lookup");
  }
};

type CreateLinkedFileOptions = {
  graphAccess: GraphAccess;
  writer: PushWriter;
  /** Checked before the save; a confirmation is audited with the link. */
  accessWarning: SaveAccessWarning;
  entityId: SafeId<"entity">;
  /** The version the member saves; at least one byte. */
  version: { id: SafeId<"entityVersion">; bytes: Uint8Array };
  destination: DriveChild;
  now: Date;
  /** Stops the upload; what it sent is still settled. */
  signal: AbortSignal | null;
};

/**
 * Saves the version as `destination` and links the document to the new
 * file. A save left open by a crash is settled first. An `unconfirmed`
 * failure may hide a landed commit, so it reads the file of that name and
 * adopts it when it holds these bytes; when that read fails, the attempt
 * stays open and the next save after its lease settles it.
 */
export const createLinkedFile = async ({
  graphAccess,
  writer,
  accessWarning,
  entityId,
  version,
  destination,
  now,
  signal,
}: CreateLinkedFileOptions): Promise<
  Result<CreateOutcome, SharepointGraphError | SafeDbError>
> => {
  const options = {
    writer,
    entityId,
    versionId: version.id,
    destination,
    contentHash: sha256Hex(version.bytes),
    now,
  };
  const first = await claimCreate(options);
  if (Result.isError(first)) {
    return Result.err(first.error);
  }
  let claim = first.value;
  if (claim.type === CLAIM.unresolved) {
    const stale = claim.attempt;
    const resolved = await resolveStaleCreate({
      graphAccess,
      writer,
      accessWarning,
      attempt: stale,
    });
    if (Result.isError(resolved)) {
      return Result.err(resolved.error);
    }
    if (resolved.value !== null) {
      return Result.ok(
        resolved.value.type === CREATE_OUTCOME.created &&
          stale.entityVersionId !== version.id
          ? { type: CREATE_OUTCOME.recovered }
          : resolved.value,
      );
    }
    const again = await claimCreate(options);
    if (Result.isError(again)) {
      return Result.err(again.error);
    }
    claim = again.value;
  }
  switch (claim.type) {
    case CLAIM.busy:
    case CLAIM.unresolved:
      return Result.ok({ type: CREATE_OUTCOME.busy });
    case CLAIM.linked:
      return Result.ok({ type: CREATE_OUTCOME.linked });
    case CLAIM.superseded:
      return Result.ok({ type: CREATE_OUTCOME.superseded });
    case CLAIM.claimed:
      break;
    default:
      claim satisfies never;
      return panic("Unhandled SharePoint create claim");
  }
  const { attempt } = claim;
  const created = await createDriveItemWithContent({
    graphAccess,
    ...destination,
    bytes: version.bytes,
    signal,
  });
  if (Result.isOk(created)) {
    return await settleCreated({
      writer,
      accessWarning,
      attempt,
      file: created.value,
    });
  }
  const { type: failure, refusal } = created.error;
  switch (failure) {
    case UPLOAD_FAILURE.refused:
      return await settleRefused({ writer, attempt, refusal });
    case UPLOAD_FAILURE.unconfirmed:
      break;
    default:
      failure satisfies never;
      return panic("Unhandled SharePoint upload failure");
  }
  const found = await findOwnFile({
    graphAccess,
    attempt,
    size: version.bytes.byteLength,
  });
  if (Result.isError(found)) {
    return Result.err(found.error);
  }
  switch (found.value.type) {
    case FOUND.own:
      return await settleCreated({
        writer,
        accessWarning,
        attempt,
        file: found.value.file,
      });
    case FOUND.missing:
      return await settleRefused({ writer, attempt, refusal });
    case FOUND.other:
      return await settleRefused({
        writer,
        attempt,
        refusal: { kind: SHAREPOINT_WRITE_REFUSAL.nameTaken },
      });
    default:
      found.value satisfies never;
      return panic("Unhandled SharePoint file lookup");
  }
};
