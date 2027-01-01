import { panic, Result } from "better-result";
import { eq, not, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  RESOURCE_TYPE,
  resourceRef,
} from "@stll/api-contract";

import { allOf } from "@/api/db/predicates";
import type { Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  lockDesktopEditSession,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import {
  type EditSessionFileType,
  supportsBrowserEdit,
} from "@/api/lib/desktop-edit-file-types";
import { closeSessionConnections } from "@/api/lib/desktop-edit-session-notifications";
import {
  expiredOwnDesktopEditSessionTargetPredicates,
  liveDesktopEditSessionPredicates,
  openOwnDesktopEditSessionTargetPredicates,
  recoverableDocxDraft,
  resumableEditSession,
  resumableOwnDesktopEditSessionTargetPredicates,
} from "@/api/lib/desktop-edit-session-predicates";
import {
  canMemberStillEdit,
  computeTokenExpiresAt,
  createDesktopEditSessionToken,
  hashDesktopEditSessionToken,
} from "@/api/lib/desktop-edit-sessions";
import { readHeldSuggestions } from "@/api/lib/docx/suggestion-draft";
import { SHARED_EDIT_REFUSAL_MESSAGES } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import {
  type DesktopEditableFileContent,
  giveOutDraftLink,
  presignDesktopEditFileDownload,
  readCurrentDesktopEditTarget,
  readVersionDesktopEditTarget,
} from "@/api/lib/entity-versions/desktop-edit-session-utils";
import {
  READ_ONLY_DOCX_MESSAGE,
  readStoredDocxUse,
  type StoredDocxUse,
} from "@/api/lib/entity-versions/docx-edit-check";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  decideFolioCollabRoomsOnReplace,
  lockDocumentFolioCollabRooms,
  readSavedFolioCollabRooms,
} from "@/api/lib/folio-collab-rooms";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import { buildDesktopEditCheckpointCleanupIntents } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import { requireSessionCredentialIssuer } from "@/api/lib/synthetic-principal/credential-policy";

const openDesktopEditSessionBodySchema = v.object({
  entityId: resourceIdSchema("entity"),
  force: v.optional(v.boolean()),
  onExpiry: v.optional(v.literal("finalize")),
  propertyId: resourceIdSchema("property"),
  /**
   * The file on the person's screen. An edit starts from the current version
   * only, so any other file is refused. Absent where nothing is on screen (a
   * desktop hand-off) and from the phone app, which compares the versions in
   * the answer itself.
   */
  shownFieldId: v.optional(resourceIdSchema("field")),
});

type OpenDesktopEditSessionResponse = {
  baseVersionNumber: number;
  /** The current version, when the resumed edit started from an older one. */
  newerVersionNumber: number | null;
  downloadUrl: string;
  fileName: string;
  fileType: EditSessionFileType;
  lastCheckpointAt: string | null;
  resumedFromCheckpoint: boolean;
  /** AI suggestions whose text the resumed draft already holds. */
  heldSuggestions: Awaited<ReturnType<typeof readHeldSuggestions>>;
  sessionId: SafeId<"desktopEditSession">;
  sessionToken: string;
  tookOverExistingSession: boolean;
};

type OpenDesktopEditSessionHandlerProps = {
  body: v.InferOutput<typeof openDesktopEditSessionBodySchema>;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  source: SignedDownloadSource;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

const isUniqueViolationSafeDbError = (
  error: SafeDbError | HandlerError,
): boolean =>
  "cause" in error && isPgError(error.cause, PG_ERROR.UNIQUE_VIOLATION);

const readExistingOpenDesktopEditSession = async ({
  entityId,
  now,
  propertyId,
  tx,
  userId,
  workspaceId,
}: {
  entityId: SafeId<"entity">;
  now: Date;
  propertyId: SafeId<"property">;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
}) =>
  (await lockDesktopEditSession(
    tx,
    allOf(
      resumableOwnDesktopEditSessionTargetPredicates({
        entityId,
        now,
        propertyId,
        userId,
        workspaceId,
      }),
    ),
  )) ?? null;

const expireStaleOwnDesktopEditSessions = async ({
  entityId,
  now,
  organizationId,
  propertyId,
  recordAuditEvent,
  tx,
  userId,
  workspaceId,
}: {
  entityId: SafeId<"entity">;
  now: Date;
  organizationId: SafeId<"organization">;
  propertyId: SafeId<"property">;
  recordAuditEvent: AuditRecorder;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
}) => {
  // One statement: the checkpoint each expiry clears is read from the row it
  // locks, so a checkpoint committed meanwhile is owned by its intent.
  const transitionedSessions = await tx
    .update(desktopEditSessions)
    .set({
      checkpointScanWarnings: null,
      checkpointSha256Hex: null,
      checkpointSizeBytes: null,
      checkpointUpdatedAt: null,
      status: "expired",
      closedAt: now,
    })
    .where(
      allOf([
        not(recoverableDocxDraft()),
        ...expiredOwnDesktopEditSessionTargetPredicates({
          entityId,
          now,
          propertyId,
          userId,
          workspaceId,
        }),
      ]),
    )
    .returning({
      checkpointFileId: sql<SafeId<"userFile">>`old.checkpoint_file_id`,
      checkpointSizeBytes: sql<number | null>`old.checkpoint_size_bytes`,
      fileType: desktopEditSessions.fileType,
      id: desktopEditSessions.id,
    });
  if (transitionedSessions.length === 0) {
    return;
  }

  const cleanupIntents = buildDesktopEditCheckpointCleanupIntents({
    now,
    sessions: transitionedSessions.map((session) => ({
      ...session,
      organizationId,
      workspaceId,
    })),
  });
  if (cleanupIntents.length > 0) {
    // audit: skip; exact-key cleanup is atomically owned by the audited
    // open-to-expired transition and retried by the cleanup scheduler.
    await tx.insert(bufferObjectCleanupIntents).values(cleanupIntents);
  }

  await recordAuditEvent(
    tx,
    transitionedSessions.map((session) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
      resourceId: session.id,
      changes: { status: { old: "open", new: "expired" } },
      metadata: { reason: "token_expired_on_open" },
    })),
  );
};

type EditTarget = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  userId: SafeId<"user">;
};

/**
 * Locks what an edit session opens over, in the order of a version writer:
 * the matter's key, which the new session's row needs anyway, then the edit
 * locks and the document's rooms, then the session the request goes on with.
 * Null when the person's access ended while the request waited for them.
 */
const lockEditTarget = async (
  tx: Transaction,
  { organizationId, workspaceId, entityId, propertyId, userId }: EditTarget,
  sessionPredicates: Parameters<typeof allOf>[0],
) => {
  await withAggregateLock({
    tx,
    aggregate: "workspace",
    id: { id: workspaceId, organizationId },
    mode: "key share",
  });
  const rooms = await lockDocumentFolioCollabRooms(tx, {
    workspaceId,
    entityId,
    filePropertyId: propertyId,
  });
  const session = await lockDesktopEditSession(tx, allOf(sessionPredicates));
  return (await canMemberStillEdit(tx, { organizationId, userId, workspaceId }))
    ? { rooms, session }
    : null;
};

const sourceChangedError = () =>
  new HandlerError({
    status: 409,
    code: "entity_transfer_source_changed",
    retryable: true,
    message: "The source changed. Try opening it again.",
  });

const SHARED_EDIT_REFUSALS = {
  editing: SHARED_EDIT_REFUSAL_MESSAGES["edit-session-open"],
  unsaved: SHARED_EDIT_REFUSAL_MESSAGES["unsaved-shared-edit"],
};

type SharedEditRefusalOptions = Parameters<
  typeof decideFolioCollabRoomsOnReplace
>[0];

/** The version a session ends with must not leave a shared edit's text behind. */
const sharedEditRefusal = (options: SharedEditRefusalOptions) => {
  const outcome = decideFolioCollabRoomsOnReplace(options);
  return outcome.type === "replaceable"
    ? null
    : ({
        error: {
          code: "edit_session_open",
          message: SHARED_EDIT_REFUSALS[outcome.type],
          statusCode: 409,
        },
      } as const);
};

type ExistingOpenDesktopEditSession = NonNullable<
  Awaited<ReturnType<typeof readExistingOpenDesktopEditSession>>
>;

/** What an open edit started from, and what is current by now. */
const readSessionVersions = async (
  tx: Transaction,
  { baseVersionId, entityId }: ExistingOpenDesktopEditSession,
) => {
  const base = alias(entityVersions, "base_version");
  const rows = await tx
    .select({
      currentVersionId: entityVersions.id,
      readOnly: entities.readOnly,
      baseVersionNumber: base.versionNumber,
      newerVersionNumber: sql<
        number | null
      >`nullif(${entityVersions.versionNumber}, ${base.versionNumber})`,
    })
    .from(entities)
    .innerJoin(entityVersions, eq(entityVersions.id, entities.currentVersionId))
    .innerJoin(base, eq(base.id, baseVersionId))
    .where(eq(entities.id, entityId))
    .limit(1);
  return rows.at(0);
};

type SessionVersions = Awaited<ReturnType<typeof readSessionVersions>>;

/**
 * An edit that saved nothing would only end in a conflict once a newer version
 * is current. It ends here, and the next one gets its own id: a copy on a
 * computer belongs to one id, so changes made to the older version there never
 * continue on top of the newer one.
 */
const endSupersededSession = async ({
  tx,
  session,
  now,
  recordAuditEvent,
}: {
  tx: Transaction;
  session: ExistingOpenDesktopEditSession;
  now: Date;
  recordAuditEvent: AuditRecorder;
}): Promise<void> => {
  const ended = await transition({
    tx,
    spec: TRANSITIONS.desktopEditSessions,
    id: session.id,
    options: { from: ["open"], to: "cancelled", set: { closedAt: now } },
    recordTransitionAuditEvent: async (auditTx) =>
      await recordAuditEvent(auditTx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
        resourceId: session.id,
        changes: { status: { old: session.status, new: "cancelled" } },
        metadata: { reason: "superseded_without_checkpoint" },
      }),
  });
  if (ended.type !== "transitioned") {
    panic("Locked desktop edit session failed to close");
  }
};

const OLDER_VERSION_ERROR = {
  code: API_VERSION_CONFLICT_ERROR_CODE,
  message: "Open the current version to edit this document.",
  statusCode: 409,
} as const;

type ReadShownVersionOptions = {
  shownFieldId: SafeId<"field"> | undefined;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
};

type ShownVersionOfFile =
  /** The caller has no file on screen and takes the current version. */
  | { type: "notNamed" }
  | { type: "unknown" }
  | { type: "version"; versionId: SafeId<"entityVersion"> };

/** The version of this document whose file is on the person's screen. */
const readShownVersion = async ({
  shownFieldId,
  entityId,
  propertyId,
  tx,
  workspaceId,
}: ReadShownVersionOptions): Promise<ShownVersionOfFile> => {
  if (shownFieldId === undefined) {
    return { type: "notNamed" };
  }
  const rows = await tx
    .select({ versionId: entityVersions.id })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      allOf([
        eq(fields.id, shownFieldId),
        eq(fields.propertyId, propertyId),
        eq(fields.workspaceId, workspaceId),
        eq(entityVersions.entityId, entityId),
      ]),
    )
    .limit(1);
  const file = rows.at(0);
  return file === undefined
    ? { type: "unknown" }
    : { type: "version", versionId: file.versionId };
};

/** Whether an edit of `versionIds` goes on from what the person sees. */
const startsFromShown = (
  shown: ShownVersionOfFile,
  versionIds: readonly SafeId<"entityVersion">[],
): boolean =>
  shown.type === "notNamed" ||
  (shown.type === "version" && versionIds.includes(shown.versionId));

type OwnSession =
  | { type: "none" }
  | { type: "superseded"; session: ExistingOpenDesktopEditSession }
  | {
      type: "open";
      session: ExistingOpenDesktopEditSession;
      versions: SessionVersions;
    };

/** The version the person's own edit began on, and the current one since. */
const versionsOfOwnEdit = ({
  session: { baseVersionId },
  versions,
}: Extract<OwnSession, { type: "open" }>) =>
  versions === undefined
    ? [baseVersionId]
    : [baseVersionId, versions.currentVersionId];

/** The person's own edit to continue, or the one a newer version replaces. */
const takeUpOwnSession = async (
  params: Parameters<typeof expireStaleOwnDesktopEditSessions>[0],
): Promise<OwnSession> => {
  const { entityId, propertyId, tx } = params;
  await expireStaleOwnDesktopEditSessions(params);
  const session = await readExistingOpenDesktopEditSession({
    entityId,
    now: new Date(),
    propertyId,
    tx,
    userId: params.userId,
    workspaceId: params.workspaceId,
  });
  if (session === null) {
    return { type: "none" };
  }
  const versions = await readSessionVersions(tx, session);
  const newerVersionNumber = versions?.newerVersionNumber ?? null;
  if (session.checkpointUpdatedAt !== null || newerVersionNumber === null) {
    return { type: "open", session, versions };
  }
  return { type: "superseded", session };
};

const buildExistingOpenDesktopEditSessionResponse = async ({
  existingSession,
  versions,
  onExpiry,
  userId,
  organizationId,
  propertyId,
  recordAuditEvent,
  sessionToken,
  sessionTokenHash,
  source,
  tx,
  workspaceId,
}: {
  existingSession: ExistingOpenDesktopEditSession;
  versions: SessionVersions;
  onExpiry: ExistingOpenDesktopEditSession["onExpiry"];
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  propertyId: SafeId<"property">;
  recordAuditEvent: AuditRecorder;
  sessionToken: string;
  sessionTokenHash: string;
  source: SignedDownloadSource;
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
}) => {
  if (
    onExpiry === "finalize"
      ? !supportsBrowserEdit(existingSession.fileType)
      : existingSession.fileType === "pdf"
  ) {
    return {
      error: {
        statusCode: 400,
        message: "This file cannot be opened in the requested editor.",
      },
    } as const;
  }
  if (
    onExpiry === "expire" &&
    existingSession.onExpiry === "finalize" &&
    existingSession.checkpointUpdatedAt !== null
  ) {
    // A native client has no copy yet. Do not silently downgrade an
    // acknowledged browser draft before its owner finishes it.
    return {
      error: {
        statusCode: 409,
        message:
          "Finish the browser draft before opening this file on desktop.",
      },
    } as const;
  }
  if (!versions) {
    return {
      error: {
        message: "Desktop edit session is missing its base version.",
        statusCode: 409,
      },
    } as const;
  }

  const updatedSessions = await tx
    .update(desktopEditSessions)
    .set({
      onExpiry,
      takeoverRequestedBy: null,
      takeoverRequestedAt: null,
      sessionTokenHash,
      tokenExpiresAt: computeTokenExpiresAt(onExpiry),
    })
    .where(
      allOf([
        eq(desktopEditSessions.id, existingSession.id),
        ...resumableEditSession(new Date()),
      ]),
    )
    .returning({ id: desktopEditSessions.id });

  if (!updatedSessions.at(0)) {
    return null;
  }

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
    resourceId: existingSession.id,
    changes: {
      sessionTokenHash: { old: "***", new: "***" },
    },
    metadata: { reason: "resumed_existing_session" },
  });

  if (existingSession.checkpointUpdatedAt) {
    return {
      baseVersionNumber: versions.baseVersionNumber,
      newerVersionNumber: versions.newerVersionNumber,
      downloadUrl: await giveOutDraftLink(tx, {
        readSessionAuthority: ownerSyntheticSessionAuthorityReader,
        userId,
        session: existingSession,
        organizationId,
        source,
        workspaceId,
      }),
      fileName: existingSession.fileName,
      fileType: existingSession.fileType,
      lastCheckpointAt: existingSession.checkpointUpdatedAt.toISOString(),
      resumedFromCheckpoint: true,
      heldSuggestions: await readHeldSuggestions(tx, existingSession),
      sessionId: existingSession.id,
      sessionToken,
      tookOverExistingSession: true,
    } satisfies OpenDesktopEditSessionResponse;
  }

  const baseVersionTarget = await readVersionDesktopEditTarget({
    entityVersionId: existingSession.baseVersionId,
    fileType: existingSession.fileType,
    propertyId,
    tx,
    workspaceId,
  });

  if (!baseVersionTarget) {
    return {
      error: {
        message: "Desktop edit session source file is no longer available.",
        statusCode: 409,
      },
    } as const;
  }

  return {
    baseVersionNumber: versions.baseVersionNumber,
    newerVersionNumber: versions.newerVersionNumber,
    downloadUrl: await presignDesktopEditFileDownload({
      readSessionAuthority: ownerSyntheticSessionAuthorityReader,
      userId,
      fileTarget: baseVersionTarget,
      organizationId,
      source,
      workspaceId,
    }),
    fileName: baseVersionTarget.fileContent.fileName,
    fileType: existingSession.fileType,
    lastCheckpointAt: null,
    resumedFromCheckpoint: false,
    heldSuggestions: [],
    sessionId: existingSession.id,
    sessionToken,
    tookOverExistingSession: true,
  } satisfies OpenDesktopEditSessionResponse;
};

type StartEditSessionOptions = EditTarget & {
  currentTarget: NonNullable<
    Awaited<ReturnType<typeof readCurrentDesktopEditTarget>>
  >;
  onExpiry: ExistingOpenDesktopEditSession["onExpiry"];
  recordAuditEvent: AuditRecorder;
  sessionToken: string;
  sessionTokenHash: string;
  source: OpenDesktopEditSessionHandlerProps["source"];
  tx: Transaction;
};

/** Writes the new edit on the current version, and answers with its file. */
const startEditSession = async ({
  currentTarget,
  entityId,
  onExpiry,
  organizationId,
  propertyId,
  recordAuditEvent,
  sessionToken,
  sessionTokenHash,
  source,
  tx,
  userId,
  workspaceId,
}: StartEditSessionOptions) => {
  const sessionId = createSafeId<"desktopEditSession">();
  const checkpointFileId = createSafeId<"userFile">();

  await tx.insert(desktopEditSessions).values({
    baseVersionId: currentTarget.baseVersionId,
    checkpointFileId,
    createdBy: userId,
    entityId,
    fileName: currentTarget.fileContent.fileName,
    fileType: currentTarget.fileType,
    id: sessionId,
    onExpiry,
    propertyId,
    sessionTokenHash,
    tokenExpiresAt: computeTokenExpiresAt(onExpiry),
    workspaceId,
  });

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
    resourceId: sessionId,
    changes: {
      created: {
        old: null,
        new: {
          entityId,
          propertyId,
          baseVersionId: currentTarget.baseVersionId,
          fileName: currentTarget.fileContent.fileName,
          fileType: currentTarget.fileType,
        },
      },
    },
  });

  return {
    baseVersionNumber: currentTarget.baseVersionNumber,
    newerVersionNumber: null,
    downloadUrl: await presignDesktopEditFileDownload({
      readSessionAuthority: ownerSyntheticSessionAuthorityReader,
      userId,
      fileTarget: currentTarget,
      organizationId,
      source,
      workspaceId,
    }),
    fileName: currentTarget.fileContent.fileName,
    fileType: currentTarget.fileType,
    lastCheckpointAt: null,
    resumedFromCheckpoint: false,
    heldSuggestions: [],
    sessionId,
    sessionToken,
    tookOverExistingSession: false,
  } satisfies OpenDesktopEditSessionResponse;
};

export const openDesktopEditSessionHandler = async function* ({
  body: {
    entityId,
    force,
    propertyId,
    onExpiry: requestedExpiry,
    shownFieldId,
  },
  organizationId,
  recordAuditEvent,
  safeDb,
  source,
  userId,
  workspaceId,
}: OpenDesktopEditSessionHandlerProps) {
  const onExpiry = requestedExpiry ?? "expire";
  requireSessionCredentialIssuer("desktopEdit", { userId, organizationId });
  const sessionToken = createDesktopEditSessionToken({
    userId,
    organizationId,
  });
  const sessionTokenHash = hashDesktopEditSessionToken(sessionToken);
  const target = { organizationId, workspaceId, entityId, propertyId, userId };

  // Force-takeover: reassign one open session to the current user by
  // updating createdBy + session token. The previous user's next
  // checkpoint/finalize will get a 409 "taken over" response; their
  // local copy is preserved. The new user resumes from the latest
  // checkpoint. Locks one session and updates it by ID to avoid updating
  // multiple sessions if duplicates exist.
  if (force && onExpiry === "expire") {
    const takenOverSessionId = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockEditTarget(tx, target, [
          eq(desktopEditSessions.entityId, entityId),
          eq(desktopEditSessions.propertyId, propertyId),
          eq(desktopEditSessions.workspaceId, workspaceId),
          eq(desktopEditSessions.onExpiry, "expire"),
          ...liveDesktopEditSessionPredicates(new Date()),
        ]);
        // The opening below answers for access that ended meanwhile.
        const takenOver = locked?.session;
        if (!takenOver) {
          return null;
        }

        const updated = await tx
          .update(desktopEditSessions)
          .set({
            createdBy: userId,
            onExpiry,
            sessionTokenHash,
            tokenExpiresAt: computeTokenExpiresAt(onExpiry),
            takeoverRequestedBy: null,
            takeoverRequestedAt: null,
          })
          .where(
            allOf([
              eq(desktopEditSessions.id, takenOver.id),
              eq(desktopEditSessions.onExpiry, "expire"),
              // It may have lapsed while the request waited.
              ...liveDesktopEditSessionPredicates(new Date()),
            ]),
          )
          .returning({ id: desktopEditSessions.id });
        if (!updated.at(0)) {
          return null;
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
          resourceId: takenOver.id,
          changes: {
            createdBy: { old: takenOver.createdBy, new: userId },
          },
          metadata: { reason: "force_takeover" },
        });

        return takenOver.id;
      }),
    );
    if (takenOverSessionId !== null) {
      closeSessionConnections(takenOverSessionId);
    }
  }

  const savedRooms = yield* Result.await(
    readSavedFolioCollabRooms({
      safeDb,
      organizationId,
      workspaceId,
      entityId,
    }),
  );

  /** The file an editor would start from, while nobody checked it. */
  type UncheckedBase = {
    unchecked: {
      versionId: SafeId<"entityVersion">;
      fileContent: DesktopEditableFileContent;
      /** The edit's own saved text, handed out instead of the file. */
      hasSavedText: boolean;
    };
  };

  type CheckedBase = {
    versionId: SafeId<"entityVersion">;
    fileId: string;
    use: Exclude<StoredDocxUse, "read-only">;
  };

  type RunOpenSessionResult<TPending = never> = Result<
    | OpenDesktopEditSessionResponse
    | null
    | TPending
    | {
        error: {
          code?:
            | "edit_session_open"
            | "forbidden"
            | typeof API_VERSION_CONFLICT_ERROR_CODE;
          message: string;
          statusCode: 400 | 403 | 409;
        };
      },
    SafeDbError | HandlerError<409 | 422 | 503>
  >;

  type RunOpenSessionOptions = { allowInsert: boolean };

  const runOpenSessionOn = async ({
    allowInsert,
    checked,
  }: RunOpenSessionOptions & {
    checked: CheckedBase | null;
  }): Promise<RunOpenSessionResult<UncheckedBase>> => {
    const mayStartFrom = ({
      versionId,
      fileContent,
      hasSavedText,
    }: UncheckedBase["unchecked"]) =>
      checked?.versionId === versionId &&
      checked.fileId === fileContent.id &&
      (checked.use === "editable" || hasSavedText);
    const endedSessionIds: SafeId<"desktopEditSession">[] = [];
    const result = await safeDb(async (tx) => {
      const locked = await lockEditTarget(
        tx,
        target,
        openOwnDesktopEditSessionTargetPredicates(target),
      );
      if (locked === null) {
        return {
          value: {
            error: {
              code: "forbidden" as const,
              message: "Desktop edit permission was revoked.",
              statusCode: 403 as const,
            },
          },
        };
      }

      const { rooms } = locked;
      const now = new Date();
      const own = await takeUpOwnSession({
        entityId,
        now,
        organizationId,
        propertyId,
        recordAuditEvent,
        tx,
        userId,
        workspaceId,
      });

      const shownFile = { shownFieldId, entityId, propertyId };
      const shown = await readShownVersion({ ...shownFile, tx, workspaceId });
      if (own.type === "open") {
        const { session: existingSession, versions } = own;
        if (versions?.readOnly) {
          return {
            value: {
              error: {
                code: "forbidden" as const,
                message: "Desktop edit permission was revoked.",
                statusCode: 403 as const,
              },
            },
          };
        }
        // PDF editing begins on the displayed bytes. Never rotate another
        // tab's token or overwrite a checkpoint with that older view.
        if (
          shownFieldId !== undefined &&
          existingSession.fileType === "pdf" &&
          existingSession.checkpointUpdatedAt !== null &&
          (shown.type !== "version" ||
            shown.versionId !== versions?.currentVersionId ||
            (shown.versionId === existingSession.baseVersionId &&
              existingSession.tokenExpiresAt > now))
        ) {
          return { value: { error: OLDER_VERSION_ERROR } };
        }
        if (!startsFromShown(shown, versionsOfOwnEdit(own))) {
          return { value: { error: OLDER_VERSION_ERROR } };
        }
        // While a session is live nobody types in the shared edit. Once it
        // lapsed they may, and that text is theirs to save first.
        const refusal =
          existingSession.tokenExpiresAt > now
            ? null
            : sharedEditRefusal({
                rooms,
                saved: savedRooms,
                currentVersionId: existingSession.baseVersionId,
              });
        if (refusal !== null) {
          return { value: refusal };
        }
        const { baseVersionId, fileType } = existingSession;
        if (onExpiry === "finalize" && fileType === "docx") {
          const base = await readVersionDesktopEditTarget({
            entityVersionId: baseVersionId,
            fileType,
            propertyId,
            tx,
            workspaceId,
          });
          // Without its base file an edit still hands out its saved text, and
          // can make no version.
          if (base) {
            const unchecked = {
              versionId: baseVersionId,
              fileContent: base.fileContent,
              hasSavedText: existingSession.checkpointUpdatedAt !== null,
            };
            if (!mayStartFrom(unchecked)) {
              return { value: { unchecked } };
            }
          }
        }
        return {
          value: await buildExistingOpenDesktopEditSessionResponse({
            userId,
            existingSession,
            versions,
            onExpiry,
            organizationId,
            propertyId,
            recordAuditEvent,
            sessionToken,
            sessionTokenHash,
            source,
            tx,
            workspaceId,
          }),
        };
      }

      if (!allowInsert) {
        return { value: null };
      }

      const currentTarget = await readCurrentDesktopEditTarget({
        entityId,
        propertyId,
        tx,
        workspaceId,
      });

      if (
        !currentTarget ||
        (onExpiry === "finalize"
          ? !supportsBrowserEdit(currentTarget.fileType)
          : currentTarget.fileType === "pdf")
      ) {
        return {
          value: {
            error: {
              message: "Target property is not editable in this editor.",
              statusCode: 400 as const,
            },
          },
        } as const;
      }

      if (!startsFromShown(shown, [currentTarget.baseVersionId])) {
        return { value: { error: OLDER_VERSION_ERROR } };
      }

      const refusal = sharedEditRefusal({
        rooms,
        saved: savedRooms,
        currentVersionId: currentTarget.baseVersionId,
      });
      if (refusal !== null) {
        return { value: refusal };
      }
      const unchecked = {
        versionId: currentTarget.baseVersionId,
        fileContent: currentTarget.fileContent,
        hasSavedText: false,
      };
      if (
        onExpiry === "finalize" &&
        currentTarget.fileType === "docx" &&
        !mayStartFrom(unchecked)
      ) {
        return { value: { unchecked } };
      }

      // Nothing refuses this open any more, so the edit it replaces can end.
      if (own.type === "superseded") {
        const { session } = own;
        await endSupersededSession({ tx, session, now, recordAuditEvent });
        endedSessionIds.push(session.id);
      }

      return {
        value: await startEditSession({
          ...target,
          currentTarget,
          onExpiry,
          recordAuditEvent,
          sessionToken,
          sessionTokenHash,
          source,
          tx,
        }),
      };
    });

    if (Result.isError(result)) {
      if (isPgError(result.error, PG_ERROR.FOREIGN_KEY_VIOLATION)) {
        // The failed transaction has rolled back; check the scoped target again
        // before treating an unrelated reference failure as a source change.
        const currentTarget = await safeDb(
          async (tx) =>
            await readCurrentDesktopEditTarget({
              entityId,
              propertyId,
              tx,
              workspaceId,
            }),
        );
        if (Result.isError(currentTarget)) {
          return Result.err(currentTarget.error);
        }
        if (!currentTarget.value) {
          return Result.err(sourceChangedError());
        }
      }
      return Result.err(result.error);
    }

    for (const sessionId of endedSessionIds) {
      closeSessionConnections(sessionId);
    }
    return Result.ok(result.value.value);
  };

  // The file is read between two transactions, so no lock waits for storage.
  // The second one opens only on the file that was checked.
  const runOpenSession = async (
    options: RunOpenSessionOptions,
  ): Promise<RunOpenSessionResult> => {
    const first = await runOpenSessionOn({
      ...options,
      checked: null,
    });
    if (
      Result.isError(first) ||
      first.value === null ||
      !("unchecked" in first.value)
    ) {
      return first.map((value) =>
        value !== null && "unchecked" in value
          ? panic("An unchecked document was opened")
          : value,
      );
    }
    const { versionId, fileContent, hasSavedText } = first.value.unchecked;
    const checked = await readStoredDocxUse({
      fileContent,
      organizationId,
      workspaceId,
      priority: "interactive",
    });
    if (Result.isError(checked)) {
      return Result.err(checked.error);
    }
    const use = checked.value;
    if (
      use === "read-only" ||
      // Text already saved is handed out also where its file is gone.
      (use === "unavailable" && !hasSavedText)
    ) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: "entity_read_only",
          message: READ_ONLY_DOCX_MESSAGE,
        }),
      );
    }
    const second = await runOpenSessionOn({
      ...options,
      checked: { versionId, fileId: fileContent.id, use },
    });
    return second.andThen((value) =>
      value !== null && "unchecked" in value
        ? Result.err(sourceChangedError())
        : Result.ok(value),
    );
  };

  let firstAttempt = await runOpenSession({ allowInsert: true });

  // Handle unique violation: retry without insert, then with insert
  if (Result.isError(firstAttempt)) {
    const error = firstAttempt.error;
    if (isUniqueViolationSafeDbError(error)) {
      const retryResult = await runOpenSession({ allowInsert: false });
      if (Result.isError(retryResult)) {
        return Result.err(retryResult.error);
      }
      if (retryResult.value !== null) {
        firstAttempt = retryResult;
      } else {
        firstAttempt = Result.ok(null);
      }
    } else {
      return Result.err(error);
    }
  }

  let result = firstAttempt.value;

  if (result === null) {
    const retryResult = yield* Result.await(
      runOpenSession({ allowInsert: true }),
    );

    if (retryResult === null) {
      return Result.err(
        new HandlerError({
          status: 500,
          message:
            "Desktop edit session changed while opening. Please try again.",
        }),
      );
    }

    result = retryResult;
  }

  if ("error" in result) {
    return Result.err(
      new HandlerError({
        status: result.error.statusCode,
        code: result.error.code,
        message: result.error.message,
      }),
    );
  }

  return Result.ok(result);
};

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Provides working-copy URLs covered by the edit-session lifecycle audit.",
  },
  body: openDesktopEditSessionBodySchema,
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "session_token_exchange" },
} satisfies WorkspaceHandlerConfig;

const openDesktopEditSession = createSafeHandler(
  config,
  async function* ({
    body,
    safeDb,
    session,
    user,
    workspaceId,
    recordAuditEvent,
  }) {
    const result = yield* openDesktopEditSessionHandler({
      body,
      organizationId: session.activeOrganizationId,
      recordAuditEvent,
      safeDb,
      source: callerDownloadSource(session),
      userId: user.id,
      workspaceId,
    });

    broadcastWorkspaceResourceUpdated(
      workspaceId,
      resourceRef({ type: RESOURCE_TYPE.ENTITY, id: body.entityId }),
    );

    return result;
  },
);

export default openDesktopEditSession;
