/**
 * Automatic edits of a linked document (applied chat edits, a bilingual
 * run's output) reach its SharePoint file before they become a version, or
 * are written nowhere. `clearLinkedAgentWrite` is the only constructor of
 * the `LinkedWriteClearance` the version writer requires of an automatic
 * edit. A document without a synced link clears at once; a synced one clears
 * only once SharePoint took the bytes on the tag the link last recorded
 * (`if-match`). The version writer confirms the clearance against the link
 * row under the document lock, so the version and the link commit together.
 * A commit that fails after the upload leaves SharePoint ahead, and the next
 * check pulls the edit in.
 */
import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_REFUSAL,
} from "@stll/api-contract/sharepoint";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeDbError } from "@/api/db/safe-db-types";
import { entities, sharepointFileLinks, workspaces } from "@/api/db/schema";
import { onMatter } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  DRIVE_ITEM_READ,
  getSharepointDriveItemIfChanged,
  type GraphAccess,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  ACCESS_REFUSED,
  type SharepointWriteRefusal,
  UPLOAD_FAILURE,
  uploadDriveItemContent,
  type UploadedDriveItem,
  writeRefusalError,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  PULL_OUTCOME,
  pullLink,
} from "@/api/handlers/sharepoint/sync/pull-link";
import {
  type PushableLink,
  readPushableLink,
  type SyncedPushableLink,
  syncedPushableLink,
} from "@/api/handlers/sharepoint/sync/push-link";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import {
  authorizeBufferWrite,
  type BufferWriteAuthority,
} from "@/api/lib/entities/buffer-write-authority";
import {
  AGENT_EDIT_REFRESH,
  AGENT_WRITE_REFUSALS,
  type AgentEditRefresh,
  type AgentWriter,
  type AgentWriteRefusalCode,
  type ClearLinkedAgentWriteOptions,
  isAgentWriteRefusalCode,
  LINKED_WRITE_CLEARANCE,
  LinkedWriteClearance,
  type LinkedWriteConfirmOptions,
  type LinkedWriteGate,
  type LinkedWriteRefusal,
  LinkedWriteRefusedError,
  type LinkedWriteSettleOptions,
  type LinkedWriteTarget,
  type RefreshBeforeAgentEditOptions,
} from "@/api/lib/entity-versions/linked-write";
import { hasOpenDocxEditSession } from "@/api/lib/entity-versions/write-file-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readFolioCollabRoomsOnReplace } from "@/api/lib/folio-collab-rooms";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const refuse = (code: AgentWriteRefusalCode): LinkedWriteRefusedError => {
  const { message, hint } = AGENT_WRITE_REFUSALS[code];
  return new LinkedWriteRefusedError({
    refusal: { type: "sharepoint", code, message, hint },
    message,
  });
};

const DOCUMENT_REFUSALS = {
  "current-version-changed":
    "The document changed since the edit was made. Nothing was written.",
  "document-too-large": `The edited document exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte size limit. Nothing was written.`,
  "edit-session-open":
    "The document is open for editing. Nothing was written; close it before automatic edits.",
  "entity-read-only": "The document is read-only. Nothing was written.",
  "unsaved-shared-edit":
    "The shared edit of the document has unsaved changes. Nothing was written; save it as a version before automatic edits.",
  "workspace-not-active":
    "The matter does not accept changes. Nothing was written.",
} as const satisfies Record<
  Extract<LinkedWriteRefusal, { type: "document" }>["code"],
  string
>;

const refuseDocument = (
  code: keyof typeof DOCUMENT_REFUSALS,
): LinkedWriteRefusedError => {
  const message = DOCUMENT_REFUSALS[code];
  return new LinkedWriteRefusedError({
    refusal: { type: "document", code, message },
    message,
  });
};

/** The writer on the matter of the document it edits. */
const onWriterMatter = (writer: AgentWriter): AgentWriter => ({
  ...writer,
  safeDb: onMatter(writer.safeDb, writer.workspaceId),
});

type Grant =
  | { type: typeof LINKED_WRITE_CLEARANCE.unlinked }
  | {
      type: typeof LINKED_WRITE_CLEARANCE.uploaded;
      linkId: SafeId<"sharepointFileLink">;
      /** The generation the clearance took before the upload. */
      generation: number;
      written: UploadedDriveItem;
      /** SHA-256 of the bytes sent; SharePoint may store others. */
      contentHash: string;
    };

/** Constructed only by `clearLinkedAgentWrite`. */
class SharepointWriteClearance extends LinkedWriteClearance {
  readonly #grant: Grant;

  constructor(target: LinkedWriteTarget, grant: Grant) {
    super(target);
    this.#grant = grant;
  }

  get type(): Grant["type"] {
    return this.#grant.type;
  }

  /**
   * Whether the link still stands as it was cleared. An uploaded edit takes
   * the link row here and records the file's new tags.
   */
  protected async confirmCleared({
    tx,
    workspaceId,
    entityId,
    entityVersionId,
    recordAuditEvent,
  }: LinkedWriteConfirmOptions): Promise<boolean> {
    const grant = this.#grant;
    switch (grant.type) {
      case LINKED_WRITE_CLEARANCE.unlinked: {
        // A link switched to synced since the clearance would never see this
        // edit as SharePoint's: refuse, and the next try uploads it.
        const link = await readPushableLink(tx, { workspaceId, entityId });
        return link?.mode !== SHAREPOINT_FILE_LINK_MODE.synced;
      }
      case LINKED_WRITE_CLEARANCE.uploaded: {
        const moved = await transition({
          tx,
          spec: TRANSITIONS.sharepointFileLinks,
          id: grant.linkId,
          options: {
            from: [SHAREPOINT_FILE_LINK_STATUS.inSync],
            to: SHAREPOINT_FILE_LINK_STATUS.inSync,
            fence: grant.generation,
            nextFence: grant.generation + 1,
            set: {
              remoteEtag: grant.written.eTag,
              remoteCtag: grant.written.cTag,
              remoteContentHash: grant.contentHash,
              seenEtag: null,
              seenAt: null,
              observedAt: null,
              failureCode: null,
            },
          },
          recordTransitionAuditEvent: async (auditTx) => {
            await recordAuditEvent(auditTx, {
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
              resourceId: entityId,
              workspaceId,
              metadata: {
                operation: "sharepoint_file_pushed",
                sharepointFileLinkId: grant.linkId,
                entityVersionId,
              },
            });
          },
        });
        return moved.type === "transitioned";
      }
      default:
        grant satisfies never;
        return panic("Unhandled linked write clearance");
    }
  }

  /** The link names the written version as the synced version. */
  async settle({
    tx,
    workspaceId,
    entityVersionId,
  }: LinkedWriteSettleOptions): Promise<void> {
    const grant = this.#grant;
    if (grant.type === LINKED_WRITE_CLEARANCE.unlinked) {
      return;
    }
    // audit: skip - completes the push `confirm` audited in this transaction
    const named = await tx
      .update(sharepointFileLinks)
      .set({ syncedVersionId: entityVersionId, updatedAt: sql`now()` })
      .where(
        and(
          eq(sharepointFileLinks.id, grant.linkId),
          eq(sharepointFileLinks.workspaceId, workspaceId),
          eq(sharepointFileLinks.generation, grant.generation + 1),
        ),
      )
      .returning({ id: sharepointFileLinks.id });
    if (named.length === 0) {
      // `confirm` holds the row since its fenced update.
      panic("A confirmed SharePoint link moved before its version was named");
    }
  }
}

type DocumentState =
  | { type: "unlinked" }
  /** The version writer would refuse the edit, so SharePoint must not take it. */
  | { type: "refused"; code: "entity-read-only" | "workspace-not-active" }
  | {
      type: "synced";
      link: SyncedPushableLink;
      currentVersionId: SafeId<"entityVersion"> | null;
      editing: boolean;
    };

type ReadDocumentStateOptions = {
  authority: BufferWriteAuthority;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  filePropertyId: SafeId<"property">;
};

/**
 * What decides whether a synced document takes the edit. The upload runs
 * before the version writer, so this repeats the writer's own refusals that
 * precede the link check: the member's authority, the matter's status and
 * the document's read-only flag.
 */
const readDocumentState = async (
  tx: Transaction,
  {
    authority,
    workspaceId,
    entityId,
    filePropertyId,
  }: ReadDocumentStateOptions,
): Promise<DocumentState> => {
  const found = await readPushableLink(tx, { workspaceId, entityId });
  const link = found === null ? null : syncedPushableLink(found);
  if (link === null) {
    return { type: "unlinked" };
  }
  await authorizeBufferWrite(authority, tx, "share");
  const document = (
    await tx
      .select({
        currentVersionId: entities.currentVersionId,
        readOnly: entities.readOnly,
        workspaceStatus: workspaces.status,
      })
      .from(entities)
      .innerJoin(workspaces, eq(workspaces.id, entities.workspaceId))
      .where(
        and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
      )
      .limit(1)
  ).at(0);
  if (
    document === undefined ||
    !workspaceAcceptsWrites(document.workspaceStatus)
  ) {
    return { type: "refused", code: "workspace-not-active" };
  }
  if (document.readOnly) {
    return { type: "refused", code: "entity-read-only" };
  }
  return {
    type: "synced",
    link,
    currentVersionId: document.currentVersionId,
    editing: await hasOpenDocxEditSession({
      tx,
      workspaceId,
      entityId,
      filePropertyId,
    }),
  };
};

/** Why a link that is not in sync with its file takes no write. */
const linkStatusRefusal = (
  status: PushableLink["status"],
): AgentWriteRefusalCode | null => {
  switch (status) {
    case SHAREPOINT_FILE_LINK_STATUS.inSync:
      return null;
    case SHAREPOINT_FILE_LINK_STATUS.remoteAhead:
    case SHAREPOINT_FILE_LINK_STATUS.pullFailed:
    case SHAREPOINT_FILE_LINK_STATUS.pushRefused:
      return SHAREPOINT_REFUSAL_CODE.remoteChanged;
    case SHAREPOINT_FILE_LINK_STATUS.pushBlocked:
      // A member's newer version waits for its own push.
      return SHAREPOINT_REFUSAL_CODE.localVersionUnsynced;
    case SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable:
      return SHAREPOINT_REFUSAL_CODE.remoteDeleted;
    case SHAREPOINT_FILE_LINK_STATUS.accessLost:
      return SHAREPOINT_REFUSAL_CODE.accessDenied;
    default:
      status satisfies never;
      return panic("Unhandled SharePoint link status");
  }
};

type PullNowOptions = {
  graphAccess: GraphAccess;
  writer: AgentWriter;
  entityId: SafeId<"entity">;
  now: Date;
};

/**
 * Brings the document up to date with its newer file, so the agent's next
 * attempt starts from it. A failed pull leaves the link for the background
 * check; it does not change the answer the caller gives.
 */
/** A pull an automatic edit started failed; the background check retries it. */
const agentEditPullFailed = failureSink({
  event: "sharepoint.agent_edit_pull_failed",
  expected: [],
});

const pullNow = async ({
  graphAccess,
  writer,
  entityId,
  now,
}: PullNowOptions): Promise<void> => {
  const { workspaceId } = writer;
  const observe = (error: unknown, phase: string): void => {
    observeFailure(error, {
      sink: agentEditPullFailed,
      ctx: { workspaceId, entityId, phase },
    });
  };
  const link = await writer.safeDb(
    async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
  );
  if (Result.isError(link)) {
    observe(link.error, "read_link");
    return;
  }
  if (link.value === null) {
    return;
  }
  const pulled = await pullLink({
    graphAccess,
    link: link.value,
    writer,
    // The refused edit wrote no version, so nothing waits under the file:
    // it is pulled as the background check pulls it.
    trigger: { type: "refresh" },
    now,
  });
  if (Result.isError(pulled)) {
    observe(pulled.error, "pull");
    return;
  }
  if (
    pulled.value.type === PULL_OUTCOME.refused ||
    pulled.value.type === PULL_OUTCOME.retry
  ) {
    observe(pulled.value.error, pulled.value.type);
  }
};

/**
 * Takes the link's generation before the upload, so a concurrent check,
 * pull or push finds the link moved and the clearance's confirm is fenced
 * on a record nobody else wrote. The claim records the write as started:
 * an upload whose version does not commit still names who wrote the file.
 */
const claimLink = async (
  writer: AgentWriter,
  link: SyncedPushableLink,
): Promise<Result<boolean, SafeDbError>> =>
  await writer.safeDb(async (tx) => {
    const taken = await tx
      .update(sharepointFileLinks)
      .set({ generation: link.generation + 1, updatedAt: sql`now()` })
      .where(
        and(
          eq(sharepointFileLinks.id, link.id),
          eq(sharepointFileLinks.workspaceId, writer.workspaceId),
          eq(sharepointFileLinks.generation, link.generation),
        ),
      )
      .returning({ id: sharepointFileLinks.id });
    if (taken.length === 0) {
      return false;
    }
    await writer.recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: link.entityId,
      workspaceId: writer.workspaceId,
      metadata: {
        operation: "sharepoint_file_push_started",
        sharepointFileLinkId: link.id,
      },
    });
    return true;
  });

const linkChangedError = (): HandlerError<409> =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.linkChanged,
    message: "The document's SharePoint link changed while the edit was saved",
  });

/** No answer says whether the file took the bytes. */
const unconfirmedWriteError = (cause: unknown): HandlerError<502> =>
  new HandlerError({
    status: 502,
    code: "upstream_unavailable",
    message:
      "SharePoint did not confirm the write, so nothing was saved here. The edit may have reached SharePoint; if it did, the next SharePoint check brings it in.",
    cause,
  });

/**
 * Clears an automatic edit for the version writer. For a synced link the
 * edit is refused, before any Graph call, unless the document's current
 * version is the one the edit was made from and the one its file holds, no
 * edit session is open, and the bytes fit a version; then they are uploaded
 * on the link's tag.
 * A file that changed in SharePoint is pulled before the refusal returns; a
 * write whose commit answer was lost fails unconfirmed and pulls nothing.
 */
export const clearLinkedAgentWrite = async ({
  writer: caller,
  entityId,
  expectedCurrentVersionId,
  filePropertyId,
  bytes,
  now,
}: ClearLinkedAgentWriteOptions): Promise<
  Result<
    LinkedWriteClearance,
    LinkedWriteRefusedError | HandlerError | SafeDbError
  >
> => {
  const writer = onWriterMatter(caller);
  const { workspaceId } = writer;
  const target = { workspaceId, entityId, expectedCurrentVersionId };
  const state = await writer.safeDb(
    async (tx) =>
      await readDocumentState(tx, {
        authority: writer.authority,
        workspaceId,
        entityId,
        filePropertyId,
      }),
  );
  if (Result.isError(state)) {
    return Result.err(state.error);
  }
  switch (state.value.type) {
    case "unlinked": {
      return Result.ok(
        new SharepointWriteClearance(target, {
          type: LINKED_WRITE_CLEARANCE.unlinked,
        }),
      );
    }
    case "refused": {
      return Result.err(refuseDocument(state.value.code));
    }
    case "synced": {
      break;
    }
    default: {
      state.value satisfies never;
      return panic("Unhandled document state");
    }
  }
  const { link, currentVersionId, editing } = state.value;
  if (Result.isError(requireSharepointSync())) {
    return Result.err(refuse(SHAREPOINT_REFUSAL_CODE.syncUnavailable));
  }
  if (editing) {
    return Result.err(refuseDocument("edit-session-open"));
  }
  if (currentVersionId !== expectedCurrentVersionId) {
    return Result.err(refuseDocument("current-version-changed"));
  }
  const statusRefusal = linkStatusRefusal(link.status);
  if (statusRefusal !== null) {
    return Result.err(refuse(statusRefusal));
  }
  if (link.syncedVersionId !== currentVersionId) {
    return Result.err(refuse(SHAREPOINT_REFUSAL_CODE.localVersionUnsynced));
  }
  // The version writer would refuse it after SharePoint took it, and the
  // next check would refuse to pull it.
  if (bytes.byteLength > FILE_SIZE_LIMIT_BYTES.document) {
    return Result.err(refuseDocument("document-too-large"));
  }
  const rooms = await readFolioCollabRoomsOnReplace({
    safeDb: writer.safeDb,
    organizationId: writer.organizationId,
    workspaceId,
    entityId,
    currentVersionId: expectedCurrentVersionId,
    signal: writer.signal,
  });
  if (Result.isError(rooms)) {
    return Result.err(rooms.error);
  }
  switch (rooms.value.type) {
    case "editing":
      return Result.err(refuseDocument("edit-session-open"));
    case "unsaved":
      return Result.err(refuseDocument("unsaved-shared-edit"));
    case "replaceable":
      break;
    default:
      rooms.value satisfies never;
      return panic("Unhandled shared edit state");
  }

  // Set when the edit may be in SharePoint. The call still fails with the
  // refusal itself.
  const upload: { unconfirmed: SharepointWriteRefusal | null } = {
    unconfirmed: null,
  };
  const uploaded = await withSharepointGraph({
    capability: "files.readwrite",
    organizationId: writer.organizationId,
    userId: writer.userId,
    safeDb: writer.safeDb,
    recordAuditEvent: writer.recordAuditEvent,
    signal: writer.signal,
    call: async (
      graphAccess,
    ): Promise<Result<Grant, SharepointGraphError | SafeDbError>> => {
      const claimed = await claimLink(writer, link);
      if (Result.isError(claimed)) {
        return Result.err(claimed.error);
      }
      if (!claimed.value) {
        return Result.err(linkChangedError());
      }
      const written = await uploadDriveItemContent({
        graphAccess,
        driveId: link.driveId,
        itemId: link.itemId,
        bytes,
        ifMatch: link.remoteEtag,
        // The version is stored only after the upload: a caller that leaves
        // must not cut the two apart.
        signal: null,
      });
      if (Result.isError(written)) {
        const failure = written.error;
        const { refusal } = failure;
        // A pull now could take an unconfirmed edit as SharePoint's.
        if (failure.type === UPLOAD_FAILURE.unconfirmed) {
          upload.unconfirmed = refusal;
        }
        switch (refusal.kind) {
          case SHAREPOINT_WRITE_REFUSAL.remoteChanged:
            if (failure.type === UPLOAD_FAILURE.refused) {
              await pullNow({ graphAccess, writer, entityId, now });
            }
            break;
          case SHAREPOINT_WRITE_REFUSAL.upstream:
          case SHAREPOINT_WRITE_REFUSAL.remoteLocked:
          case SHAREPOINT_WRITE_REFUSAL.remoteUnavailable:
          case SHAREPOINT_WRITE_REFUSAL.accessDenied:
          case SHAREPOINT_WRITE_REFUSAL.quotaExceeded:
          case ACCESS_REFUSED:
          case SHAREPOINT_WRITE_REFUSAL.throttled:
            break;
          default:
            refusal satisfies never;
            return panic("Unhandled SharePoint write refusal");
        }
        return Result.err(writeRefusalError(refusal));
      }
      return Result.ok({
        type: LINKED_WRITE_CLEARANCE.uploaded,
        linkId: link.id,
        generation: link.generation + 1,
        written: written.value,
        contentHash: sha256Hex(bytes),
      });
    },
  });
  if (Result.isError(uploaded)) {
    // No refusal may say nothing was written.
    if (upload.unconfirmed !== null) {
      return Result.err(unconfirmedWriteError(upload.unconfirmed));
    }
    const { error } = uploaded;
    return Result.err(
      HandlerError.is(error) &&
        error.code !== undefined &&
        isAgentWriteRefusalCode(error.code)
        ? refuse(error.code)
        : error,
    );
  }
  return Result.ok(new SharepointWriteClearance(target, uploaded.value));
};

/**
 * Before an agent starts editing a synced document: reads the file's tag
 * and pulls a newer file, so the edit starts from it instead of being
 * refused at the upload. A lock in SharePoint does not show here; the
 * upload still refuses it.
 */
export const refreshLinkedDocumentBeforeAgentEdit = async ({
  writer: caller,
  entityId,
  now,
}: RefreshBeforeAgentEditOptions): Promise<
  Result<AgentEditRefresh, HandlerError | SafeDbError>
> => {
  if (Result.isError(requireSharepointSync())) {
    return Result.ok(AGENT_EDIT_REFRESH.unchecked);
  }
  const writer = onWriterMatter(caller);
  const { workspaceId } = writer;
  const found = await writer.safeDb(
    async (tx) => await readPushableLink(tx, { workspaceId, entityId }),
  );
  if (Result.isError(found)) {
    return Result.err(found.error);
  }
  const link = found.value === null ? null : syncedPushableLink(found.value);
  if (link === null) {
    return Result.ok(AGENT_EDIT_REFRESH.current);
  }
  switch (link.status) {
    case SHAREPOINT_FILE_LINK_STATUS.inSync:
    case SHAREPOINT_FILE_LINK_STATUS.remoteAhead:
    case SHAREPOINT_FILE_LINK_STATUS.pullFailed:
    case SHAREPOINT_FILE_LINK_STATUS.pushRefused:
      break;
    // A blocked push waits for its own retry; the edit is refused anyway.
    case SHAREPOINT_FILE_LINK_STATUS.pushBlocked:
    case SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable:
    case SHAREPOINT_FILE_LINK_STATUS.accessLost:
      return Result.ok(AGENT_EDIT_REFRESH.unchecked);
    default:
      link.status satisfies never;
      return panic("Unhandled SharePoint link status");
  }
  const checked = await withSharepointGraph({
    capability: "files.read",
    organizationId: writer.organizationId,
    userId: writer.userId,
    safeDb: writer.safeDb,
    recordAuditEvent: writer.recordAuditEvent,
    signal: writer.signal,
    call: async (graphAccess) => {
      if (link.status === SHAREPOINT_FILE_LINK_STATUS.inSync) {
        const read = await getSharepointDriveItemIfChanged({
          graphAccess,
          driveId: link.driveId,
          itemId: link.itemId,
          ifNoneMatch: link.remoteEtag,
        });
        if (Result.isError(read)) {
          return Result.err(read.error);
        }
        if (read.value.type === DRIVE_ITEM_READ.notModified) {
          return Result.ok(AGENT_EDIT_REFRESH.current);
        }
      }
      await pullNow({ graphAccess, writer, entityId, now });
      return Result.ok(AGENT_EDIT_REFRESH.refreshed);
    },
  });
  if (Result.isError(checked)) {
    const { error } = checked;
    return HandlerError.is(error) &&
      error.code !== undefined &&
      isAgentWriteRefusalCode(error.code)
      ? Result.ok(AGENT_EDIT_REFRESH.unchecked)
      : Result.err(error);
  }
  return checked;
};

/** The SharePoint write gate, for callers that receive it from the composition root. */
export const SHAREPOINT_LINKED_WRITE_GATE = {
  refresh: refreshLinkedDocumentBeforeAgentEdit,
  clear: clearLinkedAgentWrite,
} as const satisfies LinkedWriteGate;
