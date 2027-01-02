import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { allOf } from "@/api/db/predicates";
import type { Transaction } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import {
  cellMetadata,
  desktopEditSessions,
  entities,
  fields,
  workspaces,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { isHttpStatusResponse, status } from "@/api/http/status";
import { captureError } from "@/api/lib/analytics/capture";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  cleanupObjectAfterWriter,
  lockObjectCleanupIntentsForWriter,
  reserveObjectCleanupIntent,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  lockDesktopEditSession,
  lockWorkspaceLifecycle,
  retainMatterRows,
} from "@/api/lib/db/aggregate-lock";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { desktopEditMimeTypeForFileType } from "@/api/lib/desktop-edit-file-types";
import { closeSessionConnections } from "@/api/lib/desktop-edit-session-notifications";
import {
  expiredDocxDraft,
  liveDesktopEditSessionPredicates,
} from "@/api/lib/desktop-edit-session-predicates";
import {
  authorizeDesktopEditSession,
  authorizeExpiredDocxDraft,
  canSessionCreatorStillEdit,
  DESKTOP_EDIT_SESSION_ENDED_CODE,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
  hashDesktopEditSessionToken,
  isBrowserDraft,
  missingDesktopEditSessionBody,
  readFinishedDesktopEditSession,
  readLapsedDesktopEditSession,
  resolveEditVersionConflict,
} from "@/api/lib/desktop-edit-sessions";
import { DESKTOP_EDIT_DOCUMENT_SOURCE } from "@/api/lib/document-source";
import { acceptHeldSuggestions } from "@/api/lib/docx/suggestion-draft";
import { documentCommentMentionWork } from "@/api/lib/entities/comments/document-mention-work";
import { oweDocumentCommentMentions } from "@/api/lib/entities/comments/document-mentions";
import {
  finalizedReply,
  noChangesReply,
} from "@/api/lib/entities/desktop-edit-responses";
import { keepDocumentName } from "@/api/lib/entities/document-file-name";
import { endEditsKeepingText } from "@/api/lib/entities/end-edits";
import {
  CELL_COMPANION_BATCH,
  planCellCompanions,
} from "@/api/lib/entity-versions/cell-companions";
import {
  findDesktopEditableFileForProperty,
  readVersionDesktopEditTarget,
} from "@/api/lib/entity-versions/desktop-edit-session-utils";
import {
  READ_ONLY_DOCX_MESSAGE,
  readStoredDocxUse,
} from "@/api/lib/entity-versions/docx-edit-check";
import {
  keepWhileLinked,
  removeOwedDraftFile,
} from "@/api/lib/entity-versions/edit-draft-files";
import type { OwedDraftFile } from "@/api/lib/entity-versions/edit-draft-files";
import { CARRIED_FIELD_COLUMNS } from "@/api/lib/entity-versions/field-clone-policy";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import { validateDesktopEditFileBuffer } from "@/api/lib/entity-versions/validate-desktop-edit-file-buffer";
import { versionDiffWork } from "@/api/lib/entity-versions/version-diff-work";
import {
  buildVersionStamp,
  cloneFieldsForRevision,
  nextEntityVersionNumber,
} from "@/api/lib/entity-versions/version-utils";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  enqueuePdfDerivativeOrMarkFailed,
  startFileDerivativeAfterCommit,
} from "@/api/lib/file-derivative-queue";
import type { DocxLightPriority } from "@/api/lib/file-scan/docx-parser-host";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  officeFileEncryption,
  pdfCheckpointEncryption,
} from "@/api/lib/files/detect-file-encryption";
import {
  allocateFileObject,
  fileContentWithMintedObject,
} from "@/api/lib/files/file-object-ids";
import { pdfDerivativeStateForFile } from "@/api/lib/files/gotenberg";
import {
  organizationFileUsageResponseStatus,
  writeOrganizationFile,
} from "@/api/lib/files/organization-file-usage";
import { storedDocumentBytes } from "@/api/lib/files/stored-document-bytes";
import { createFileKey } from "@/api/lib/files/utils";
import {
  decideFolioCollabRoomsOnReplace,
  lockDocumentFolioCollabRooms,
  moveSavedFolioCollabRooms,
  readSavedFolioCollabRooms,
} from "@/api/lib/folio-collab-rooms";
import type { FolioCollabRoomsOnReplace } from "@/api/lib/folio-collab-rooms";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import {
  OBJECT_READ_TIMEOUT_MS,
  readS3ObjectBounded,
  S3_OBJECT_WRITE_CERTAINTY,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import type { S3ObjectWriteCertainty } from "@/api/lib/s3";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { scheduleDesktopEditCheckpointCleanup } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import {
  processExtraction,
  requestNativeExtractionRun,
} from "@/api/lib/search/process-extraction";
import { touchMatterActivity } from "@/api/lib/workspaces/matter-activity";

const cleanupFailure = failureSink({
  event: "desktop_edit.finalize_cleanup_failed",
  expected: [],
});

const FINALIZE_FAILED = failureSink({
  event: "desktop_edit.finalize_failed",
  expected: [],
});

/** Why a draft cannot become the next version, by the shared edits' state. */
const DIVERGED_BY = {
  editing: {
    closeReason: "shared_edit_open",
    retained:
      "Someone is working in the shared edit of this file. Your draft was retained.",
    closed:
      "Someone is working in the shared edit of this file. Your local copy is preserved. Add your changes to the shared edit, or open the file again once everyone has left it.",
  },
  unsaved: {
    closeReason: "shared_edit_unsaved",
    retained:
      "The shared edit of this file has changes that are in no version. Your draft was retained.",
    closed:
      "The shared edit of this file has changes that are in no version. Your local copy is preserved. Save the shared edit as a version in stella, then add your changes to it.",
  },
  replaceable: {
    closeReason: "base_version_diverged",
    retained: "The file changed while editing. Your draft was retained.",
    closed:
      "This file changed in stella while you were editing. Your local copy is preserved.",
  },
} satisfies Record<
  FolioCollabRoomsOnReplace["type"],
  { closeReason: string; retained: string; closed: string }
>;

export const hashFinalizedDesktopEditBytes = (
  storedBytes: Uint8Array,
): string => hashSha256Hex(storedBytes);

export const finalizeDesktopEditSessionParamsSchema = v.object({
  sessionId: resourceIdSchema("desktopEditSession"),
});

export const finalizeDesktopEditSessionBodySchema = v.object({
  onConflict: v.optional(v.literal("discard")),
  sessionToken: v.pipe(v.string(), v.minLength(64), v.maxLength(64)),
});

type FinalizeDesktopEditSessionHandlerProps = {
  body: v.InferOutput<typeof finalizeDesktopEditSessionBodySchema>;
  sessionId: SafeId<"desktopEditSession">;
  request: Request;
  server: Parameters<typeof createAuditRecorder>[0]["server"];
};

export const finalizeDesktopEditSessionHandler = async ({
  body: { sessionToken, onConflict },
  sessionId,
  request,
  server,
}: FinalizeDesktopEditSessionHandlerProps) => {
  const answer = await finalizeSession({
    type: "client",
    onConflict,
    sessionId,
    request,
    server,
    tokenHash: hashDesktopEditSessionToken(sessionToken),
    authorizedSession: await authorizeDesktopEditSession({
      sessionId,
      sessionToken,
    }),
  });
  // A session that is no longer open, whether it closed before this request or
  // while it waited for the lock, answers its own finish again. A discard is
  // an explicit decision about one draft and is never answered twice.
  if (
    !isHttpStatusResponse(answer) ||
    answer.code !== 404 ||
    onConflict !== undefined
  ) {
    return answer;
  }
  const finished = await readFinishedDesktopEditSession({
    sessionId,
    sessionToken,
    now: new Date(),
  });
  return finished ?? answer;
};

export const finalizeExpiredDocxDraft = async (
  draft: Parameters<typeof authorizeExpiredDocxDraft>[0] & {
    signal: AbortSignal;
  },
  db: Parameters<typeof authorizeExpiredDocxDraft>[1],
) =>
  await finalizeSession({
    ...draft,
    authorizedSession: await authorizeExpiredDocxDraft(draft, db),
  });

type FinalizeSessionOptions = {
  sessionId: SafeId<"desktopEditSession">;
  tokenHash: string;
  authorizedSession: Awaited<ReturnType<typeof authorizeDesktopEditSession>>;
} & (
  | ({ type: "client"; onConflict: "discard" | undefined } & Pick<
      FinalizeDesktopEditSessionHandlerProps,
      "request" | "server"
    >)
  | { type: "expiry"; cutoff: Date; signal: AbortSignal }
);

const finalizationAudit = (
  options: FinalizeSessionOptions,
  session: Extract<
    FinalizeSessionOptions["authorizedSession"],
    { status: "authorized" }
  >["value"],
) => {
  const bindings = {
    organizationId: session.organizationId,
    workspaceId: session.workspaceId,
    userId: brandPersistedUserId(session.userId),
  };
  const recordAuditEvent =
    options.type === "client"
      ? createAuditRecorder({
          ...bindings,
          request: options.request,
          server: options.server,
        })
      : createBackgroundAuditRecorder({
          ...bindings,
          execution: {
            performer: {
              type: "service",
              id: "desktop-edit-session-expiry",
              name: "Desktop edit session expiry",
            },
            trigger: { type: "system", source: "desktop-edit-session-expiry" },
          },
        });

  return { recordAuditEvent, bindings };
};

const PERMISSION_REVOKED_BODY = {
  code: "desktop_edit_session_permission_revoked",
  message: "Desktop edit permission was revoked. Reopen the file from stella.",
} as const;

const PERMISSION_REVOKED = {
  ...PERMISSION_REVOKED_BODY,
  statusCode: 403,
} as const;

const TOKEN_EXPIRED_BODY = {
  code: "desktop_edit_session_token_expired",
  message:
    "Desktop edit session token has expired. Reopen the file from stella.",
} as const;

type StartedFromEditableOptions = {
  sessionId: SafeId<"desktopEditSession">;
  safeDb: SafeDb;
  priority: DocxLightPriority;
  session: Extract<
    FinalizeSessionOptions["authorizedSession"],
    { status: "authorized" }
  >["value"];
};

/**
 * Whether the draft of one of stella's editors may become a version: an edit
 * opened before its document was checked may have started from one that is
 * read-only. Word and other apps write their own files and are not asked. A
 * session keeps its base version, so the answer holds until it is locked.
 */
const startedFromEditableDocx = async ({
  sessionId,
  safeDb,
  priority,
  session,
}: StartedFromEditableOptions): Promise<
  Result<boolean, SafeDbError | HandlerError<503>>
> => {
  if (
    session.fileType !== "docx" ||
    !isBrowserDraft(session) ||
    session.savedSha256Hex === null
  ) {
    return Result.ok(true);
  }
  const { fileType, organizationId, workspaceId } = session;
  const base = await safeDb(async (tx) => {
    const row = await tx.query.desktopEditSessions.findFirst({
      where: { id: { eq: sessionId }, workspaceId: { eq: workspaceId } },
      columns: { baseVersionId: true, propertyId: true },
    });
    return row?.baseVersionId
      ? await readVersionDesktopEditTarget({
          entityVersionId: row.baseVersionId,
          fileType,
          propertyId: row.propertyId,
          tx,
          workspaceId,
        })
      : null;
  });
  if (Result.isError(base)) {
    return Result.err(base.error);
  }
  // The finish itself answers for a base that is gone.
  if (base.value === null) {
    return Result.ok(true);
  }
  const use = await readStoredDocxUse({
    fileContent: base.value.fileContent,
    organizationId,
    workspaceId,
    priority,
  });
  return use.map((value) => value === "editable");
};

const checkpointEncryption = (
  mimeType: ReturnType<typeof desktopEditMimeTypeForFileType>,
) =>
  mimeType === PDF_MIME_TYPE
    ? pdfCheckpointEncryption()
    : officeFileEncryption(mimeType);

const finalizeSession = async (options: FinalizeSessionOptions) => {
  const { sessionId, authorizedSession, tokenHash } = options;

  if (authorizedSession.status === "missing") {
    return status(404, missingDesktopEditSessionBody(authorizedSession));
  }

  if (authorizedSession.status === "token-mismatch") {
    return status(409, {
      code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
      message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
    });
  }

  if (authorizedSession.status === "token-expired") {
    return status(401, TOKEN_EXPIRED_BODY);
  }

  if (authorizedSession.status === "permission-revoked") {
    return status(403, PERMISSION_REVOKED_BODY);
  }

  const canonicalMimeType = desktopEditMimeTypeForFileType(
    authorizedSession.value.fileType,
  );
  const safeDb = safeDbFromScoped(authorizedSession.value.scopedDb);
  const savedRooms = await readSavedFolioCollabRooms({
    safeDb,
    organizationId: authorizedSession.value.organizationId,
    workspaceId: authorizedSession.value.workspaceId,
    entityId: authorizedSession.value.entityId,
  });
  if (Result.isError(savedRooms)) {
    return observedStatus(
      { sink: FINALIZE_FAILED, cause: savedRooms.error },
      503,
      {
        message: "The document's shared edits could not be read. Try again.",
      },
    );
  }
  const publishable = await startedFromEditableDocx({
    sessionId,
    safeDb,
    priority: options.type === "client" ? "interactive" : "background",
    session: authorizedSession.value,
  });
  if (Result.isError(publishable)) {
    return observedStatus(
      { sink: FINALIZE_FAILED, cause: publishable.error },
      503,
      {
        message: "The document could not be checked. Try again.",
      },
    );
  }
  const sourceFileId = allocateFileObject();
  const sourceKey = createFileKey({
    fileId: sourceFileId,
    mimeType: canonicalMimeType,
    organizationId: authorizedSession.value.organizationId,
    workspaceId: authorizedSession.value.workspaceId,
  });
  const reservation = await reserveObjectCleanupIntent({
    objectKey: sourceKey,
    organizationId: authorizedSession.value.organizationId,
    workspaceId: authorizedSession.value.workspaceId,
    safeDb,
  });
  if (Result.isError(reservation)) {
    return status(409, { message: "Desktop edit storage is unavailable." });
  }
  const intentId = reservation.value;
  let writeState: S3ObjectWriteCertainty | "never-written" = "never-written";
  let checkpointToDelete: OwedDraftFile | null = null;
  let shouldRollbackUploadedKeys = true;

  const deleteCheckpointIfPresent = async (
    checkpoint: OwedDraftFile | null,
  ) => {
    if (checkpoint === null) {
      return;
    }
    await removeOwedDraftFile({
      ...checkpoint,
      organizationId: authorizedSession.value.organizationId,
      workspaceId: authorizedSession.value.workspaceId,
      safeDb,
    });
  };

  const deleteUploadedKey = async (uploadedKey: string) => {
    const result = Result.flatten(
      await Result.tryPromise({
        try: async () =>
          await deleteOrganizationFileWithSignal(
            uploadedKey,
            AbortSignal.timeout(10_000),
          ),
        catch: (error: unknown) => error,
      }),
    );
    if (Result.isError(result)) {
      captureError(
        result.error,
        handlerErrorContext("entities.deleteUploadedKey.result_error", {
          rollbackKey: uploadedKey,
          sessionId,
        }),
      );
    }
    return Result.isOk(result);
  };

  const { recordAuditEvent, bindings } = finalizationAudit(
    options,
    authorizedSession.value,
  );
  const request =
    options.type === "client" ? options.request : { signal: options.signal };
  const lockFinalization = async (
    tx: Parameters<typeof holdMemberAccessOnTx>[0],
  ) => {
    if (options.type === "expiry") {
      // A scheduled publication must hold the creator's current authority
      // through commit, including a revocation racing the initial read.
      const access = await holdMemberAccessOnTx(tx, {
        organizationId: bindings.organizationId,
        userId: bindings.userId,
        workspaceIds: [bindings.workspaceId],
        matterMode: "key and update",
      });
      if (
        access.type !== "held" ||
        !access.workspaceIds.includes(bindings.workspaceId)
      ) {
        return { error: PERMISSION_REVOKED } as const;
      }
    }
    await lockWorkspaceLifecycle(tx, authorizedSession.value.workspaceId);
    const workspaceRows = await tx
      .select({ status: workspaces.status })
      .from(workspaces)
      .where(eq(workspaces.id, authorizedSession.value.workspaceId))
      .limit(1)
      .for("update");
    if (workspaceRows.length > 0) {
      retainMatterRows(tx, [authorizedSession.value.workspaceId]);
    }
    if (!workspaceAcceptsWrites(workspaceRows.at(0)?.status)) {
      return {
        error: { message: "Workspace is not active", statusCode: 409 },
      } as const;
    }
    // Between the matter and the document, the order of a version writer, and
    // before the session, the order in which a withdrawn version takes them.
    const rooms = await lockDocumentFolioCollabRooms(tx, {
      workspaceId: authorizedSession.value.workspaceId,
      entityId: authorizedSession.value.entityId,
    });

    const editSession = await lockDesktopEditSession(
      tx,
      and(
        eq(desktopEditSessions.id, sessionId),
        options.type === "expiry"
          ? expiredDocxDraft(options.cutoff)
          : allOf(liveDesktopEditSessionPredicates(new Date())),
        eq(
          desktopEditSessions.workspaceId,
          authorizedSession.value.workspaceId,
        ),
      ),
    );

    if (!editSession) {
      const lapsed = await readLapsedDesktopEditSession(tx, sessionId);
      switch (lapsed.status) {
        case "token-expired":
          return { error: { ...TOKEN_EXPIRED_BODY, statusCode: 401 as const } };
        case "permission-revoked":
          return { error: PERMISSION_REVOKED };
        case "missing":
          return {
            error: {
              ...missingDesktopEditSessionBody(lapsed),
              statusCode: 404 as const,
            },
          };
        default:
          lapsed satisfies never;
          return panic("Unhandled end of a desktop edit");
      }
    }
    const lockedEntities = await tx
      .select({
        currentVersionId: entities.currentVersionId,
        docSequence: entities.docSequence,
        id: entities.id,
      })
      .from(entities)
      .where(
        and(
          eq(entities.id, editSession.entityId),
          eq(entities.workspaceId, authorizedSession.value.workspaceId),
        ),
      )
      .for("update");
    // Access may have ended while this step waited for the locks above.
    if (!(await canSessionCreatorStillEdit(tx, sessionId))) {
      return { error: PERMISSION_REVOKED } as const;
    }

    if (editSession.sessionTokenHash !== tokenHash) {
      return {
        error: {
          code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
          message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
          statusCode: 409,
        },
      } as const;
    }

    if (editSession.status !== "open") {
      return {
        error: {
          code: DESKTOP_EDIT_SESSION_ENDED_CODE,
          message: "Desktop edit session is already closed.",
          statusCode: 409,
        },
      } as const;
    }

    if (editSession.fileType !== authorizedSession.value.fileType) {
      return {
        error: {
          message: "Desktop edit session file type changed while finalizing.",
          statusCode: 409,
        },
      } as const;
    }

    return { editSession, entity: lockedEntities.at(0), rooms };
  };

  type LockedEditSession = Extract<
    Awaited<ReturnType<typeof lockFinalization>>,
    { rooms: unknown }
  >["editSession"];
  type ClosedCheckpointSession = Pick<
    LockedEditSession,
    "checkpointFileId" | "checkpointSizeBytes" | "fileType"
  >;

  /** The version the draft was opened on, and its file in that version. */
  const readBase = async (
    tx: Transaction,
    editSession: Pick<
      LockedEditSession,
      "baseVersionId" | "entityId" | "propertyId"
    >,
  ) => {
    const baseVersion = await tx.query.entityVersions.findFirst({
      where: {
        entityId: { eq: editSession.entityId },
        id: { eq: editSession.baseVersionId },
        workspaceId: { eq: authorizedSession.value.workspaceId },
      },
      columns: {
        versionNumber: true,
      },
      with: {
        fields: { columns: CARRIED_FIELD_COLUMNS },
      },
    });
    const baseFileTarget =
      baseVersion === undefined
        ? null
        : findDesktopEditableFileForProperty({
            fieldEntries: baseVersion.fields,
            propertyId: editSession.propertyId,
          });
    return { baseVersion, baseFileTarget };
  };

  /** The proof that deletes a closed session's checkpoint if nothing else can. */
  const leaveCheckpointCleanup = async (
    tx: Transaction,
    session: ClosedCheckpointSession,
    now: Date,
  ) =>
    await scheduleDesktopEditCheckpointCleanup(tx, {
      now,
      sessions: [
        {
          checkpointFileId: session.checkpointFileId,
          checkpointSizeBytes: session.checkpointSizeBytes,
          fileType: session.fileType,
          organizationId: authorizedSession.value.organizationId,
          workspaceId: authorizedSession.value.workspaceId,
        },
      ],
    });

  /**
   * Ends the locked session without a version, for the audited reason; answers
   * the cleanup records its checkpoint is left with.
   */
  const cancelSession = async (
    tx: Transaction,
    {
      session,
      closedAt,
      reason,
    }: {
      session: ClosedCheckpointSession &
        Pick<LockedEditSession, "id" | "status">;
      closedAt: Date;
      reason: string;
    },
  ): Promise<SafeId<"pendingUpload">[]> => {
    let intentIds: SafeId<"pendingUpload">[] = [];
    const closed = await transition({
      tx,
      spec: TRANSITIONS.desktopEditSessions,
      id: session.id,
      options: {
        from: ["open"],
        to: "cancelled",
        set: { closedAt },
      },
      recordTransitionAuditEvent: async (auditTx) => {
        intentIds = await leaveCheckpointCleanup(auditTx, session, closedAt);
        await recordAuditEvent(auditTx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
          resourceId: session.id,
          changes: {
            status: { old: session.status, new: "cancelled" },
          },
          metadata: { reason },
        });
      },
    });
    switch (closed.type) {
      case "transitioned":
        return intentIds;
      case "stale":
        return panic("Locked desktop edit session failed to close");
      default:
        closed satisfies never;
        return panic("Unhandled desktop edit session transition");
    }
  };

  /** The answer to a finish that leaves the draft as it is; null for others. */
  const refuseDraft = async (
    tx: Transaction,
    {
      conflict,
      session,
      sharedEdit,
    }: {
      conflict: ReturnType<typeof resolveEditVersionConflict>;
      session: LockedEditSession;
      sharedEdit: keyof typeof DIVERGED_BY;
    },
  ) => {
    switch (conflict) {
      case "stale":
        return {
          message: "The conflicting draft changed.",
          statusCode: 409,
        } as const;
      case "retain":
        return {
          code: "desktop_edit_session_draft_diverged",
          message: DIVERGED_BY[sharedEdit].retained,
          statusCode: 409,
        } as const;
      case "keep": {
        // The edit ends, so the document is free for the next person.
        const { organizationId, workspaceId } = authorizedSession.value;
        const events = await endEditsKeepingText({
          tx,
          organizationId,
          workspaceId,
          where: eq(desktopEditSessions.id, session.id),
          reason: "read_only_base",
          actorUserId: bindings.userId,
          now: new Date(),
        });
        await recordAuditEvent(tx, events);
        return {
          code: "entity_read_only",
          message: `${READ_ONLY_DOCX_MESSAGE} Your draft was kept.`,
          statusCode: 409,
        } as const;
      }
      case "cancel":
      case "continue":
      case "discard":
        return null;
      default:
        conflict satisfies never;
        return panic("Unhandled draft conflict");
    }
  };

  /** Ends an edit that has a copy elsewhere; a browser draft stays open. */
  const refuseWithoutBaseFile = async (
    tx: Transaction,
    session: LockedEditSession,
  ) => {
    const error = {
      message: "Desktop edit session source file is no longer available.",
      statusCode: 409,
    } as const;
    if (isBrowserDraft(session)) {
      return error;
    }
    await cancelSession(tx, {
      session,
      closedAt: new Date(),
      reason: "base_file_missing",
    });
    return { ...error, code: DESKTOP_EDIT_SESSION_ENDED_CODE } as const;
  };

  try {
    // The session + entity FOR UPDATE locks are deliberately held across the
    // checkpoint S3 read, OOXML validation, and source-object write below.
    // This keeps new-version creation atomic: the base version's fields and
    // the entity's currentVersionId are read and committed under one lock, so
    // a concurrent in-app field edit or checkpoint cannot interleave. Moving
    // the I/O out of the transaction (read/validate/write first, re-verify
    // under a second lock) was evaluated and rejected: it silently dropped
    // concurrent in-app field edits and turned a raced second finalize into a
    // 500 instead of a clean 409, for only a marginal lock-duration win on
    // this low-frequency, single-entity path.
    const result = await authorizedSession.value.scopedDb(async (tx) => {
      const locked = await lockFinalization(tx);
      if (locked.error !== undefined) {
        return { error: locked.error } as const;
      }
      const { editSession, entity, rooms } = locked;
      if (
        editSession.checkpointSha256Hex === null ||
        editSession.checkpointSizeBytes === null ||
        editSession.checkpointUpdatedAt === null
      ) {
        await cancelSession(tx, {
          session: editSession,
          closedAt: new Date(),
          reason: "no_checkpoint",
        });

        return noChangesReply();
      }

      if (!entity) {
        return {
          error: {
            message: "Entity not found.",
            statusCode: 404,
          },
        } as const;
      }

      const { baseVersion, baseFileTarget } = await readBase(tx, editSession);
      const matchesBase =
        editSession.checkpointSha256Hex ===
        baseFileTarget?.fileContent.sha256Hex;

      const roomOutcome = decideFolioCollabRoomsOnReplace({
        rooms,
        saved: savedRooms.value,
        currentVersionId: entity.currentVersionId,
      });
      // A draft that changed nothing writes no version over the shared edit.
      const sharedEdit = matchesBase ? "replaceable" : roomOutcome.type;
      const conflict = resolveEditVersionConflict({
        session: editSession,
        currentVersionId: entity.currentVersionId,
        sharedEdit,
        onConflict: options.type === "client" ? options.onConflict : undefined,
        publishable: matchesBase || publishable.value,
      });
      const refusal = await refuseDraft(tx, {
        conflict,
        session: editSession,
        sharedEdit,
      });
      if (refusal) {
        return { error: refusal } as const;
      }

      const checkpointKey = createFileKey({
        fileId: editSession.checkpointFileId,
        mimeType: canonicalMimeType,
        organizationId: authorizedSession.value.organizationId,
        workspaceId: authorizedSession.value.workspaceId,
      });

      // Closing the session lets the shared edit be opened and saved again.
      if (conflict !== "continue") {
        const closedAt = new Date();
        const intentIds = await cancelSession(tx, {
          session: editSession,
          closedAt,
          reason:
            conflict === "discard"
              ? "divergent_draft_discarded"
              : DIVERGED_BY[sharedEdit].closeReason,
        });
        if (conflict === "discard") {
          checkpointToDelete = await keepWhileLinked(tx, {
            sessionId: editSession.id,
            file: { objectKey: checkpointKey, intentIds },
          });
          return noChangesReply();
        }

        return {
          error: {
            code: DESKTOP_EDIT_SESSION_ENDED_CODE,
            message: DIVERGED_BY[sharedEdit].closed,
            statusCode: 409,
          },
        } as const;
      }

      if (
        !baseVersion ||
        !baseFileTarget ||
        baseFileTarget.fileType !== editSession.fileType
      ) {
        return { error: await refuseWithoutBaseFile(tx, editSession) } as const;
      }

      if (matchesBase) {
        const intentIds = await cancelSession(tx, {
          session: editSession,
          closedAt: new Date(),
          reason: "checkpoint_matches_base",
        });

        checkpointToDelete = await keepWhileLinked(tx, {
          sessionId: editSession.id,
          file: { objectKey: checkpointKey, intentIds },
        });

        return noChangesReply();
      }
      if (roomOutcome.type !== "replaceable") {
        return panic("A changed draft continued over a held shared edit");
      }

      // oxlint-disable-next-line no-network-in-transaction/no-network-in-transaction -- The session lock keeps the checkpoint bytes consistent with the recorded hash.
      const checkpointBytes = await readS3ObjectBounded({
        bucket: envBase.S3_BUCKET,
        key: checkpointKey,
        maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument,
        signal: AbortSignal.any([
          request.signal,
          AbortSignal.timeout(OBJECT_READ_TIMEOUT_MS),
        ]),
      });
      const checkpointBuffer =
        checkpointBytes.buffer instanceof ArrayBuffer &&
        checkpointBytes.byteOffset === 0 &&
        checkpointBytes.byteLength === checkpointBytes.buffer.byteLength
          ? checkpointBytes.buffer
          : checkpointBytes.slice().buffer;

      const validation = await validateDesktopEditFileBuffer({
        buffer: checkpointBuffer,
        checkpointHash: editSession.checkpointSha256Hex,
        fileType: editSession.fileType,
      });
      if (!validation.valid) {
        return {
          error: {
            message: `File validation failed: ${validation.error}`,
            statusCode: 422 as const,
          },
        } as const;
      }

      // MAX over all versions (incl. tombstoned) under the session + entity
      // locks, not baseVersion + 1: after a delete tombstones the latest version
      // and promotes currentVersionId backward, base + 1 would reuse the
      // withdrawn number. See nextEntityVersionNumber.
      const nextVersionNumber = await nextEntityVersionNumber(tx, {
        entityId: editSession.entityId,
        workspaceId: authorizedSession.value.workspaceId,
      });

      const workspace = await tx.query.workspaces.findFirst({
        where: {
          id: { eq: authorizedSession.value.workspaceId },
        },
        columns: {
          reference: true,
        },
      });

      const nextVersionStamp = buildVersionStamp({
        docSequence: entity.docSequence,
        versionNumber: nextVersionNumber,
        workspaceReference:
          workspace?.reference ??
          panic("Workspace not found for finalized desktop edit session"),
      });

      // The file Word opened came from clean stored bytes, so the checkpoint
      // normally carries nothing. It carries a reference when the editor pasted
      // a stamped download over it, and that must not become this version's
      // stored bytes.
      const { bytes: storedBytes, strippedArchive } =
        await storedDocumentBytes(checkpointBuffer);
      const storedSha256Hex =
        strippedArchive === null
          ? editSession.checkpointSha256Hex
          : hashFinalizedDesktopEditBytes(storedBytes);
      const storedSizeBytes = storedBytes.byteLength;

      const nextVersionId = createSafeId<"entityVersion">();
      const encryption = checkpointEncryption(canonicalMimeType);
      await lockObjectCleanupIntentsForWriter(tx, [intentId]);

      if (!isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")) {
        writeState = S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN;
        // oxlint-disable-next-line no-network-in-transaction/no-network-in-transaction -- Hold the session, entity and cleanup locks until the new version is published.
        writeState = await writeS3ObjectWithRetry(
          {
            contentType: canonicalMimeType,
            data: storedBytes,
            key: sourceKey,
          },
          { type: "cleanup-intent", intent: intentId },
        );
      } else {
        const fileWrite = await writeOrganizationFile({
          organizationId: authorizedSession.value.organizationId,
          objectKey: sourceKey,
          sizeBytes: storedSizeBytes,
          content: storedBytes,
          write: async ({ content, objectKey }) => {
            writeState = S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN;
            return await writeS3ObjectWithRetry(
              {
                contentType: canonicalMimeType,
                data: content,
                key: objectKey,
              },
              { type: "cleanup-intent", intent: intentId },
            );
          },
        });
        if (Result.isError(fileWrite)) {
          return {
            error: {
              code: fileWrite.error.code,
              message: fileWrite.error.message,
              statusCode: organizationFileUsageResponseStatus(
                fileWrite.error.reason,
              ),
              cause: fileWrite.error,
            },
          } as const;
        }
        writeState = fileWrite.value;
      }

      await insertEntityVersion(tx, {
        entityId: editSession.entityId,
        id: nextVersionId,
        source: DESKTOP_EDIT_DOCUMENT_SOURCE,
        stamp: nextVersionStamp.stamp,
        versionNumber: nextVersionNumber,
        workspaceId: authorizedSession.value.workspaceId,
      });

      const completeFinalization = async (auditTx: typeof tx) => {
        const clonedFields = cloneFieldsForRevision({
          currentFields: baseVersion.fields,
          entityVersionId: nextVersionId,
          propertyId: editSession.propertyId,
          replacementContent: fileContentWithMintedObject({
            encryption,
            fileName: editSession.fileName,
            id: sourceFileId,
            mimeType: canonicalMimeType,
            pdfFileId: null,
            pdfDerivative: pdfDerivativeStateForFile({
              encrypted: encryption.encrypted,
              mimeType: canonicalMimeType,
            }),
            sha256Hex: storedSha256Hex,
            sizeBytes: storedSizeBytes,
            type: "file",
            version: 1,
            ...(editSession.checkpointScanWarnings !== null && {
              scanWarnings: editSession.checkpointScanWarnings,
            }),
          }),
          workspaceId: authorizedSession.value.workspaceId,
        });

        const insertedFields = await auditTx
          .insert(fields)
          .values(clonedFields)
          .returning({ id: fields.id, propertyId: fields.propertyId });
        // A cell a member locked stays locked across the edit; the edited
        // file's own cell describes new bytes.
        const companions = await planCellCompanions({
          tx: auditTx,
          kind: "desktop-edit",
          sourceWorkspaceId: authorizedSession.value.workspaceId,
          targetWorkspaceId: authorizedSession.value.workspaceId,
          versions: [
            {
              sourceVersionId: editSession.baseVersionId,
              targetVersionId: nextVersionId,
            },
          ],
          replacedPropertyIds: [editSession.propertyId],
        });
        for (const rows of chunkItems(
          companions.metadata,
          CELL_COMPANION_BATCH,
        )) {
          await auditTx.insert(cellMetadata).values(rows);
        }

        const nextField = insertedFields.find(
          (field) => field.propertyId === editSession.propertyId,
        );

        await auditTx
          .update(entities)
          .set({
            lastEditedBy: authorizedSession.value.userId,
            currentVersionId: nextVersionId,
            updatedAt: new Date(),
          })
          .where(eq(entities.id, editSession.entityId));

        await touchMatterActivity({
          tx: auditTx,
          workspaceId: authorizedSession.value.workspaceId,
          at: new Date(),
        });

        await requestNativeExtractionRun({
          entityId: editSession.entityId,
          tx: auditTx,
        });
        if (editSession.fileType === "docx") {
          await oweWork(auditTx, {
            kind: "version_diff",
            sourceId: nextVersionId,
            organizationId: authorizedSession.value.organizationId,
            payload: {
              entityId: editSession.entityId,
              versionId: nextVersionId,
              workspaceId: authorizedSession.value.workspaceId,
              userId: brandPersistedUserId(authorizedSession.value.userId),
            },
          });
          await oweDocumentCommentMentions(auditTx, {
            entityId: editSession.entityId,
            propertyId: editSession.propertyId,
            versionId: nextVersionId,
            startedFromVersionId: editSession.baseVersionId,
            workspaceId: authorizedSession.value.workspaceId,
            organizationId: authorizedSession.value.organizationId,
            roomId: null,
            intents: editSession.commentMentionIntents,
            sourceId: nextVersionId,
          });
        }

        await recordAuditEvent(auditTx, [
          {
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
            resourceId: nextVersionId,
            changes: {
              created: {
                old: null,
                new: {
                  entityId: editSession.entityId,
                  versionNumber: nextVersionNumber,
                  fileName: editSession.fileName,
                  fileType: editSession.fileType,
                  sha256Hex: storedSha256Hex,
                  sizeBytes: storedSizeBytes,
                },
              },
            },
            metadata: {
              source: "desktop_edit_session",
              desktopEditSessionId: editSession.id,
              fileType: editSession.fileType,
            },
          },
          {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            resourceId: editSession.entityId,
            changes: {
              currentVersionId: {
                old: editSession.baseVersionId,
                new: nextVersionId,
              },
            },
          },
          {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
            resourceId: editSession.id,
            changes: {
              status: { old: editSession.status, new: "finalized" },
              finalizedVersionId: { old: null, new: nextVersionId },
            },
          },
        ]);
        await keepDocumentName(auditTx, {
          workspaceId: authorizedSession.value.workspaceId,
          entityId: editSession.entityId,
          previousVersionId: editSession.baseVersionId,
          recordAuditEvent,
        });
        await moveSavedFolioCollabRooms({
          tx: auditTx,
          rooms: roomOutcome.move,
          versionId: nextVersionId,
          organizationId: authorizedSession.value.organizationId,
          workspaceId: authorizedSession.value.workspaceId,
          recordAuditEvent,
        });

        return (
          nextField?.id ??
          panic("Finalized desktop edit session field was not inserted")
        );
      };
      let finalizedFieldId:
        Awaited<ReturnType<typeof completeFinalization>> | undefined;

      const finalized = await transition({
        tx,
        spec: TRANSITIONS.desktopEditSessions,
        id: editSession.id,
        options: {
          from: ["open"],
          to: "finalized",
          set: {
            closedAt: new Date(),
            finalizedVersionId: nextVersionId,
            commentMentionIntents: null,
          },
        },
        recordTransitionAuditEvent: async (auditTx) => {
          finalizedFieldId = await completeFinalization(auditTx);
          await acceptHeldSuggestions({
            tx: auditTx,
            session: editSession,
            userId: brandPersistedUserId(authorizedSession.value.userId),
            now: new Date(),
            recordAuditEvent,
          });
        },
      });
      switch (finalized.type) {
        case "transitioned":
          break;
        case "stale":
          return panic("Locked desktop edit session failed to finalize");
        default:
          finalized satisfies never;
          return panic("Unhandled desktop edit session transition");
      }

      const finalizedFileFieldId =
        finalizedFieldId ??
        panic("Finalized desktop edit session did not complete its field");

      await retirePublishedObjectCleanupIntentsInTransaction({
        tx,
        intentIds: [intentId],
      });
      checkpointToDelete = await keepWhileLinked(tx, {
        sessionId: editSession.id,
        file: {
          objectKey: checkpointKey,
          intentIds: await leaveCheckpointCleanup(tx, editSession, new Date()),
        },
      });

      return finalizedReply({
        entityId: editSession.entityId,
        fieldId: finalizedFileFieldId,
        fileType: editSession.fileType,
        versionId: nextVersionId,
        versionNumber: nextVersionNumber,
      });
    });

    if ("error" in result) {
      await deleteCheckpointIfPresent(checkpointToDelete);

      return observedStatus(
        {
          sink: FINALIZE_FAILED,
          cause: "cause" in result.error ? result.error.cause : result.error,
        },
        result.error.statusCode,
        {
          ...("code" in result.error && { code: result.error.code }),
          message: result.error.message,
        },
      );
    }

    shouldRollbackUploadedKeys = result.outcome !== "finalized";

    await deleteCheckpointIfPresent(checkpointToDelete);

    broadcastWorkspaceResourceUpdated(
      authorizedSession.value.workspaceId,
      resourceRef({
        type: RESOURCE_TYPE.ENTITY,
        id: authorizedSession.value.entityId,
      }),
    );
    closeSessionConnections(sessionId);

    if (result.outcome === "finalized") {
      await processExtraction(result.entityId).catch((error: unknown) => {
        captureError(
          error,
          handlerErrorContext("desktopEdit.processExtraction", {
            entityId: result.entityId,
          }),
        );
      });

      const mimeType = desktopEditMimeTypeForFileType(result.fileType);
      startFileDerivativeAfterCommit({
        enqueue: enqueuePdfDerivativeOrMarkFailed,
        file: {
          encrypted: checkpointEncryption(mimeType).encrypted,
          entityId: result.entityId,
          fieldId: result.fieldId,
          mimeType,
          organizationId: authorizedSession.value.organizationId,
          userId: brandPersistedUserId(authorizedSession.value.userId),
          workspaceId: authorizedSession.value.workspaceId,
        },
        context: handlerErrorContext("desktopEdit.enqueuePdfDerivative", {
          entityId: result.entityId,
          fieldId: result.fieldId,
          mimeType,
        }),
      });

      if (result.fileType === "docx") {
        startOwedWork(versionDiffWork, { sourceId: result.versionId });
        startOwedWork(documentCommentMentionWork, {
          sourceId: result.versionId,
        });
      }
    }

    return result;
  } finally {
    // Unpublished attempts retain cleanup, including refusals and no changes.
    if (shouldRollbackUploadedKeys) {
      const settled = await cleanupObjectAfterWriter({
        safeDb,
        intentId,
        writeState,
        deleteObject: async () => await deleteUploadedKey(sourceKey),
      });
      if (Result.isError(settled)) {
        observeFailure(settled.error, {
          sink: cleanupFailure,
          ctx: { entityId: authorizedSession.value.entityId },
        });
      }
    }
  }
};
