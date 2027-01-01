import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { lifecycleIs } from "@/api/db/literal-comparison";
import { allOf } from "@/api/db/predicates";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import { desktopEditSessions, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { isHttpStatusResponse, status } from "@/api/http/status";
import type { HttpStatusResponse } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { isBufferIntentWorkspaceUnavailableError } from "@/api/lib/buffer-intent-reconciliation";
import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import {
  lockDesktopEditSession,
  lockWorkspaceLifecycle,
} from "@/api/lib/db/aggregate-lock";
import { desktopEditMimeTypeForFileType } from "@/api/lib/desktop-edit-file-types";
import type { DesktopEditFileType } from "@/api/lib/desktop-edit-file-types";
import { liveDesktopEditSessionPredicates } from "@/api/lib/desktop-edit-session-predicates";
import {
  authorizeDesktopEditCheckpointReplay,
  authorizeDesktopEditSession,
  canSessionCreatorStillEdit,
  computeTokenExpiresAt,
  DESKTOP_EDIT_SESSION_ENDED_CODE,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
  hashDesktopEditSessionToken,
  matchCheckpointToken,
  missingDesktopEditSessionBody,
  nextDesktopEditSessionToken,
  readLapsedDesktopEditSession,
} from "@/api/lib/desktop-edit-sessions";
import {
  DRAFT_SUGGESTIONS_MAX_LENGTH,
  parseDraftSuggestions,
  readDraftSuggestionsAnswer,
  recordDraftSuggestions,
} from "@/api/lib/docx/suggestion-draft";
import type { DraftSuggestions } from "@/api/lib/docx/suggestion-draft";
import { checkpointReply } from "@/api/lib/entities/desktop-edit-responses";
import {
  endUnsavedCopy,
  readOwnUnsavedCopy,
} from "@/api/lib/entities/unsaved-document-copies";
import {
  discardDraftFile,
  removeOwedDraftFile,
  storeDraftFile,
  takeOverDraftFile,
} from "@/api/lib/entity-versions/edit-draft-files";
import type { NewDraftFile } from "@/api/lib/entity-versions/edit-draft-files";
import { validateDesktopEditFileBuffer } from "@/api/lib/entity-versions/validate-desktop-edit-file-buffer";
import { scanFile } from "@/api/lib/file-scan/scan";
import { scanFilePartForSave } from "@/api/lib/file-scan/scan-file-for-save";
import { detectFileEncryption } from "@/api/lib/files/detect-file-encryption";
import {
  OrganizationFileUsageError,
  organizationFileUsageResponseStatus,
} from "@/api/lib/files/organization-file-usage";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";

import { heldUnsavedCopyFields } from "./unsaved-copies/schema";

const CHECKPOINT_WRITE_FAILED = failureSink({
  event: "desktop_edit.checkpoint_write_failed",
  expected: [],
});

export const hashDesktopEditCheckpoint = (buffer: ArrayBuffer): string =>
  hashSha256Hex(new Uint8Array(buffer));

export const checkpointDesktopEditSessionParamsSchema = v.object({
  sessionId: resourceIdSchema("desktopEditSession"),
});

export const checkpointDesktopEditSessionBodySchema = v.object({
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
  sessionToken: v.pipe(v.string(), v.minLength(64), v.maxLength(64)),
  // Every AI suggestion the file contains, as JSON. Checked apart from the
  // file, so a list that cannot be read never costs the text.
  suggestions: v.optional(
    v.pipe(v.string(), v.maxLength(DRAFT_SUGGESTIONS_MAX_LENGTH)),
  ),
  // The kept text of this same editor that the file contains, and up to which
  // state: storing the file ends that copy, and no other.
  ...heldUnsavedCopyFields,
});

type CheckpointDesktopEditSessionHandlerProps = {
  body: v.InferOutput<typeof checkpointDesktopEditSessionBodySchema>;
  sessionId: SafeId<"desktopEditSession">;
  request: Request;
  server: Parameters<typeof createAuditRecorder>[0]["server"];
};

type InspectCheckpointOptions = {
  buffer: ArrayBuffer;
  fileName: string;
  fileType: DesktopEditFileType;
};

const inspectCheckpoint = async ({
  buffer,
  fileName,
  fileType,
}: InspectCheckpointOptions) => {
  const validation = await validateDesktopEditFileBuffer({
    buffer,
    fileType,
  });
  if (!validation.valid) {
    return status(422, {
      message: `File validation failed: ${validation.error}`,
    });
  }

  if (fileType === "pdf") {
    const mimeType = desktopEditMimeTypeForFileType(fileType);
    const scan = await scanFilePartForSave({
      bytes: new Uint8Array(buffer),
      fileName,
      mimeType,
    });
    if (Result.isError(scan)) {
      return status(422, { message: scan.error.message });
    }
    const detection = await detectFileEncryption({
      mimeType,
      scanned: scan.value.scanned,
    });
    if (detection.status !== "known" || detection.encryption.encrypted) {
      return status(422, { message: "Expected a readable, unencrypted PDF." });
    }
    return { scanWarnings: scan.value.scanWarnings ?? null };
  }

  const scanResult = await scanFile({
    buffer: new Uint8Array(buffer),
    declaredMimeType: desktopEditMimeTypeForFileType(fileType),
    fileName,
  });

  if (Result.isError(scanResult)) {
    return status(422, {
      message: "File security scan failed.",
    });
  }

  if (scanResult.value.verdict === "reject") {
    const reasons: string[] = [];
    for (const finding of scanResult.value.findings) {
      if (finding.severity === "reject") {
        reasons.push(finding.message);
      }
    }

    return status(422, {
      message: `File rejected: ${reasons.join("; ")}`,
    });
  }

  let scanWarnings: string[] | null = null;
  if (scanResult.value.verdict === "warn") {
    scanWarnings = [];
    for (const finding of scanResult.value.findings) {
      if (finding.severity === "warn") {
        scanWarnings.push(finding.message);
      }
    }
  }

  return { scanWarnings };
};

const refuseCheckpoint = (
  refusal: Exclude<
    Awaited<ReturnType<typeof authorizeDesktopEditSession>>,
    { status: "authorized" }
  >,
) => {
  switch (refusal.status) {
    case "missing":
      return status(404, missingDesktopEditSessionBody(refusal));
    case "token-mismatch":
      return status(409, {
        code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
        message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
      });
    case "token-expired":
      return status(401, {
        code: "desktop_edit_session_token_expired",
        message:
          "Desktop edit session token has expired. Reopen the file from stella.",
      });
    case "permission-revoked":
      return status(403, {
        code: "desktop_edit_session_permission_revoked",
        message:
          "Desktop edit permission was revoked. Reopen the file from stella.",
      });
    default:
      refusal satisfies never;
      return panic("Unhandled checkpoint refusal");
  }
};

type ReadCheckpointOptions = Pick<
  CheckpointDesktopEditSessionHandlerProps,
  "body" | "sessionId"
>;

/** Accept the session, then read, hash and inspect the bytes it sent. */
const readCheckpoint = async ({
  body: { file, sessionToken, suggestions },
  sessionId,
}: ReadCheckpointOptions) => {
  const currentAuthority = await authorizeDesktopEditSession({
    sessionId,
    sessionToken,
  });
  // Only a session that may still store or answer these bytes reads them.
  if (
    currentAuthority.status !== "authorized" &&
    currentAuthority.status !== "token-mismatch"
  ) {
    return refuseCheckpoint(currentAuthority);
  }
  const buffer = await file.arrayBuffer();
  const sha256Hex = hashDesktopEditCheckpoint(buffer);
  const authorizedSession =
    currentAuthority.status === "token-mismatch"
      ? await authorizeDesktopEditCheckpointReplay({
          sessionId,
          sessionToken,
          contentSha256Hex: sha256Hex,
          suggestions,
        })
      : currentAuthority;
  if (authorizedSession.status !== "authorized") {
    return refuseCheckpoint(authorizedSession);
  }

  const canonicalMimeType = desktopEditMimeTypeForFileType(
    authorizedSession.value.fileType,
  );
  if (file.type !== canonicalMimeType) {
    return status(400, {
      message: `Checkpoint content type must be ${canonicalMimeType}.`,
    });
  }

  // Bytes sent again were inspected when they were stored, and are never
  // written again.
  const inspected =
    currentAuthority.status === "token-mismatch"
      ? null
      : await inspectCheckpoint({
          buffer,
          fileName: authorizedSession.value.fileName,
          fileType: authorizedSession.value.fileType,
        });
  if (isHttpStatusResponse(inspected)) {
    return inspected;
  }

  return {
    buffer,
    canonicalMimeType,
    inspected,
    authorizedSession,
    sha256Hex,
  };
};

type AcceptedCheckpoint = Exclude<
  Awaited<ReturnType<typeof readCheckpoint>>,
  HttpStatusResponse
> &
  Pick<CheckpointDesktopEditSessionHandlerProps, "sessionId"> & {
    sessionToken: string;
    /** As sent: part of what makes a repeated request the same one. */
    suggestions: string | undefined;
    draftSuggestions: DraftSuggestions;
  };

/** Lock the session and settle what the token still allows. */
const lockCheckpointSession = async (
  tx: Transaction,
  {
    inspected,
    authorizedSession,
    sessionId,
    sessionToken,
    sha256Hex,
    suggestions,
  }: AcceptedCheckpoint,
) => {
  await lockWorkspaceLifecycle(tx, authorizedSession.value.workspaceId);
  const workspaceRows = await tx
    .select({ status: workspaces.status })
    .from(workspaces)
    .where(eq(workspaces.id, authorizedSession.value.workspaceId))
    .limit(1)
    .for("update");
  if (!workspaceAcceptsWrites(workspaceRows.at(0)?.status)) {
    return status(409, { message: "Workspace is not active" });
  }

  const existingSession = await lockDesktopEditSession(
    tx,
    allOf([
      eq(desktopEditSessions.id, sessionId),
      ...liveDesktopEditSessionPredicates(new Date()),
      eq(desktopEditSessions.workspaceId, authorizedSession.value.workspaceId),
    ]),
  );

  // It may also have closed or lapsed while this request waited.
  if (!existingSession) {
    return refuseCheckpoint(await readLapsedDesktopEditSession(tx, sessionId));
  }
  // Access may have ended while this request waited for the lock.
  if (!(await canSessionCreatorStillEdit(tx, sessionId))) {
    return refuseCheckpoint({ status: "permission-revoked" });
  }

  const presented = matchCheckpointToken(existingSession, {
    sessionToken,
    contentSha256Hex: sha256Hex,
    suggestions,
  });
  // Bytes that skipped inspection may only be answered, never stored.
  if (
    presented.type === "mismatch" ||
    (inspected === null && presented.type !== "replay")
  ) {
    return status(409, {
      code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
      message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
    });
  }

  if (existingSession.fileType !== authorizedSession.value.fileType) {
    return status(409, {
      code: DESKTOP_EDIT_SESSION_ENDED_CODE,
      message: "Desktop edit session file type changed while checkpointing.",
    });
  }

  return { existingSession, presented };
};

type LockedSession = Exclude<
  Awaited<ReturnType<typeof lockCheckpointSession>>,
  HttpStatusResponse
>["existingSession"];

/**
 * Store the bytes in a file of their own, before any lock: no edit names it
 * yet, so a save that is refused or fails later leaves the saved text alone.
 * Null when nothing new would be stored.
 */
const storeCheckpointFile = async (
  {
    buffer,
    authorizedSession: {
      value: { organizationId, savedSha256Hex, workspaceId },
    },
    canonicalMimeType,
    inspected,
    sha256Hex,
  }: AcceptedCheckpoint,
  safeDb: SafeDb,
) => {
  if (inspected === null || savedSha256Hex === sha256Hex) {
    return null;
  }
  const stored = await storeDraftFile({
    bytes: new Uint8Array(buffer),
    mimeType: canonicalMimeType,
    organizationId,
    replacesSavedText: savedSha256Hex !== null,
    safeDb,
    sha256Hex,
    workspaceId,
  });
  if (Result.isOk(stored)) {
    return stored.value;
  }
  const { error } = stored;
  if (isBufferIntentWorkspaceUnavailableError(error)) {
    return status(409, { message: "Workspace is not active" });
  }
  return error instanceof OrganizationFileUsageError
    ? observedStatus(
        { sink: CHECKPOINT_WRITE_FAILED, cause: error },
        organizationFileUsageResponseStatus(error.reason),
        // Refused before the token was judged: the same bytes, sent before,
        // may be stored. The code tells this from bytes that are refused.
        { code: error.code, message: error.message },
      )
    : observedStatus({ sink: CHECKPOINT_WRITE_FAILED, cause: error }, 503, {
        message: "The draft could not be stored. Try again.",
      });
};

type StoreCheckpointOptions = {
  tx: Transaction;
  checkpoint: AcceptedCheckpoint;
  existingSession: LockedSession;
  /** The stored bytes; null when they were the saved ones already. */
  file: NewDraftFile | null;
  recordAuditEvent: AuditRecorder;
};

/** Consume the token and name the stored file, under the session's row lock. */
const storeCheckpoint = async ({
  tx,
  checkpoint,
  existingSession,
  file,
  recordAuditEvent,
}: StoreCheckpointOptions) => {
  const {
    buffer,
    canonicalMimeType,
    inspected,
    authorizedSession,
    sessionToken,
    sha256Hex,
    suggestions,
    draftSuggestions,
  } = checkpoint;
  const nextSessionToken = nextDesktopEditSessionToken({
    sessionId: existingSession.id,
    userId: existingSession.createdBy,
    sessionToken,
    contentSha256Hex: sha256Hex,
    suggestions,
  });
  const nextSessionTokenHash = hashDesktopEditSessionToken(nextSessionToken);

  if (existingSession.checkpointSha256Hex === sha256Hex) {
    // Unchanged content still extends the lease and consumes the token, so
    // one token never answers two requests that are not the same one.
    const nextTokenExpiresAt = computeTokenExpiresAt(
      authorizedSession.value.onExpiry,
    );
    await tx
      .update(desktopEditSessions)
      .set({
        sessionTokenHash: nextSessionTokenHash,
        tokenExpiresAt: nextTokenExpiresAt,
      })
      .where(eq(desktopEditSessions.id, existingSession.id));

    return {
      ...checkpointReply({
        checkpointedAt:
          existingSession.checkpointUpdatedAt?.toISOString() ??
          Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
        noop: true,
        rotatedSessionToken: nextSessionToken,
        // The same bytes still contain what they did when a client that names
        // nothing sends them again.
        suggestions:
          draftSuggestions.type === "absent"
            ? draftSuggestions
            : await recordDraftSuggestions({
                tx,
                session: existingSession,
                draft: draftSuggestions,
                now: new Date(),
                recordAuditEvent,
              }),
      }),
      replaced: null,
    };
  }

  // Bytes that were the saved ones when they came in are still: replacing the
  // saved text takes the token this save presented.
  const newFile =
    file ?? panic("Changed bytes were not stored before the lock");

  const checkpointedAt = new Date();

  const nextTokenExpiresAt = computeTokenExpiresAt(
    authorizedSession.value.onExpiry,
  );

  const updatedSessions = await tx
    .update(desktopEditSessions)
    .set({
      checkpointFileId: newFile.fileId,
      checkpointLinkExpiresAt: null,
      checkpointScanWarnings: inspected?.scanWarnings ?? null,
      checkpointSha256Hex: sha256Hex,
      checkpointSizeBytes: buffer.byteLength,
      checkpointUpdatedAt: checkpointedAt,
      fileName: existingSession.fileName,
      sessionTokenHash: nextSessionTokenHash,
      tokenExpiresAt: nextTokenExpiresAt,
    })
    .where(
      and(
        eq(desktopEditSessions.id, existingSession.id),
        lifecycleIs(desktopEditSessions.status, "open"),
        eq(
          desktopEditSessions.sessionTokenHash,
          existingSession.sessionTokenHash,
        ),
      ),
    )
    .returning({
      isLinkGood: sql<boolean>`COALESCE(old.checkpoint_link_expires_at > clock_timestamp(), false)`,
    });

  const updated = updatedSessions.at(0);
  if (!updated) {
    const latestSessions = await tx
      .select({
        sessionTokenHash: desktopEditSessions.sessionTokenHash,
        status: desktopEditSessions.status,
      })
      .from(desktopEditSessions)
      .where(
        and(
          eq(desktopEditSessions.id, existingSession.id),
          eq(
            desktopEditSessions.workspaceId,
            authorizedSession.value.workspaceId,
          ),
        ),
      )
      .limit(1);
    const latestSession = latestSessions.at(0);

    if (latestSession?.status === "open") {
      return status(409, {
        code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
        message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
      });
    }

    return status(409, {
      code: DESKTOP_EDIT_SESSION_ENDED_CODE,
      message: "Desktop edit session is already closed.",
    });
  }

  // Only now: a refusal above commits, and must leave the new file's removal.
  const replaced = await takeOverDraftFile(tx, {
    file: newFile,
    mimeType: canonicalMimeType,
    organizationId: authorizedSession.value.organizationId,
    replaced: {
      fileId: existingSession.checkpointFileId,
      sizeBytes: existingSession.checkpointSizeBytes,
      linkedUntil: updated.isLinkGood
        ? existingSession.checkpointLinkExpiresAt
        : null,
    },
    workspaceId: authorizedSession.value.workspaceId,
  });

  const recordedSuggestions = await recordDraftSuggestions({
    tx,
    session: existingSession,
    draft: draftSuggestions,
    now: checkpointedAt,
    recordAuditEvent,
  });

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
    resourceId: existingSession.id,
    changes: {
      checkpointSha256Hex: {
        old: existingSession.checkpointSha256Hex,
        new: sha256Hex,
      },
      checkpointSizeBytes: {
        old: existingSession.checkpointSizeBytes,
        new: buffer.byteLength,
      },
    },
    metadata: {
      fileName: existingSession.fileName,
      fileType: existingSession.fileType,
      sizeBytes: buffer.byteLength,
      sha256Hex,
    },
  });

  return {
    ...checkpointReply({
      checkpointedAt: checkpointedAt.toISOString(),
      noop: false,
      rotatedSessionToken: nextSessionToken,
      suggestions: recordedSuggestions,
    }),
    replaced,
  };
};

const COPY_CLEANUP_FAILED = failureSink({
  event: "desktop_edit.copy_cleanup_failed",
  expected: [],
});

const settleCheckpointCopy = async (
  { authorizedSession, sessionId }: AcceptedCheckpoint,
  recordAuditEvent: AuditRecorder,
  {
    copyId,
    ...state
  }: {
    copyId: SafeId<"unsavedDocumentCopy">;
    revision: number;
    propertyId: SafeId<"property">;
    noop: boolean;
  },
) => {
  const { entityId, organizationId, userId, workspaceId, scopedDb } =
    authorizedSession.value;
  const scope = {
    copyId,
    entityId,
    organizationId,
    userId: brandPersistedUserId(userId),
    workspaceId,
  };
  const settled = await Result.tryPromise({
    try: async () =>
      await scopedDb(async (tx) => {
        await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
        const hold = await requireNoHold({
          tx,
          organizationId,
          target: { type: "entity", entityId },
        });
        if (Result.isError(hold)) {
          return;
        }
        const current = await readOwnUnsavedCopy(tx, scope);
        if (current) {
          await endUnsavedCopy(tx, {
            ...scope,
            recordAuditEvent,
            current,
            decision: { reason: "checkpointed", sessionId, ...state },
          });
        }
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(settled)) {
    observeFailure(settled.error, {
      sink: COPY_CLEANUP_FAILED,
      ctx: { entityId },
    });
  }
};

export const checkpointDesktopEditSessionHandler = async ({
  body,
  sessionId,
  request,
  server,
}: CheckpointDesktopEditSessionHandlerProps) => {
  const accepted = await readCheckpoint({ body, sessionId });
  if (isHttpStatusResponse(accepted)) {
    return accepted;
  }
  const { authorizedSession } = accepted;
  const checkpoint: AcceptedCheckpoint = {
    ...accepted,
    sessionId,
    sessionToken: body.sessionToken,
    suggestions: body.suggestions,
    draftSuggestions: parseDraftSuggestions(body.suggestions),
  };
  const recordAuditEvent = createAuditRecorder({
    organizationId: authorizedSession.value.organizationId,
    workspaceId: authorizedSession.value.workspaceId,
    userId: brandPersistedUserId(authorizedSession.value.userId),
    request,
    server,
  });

  const { organizationId, scopedDb } = authorizedSession.value;
  const safeDb = safeDbFromScoped(scopedDb);
  const file = await storeCheckpointFile(checkpoint, safeDb);
  if (isHttpStatusResponse(file)) {
    return file;
  }

  let propertyId: SafeId<"property"> | undefined;
  const recordCheckpoint = async () =>
    await scopedDb(async (tx) => {
      const locked = await lockCheckpointSession(tx, checkpoint);
      if (isHttpStatusResponse(locked)) {
        return locked;
      }
      const { existingSession, presented } = locked;
      propertyId = existingSession.propertyId;
      return presented.type === "replay"
        ? {
            ...checkpointReply({
              checkpointedAt: (
                existingSession.checkpointUpdatedAt ??
                panic("A stored checkpoint has no time")
              ).toISOString(),
              noop: true,
              rotatedSessionToken: presented.rotatedSessionToken,
              suggestions: await readDraftSuggestionsAnswer(
                tx,
                existingSession,
                checkpoint.draftSuggestions,
              ),
            }),
            replaced: null,
          }
        : await storeCheckpoint({
            tx,
            checkpoint,
            existingSession,
            file,
            recordAuditEvent,
          });
    });
  // An error does not say whether the edit names the new file, so it removes
  // nothing: the removal recorded before the upload does that where it is due.
  const recorded = await recordCheckpoint();
  const isFileNamed = !isHttpStatusResponse(recorded) && !recorded.noop;
  if (file && !isFileNamed) {
    await discardDraftFile({ file, organizationId, safeDb });
  }
  if (isHttpStatusResponse(recorded)) {
    return recorded;
  }
  const { replaced, ...result } = recorded;
  // Nobody reads the older file any more: everything that reads an open edit's
  // file holds the edit's row, except a link, and one that is still good has
  // left the removal to the cleanup.
  if (replaced) {
    await removeOwedDraftFile({
      ...replaced,
      organizationId,
      workspaceId: authorizedSession.value.workspaceId,
      safeDb,
    });
  }

  // Cleanup has a separate commit. Its failure leaves an extra copy and
  // cannot roll back the metadata of an already written draft.
  const { unsavedCopyId, unsavedCopyRevision } = body;
  if (
    !result.noop &&
    propertyId &&
    unsavedCopyId &&
    unsavedCopyRevision !== undefined
  ) {
    await settleCheckpointCopy(checkpoint, recordAuditEvent, {
      copyId: unsavedCopyId,
      revision: unsavedCopyRevision,
      propertyId,
      noop: result.noop,
    });
  }

  // Only broadcast when a real checkpoint was saved (not on noop/replay)
  if (!result.noop) {
    broadcastWorkspaceResourceUpdated(
      authorizedSession.value.workspaceId,
      resourceRef({
        type: RESOURCE_TYPE.ENTITY,
        id: authorizedSession.value.entityId,
      }),
    );
  }

  return result;
};
