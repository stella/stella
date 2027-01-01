import { and, eq, isNull, sql } from "drizzle-orm";
import { createHmac, timingSafeEqual } from "node:crypto";

import { DESKTOP_HANDOFF_LIFETIME_SECONDS } from "@stll/api-contract/desktop-handoff";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  workspaces,
} from "@/api/db/schema";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type EditSessionFileType,
  supportsBrowserEdit,
} from "@/api/lib/desktop-edit-file-types";
import {
  expiredDocxDraft,
  liveDesktopEditSessionPredicates,
} from "@/api/lib/desktop-edit-session-predicates";
import {
  finalizedReply,
  noChangesReply,
} from "@/api/lib/entities/desktop-edit-responses";
import {
  createOpaqueToken,
  hashOpaqueToken,
} from "@/api/lib/entities/opaque-tokens";
import { canWriteWorkspaceEntities } from "@/api/lib/entities/workspace-entity-write-access";
import type { FolioCollabRoomsOnReplace } from "@/api/lib/folio-collab-rooms";
import { createRootScopedDb } from "@/api/lib/root-scoped-db";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { requireSessionCredentialIssuer } from "@/api/lib/synthetic-principal/credential-policy";
import type { CredentialPrincipal } from "@/api/lib/synthetic-principal/credential-policy";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

type AuthorizedDesktopEditSession = {
  onExpiry: typeof desktopEditSessions.$inferSelect.onExpiry;
  entityId: SafeId<"entity">;
  fileName: string;
  fileType: EditSessionFileType;
  organizationId: SafeId<"organization">;
  /**
   * Request scope for the session's creator, pinned to the session's
   * workspace. Open one short transaction per read or renewal; a stream must
   * not hold one for its lifetime.
   */
  scopedDb: ScopedDb;
  /** Of the text saved last; null while the edit has saved nothing. */
  savedSha256Hex: string | null;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

type DesktopEditSessionAuthorizationResult =
  | {
      status: "authorized";
      value: AuthorizedDesktopEditSession;
    }
  | {
      status: "missing";
      /** A session goes only with its document: moved, deleted, or its matter. */
      reason: "document-removed" | "ended";
    }
  | {
      status: "token-expired";
    }
  | {
      status: "token-mismatch";
    }
  | {
      status: "permission-revoked";
    };

/** Session tokens expire after 24 hours. Each checkpoint extends by this amount.
 *  Fixed-duration TTL, not calendar math — `addDays` would make expiry drift
 *  by an hour across a DST transition. */
export const SESSION_TOKEN_TTL_MS = DAY_IN_MS;

// The native app keeps its own copy. A browser without a live events
// connection should promptly stop blocking another editor after a crash.
export const BROWSER_EDIT_LEASE_MS = 2 * 60_000;
export const computeTokenExpiresAt = (
  onExpiry: AuthorizedDesktopEditSession["onExpiry"],
) =>
  new Date(
    Temporal.Now.instant().epochMilliseconds +
      (onExpiry === "finalize" ? BROWSER_EDIT_LEASE_MS : SESSION_TOKEN_TTL_MS),
  );

export const createDesktopEditSessionToken = (
  principal: CredentialPrincipal,
) => {
  requireSessionCredentialIssuer("desktopEdit", principal);
  return createOpaqueToken();
};

export const hashDesktopEditSessionToken = hashOpaqueToken;

/** Both sides are SHA-256 hashes, so a length difference reveals nothing. */
const sameSessionTokenHash = (stored: string, presented: string): boolean => {
  const storedBytes = Buffer.from(stored);
  const presentedBytes = Buffer.from(presented);
  return (
    storedBytes.byteLength === presentedBytes.byteLength &&
    timingSafeEqual(storedBytes, presentedBytes)
  );
};

/** Names the field order and encoding below; change them together. */
const NEXT_TOKEN_ENCODING = "checkpoint-token/v1";

type NextSessionTokenInput = {
  sessionId: SafeId<"desktopEditSession">;
  userId: string;
  sessionToken: string;
  contentSha256Hex: string;
  /** What the request said its bytes contain, exactly as sent. */
  suggestions?: string | undefined;
};

/**
 * The token a checkpoint hands out in exchange for the one it was sent. It is
 * computed, not random, so a client that never received the reply gets the
 * same token again by repeating the request, and nothing but its hash is
 * stored. Every other transfer of a session (open, takeover) mints a random
 * token, which no earlier token leads to.
 */
export const nextDesktopEditSessionToken = ({
  sessionId,
  userId,
  sessionToken,
  contentSha256Hex,
  suggestions,
}: NextSessionTokenInput): string => {
  requireSessionCredentialIssuer("desktopEdit", { userId });
  const hmac = createHmac(
    "sha256",
    deriveSigningKey("desktopEditSessionToken"),
  );
  for (const part of [
    NEXT_TOKEN_ENCODING,
    sessionId,
    userId,
    sessionToken,
    contentSha256Hex,
    ...(suggestions === undefined ? [] : [suggestions]),
  ]) {
    const bytes = Buffer.from(part, "utf-8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.byteLength);
    hmac.update(length).update(bytes);
  }
  return hmac.digest("hex");
};

type CheckpointedSession = Pick<
  typeof desktopEditSessions.$inferSelect,
  "id" | "createdBy" | "checkpointSha256Hex" | "sessionTokenHash"
>;

/**
 * What a checkpoint request is to the session's stored state: `current` may
 * write, `replay` is the last stored checkpoint sent again under the token it
 * consumed and may only be answered. A session that moved to someone else, or
 * on to another checkpoint, matches neither.
 */
export const matchCheckpointToken = (
  session: CheckpointedSession,
  {
    sessionToken,
    contentSha256Hex,
    suggestions,
  }: Pick<
    NextSessionTokenInput,
    "sessionToken" | "contentSha256Hex" | "suggestions"
  >,
):
  | { type: "current" }
  | { type: "replay"; rotatedSessionToken: string }
  | { type: "mismatch" } => {
  if (
    sameSessionTokenHash(
      session.sessionTokenHash,
      hashDesktopEditSessionToken(sessionToken),
    )
  ) {
    return { type: "current" };
  }
  if (session.checkpointSha256Hex !== contentSha256Hex) {
    return { type: "mismatch" };
  }
  const rotatedSessionToken = nextDesktopEditSessionToken({
    sessionId: session.id,
    userId: session.createdBy,
    sessionToken,
    contentSha256Hex,
    suggestions,
  });
  return sameSessionTokenHash(
    session.sessionTokenHash,
    hashDesktopEditSessionToken(rotatedSessionToken),
  )
    ? { type: "replay", rotatedSessionToken }
    : { type: "mismatch" };
};

export const DESKTOP_EDIT_SESSION_LIVENESS_REFRESH_INTERVAL_MS =
  SESSION_TOKEN_TTL_MS / 4;

/**
 * Extend a live session's token, in the session's own scoped transaction (see
 * {@link authorizeDesktopEditSession}). The creator, token and liveness
 * predicates still decide which row moves; the scope only bounds where it can
 * be.
 */
export const refreshDesktopEditSessionLiveness = async (
  tx: Pick<Transaction, "update">,
  {
    sessionId,
    sessionToken,
    userId,
  }: {
    sessionId: SafeId<"desktopEditSession">;
    sessionToken: string;
    userId: SafeId<"user">;
  },
): Promise<boolean> => {
  const sessionTokenHash = hashDesktopEditSessionToken(sessionToken);

  const updatedSessions = await tx
    .update(desktopEditSessions)
    .set({
      tokenExpiresAt: sql`case when ${desktopEditSessions.onExpiry} = 'finalize'
        then ${computeTokenExpiresAt("finalize").toISOString()}::timestamptz
        else ${computeTokenExpiresAt("expire").toISOString()}::timestamptz end`,
    })
    .where(
      allOf([
        eq(desktopEditSessions.id, sessionId),
        eq(desktopEditSessions.createdBy, userId),
        eq(desktopEditSessions.sessionTokenHash, sessionTokenHash),
        ...liveDesktopEditSessionPredicates(new Date()),
      ]),
    )
    .returning({ id: desktopEditSessions.id });

  return updatedSessions.at(0) !== undefined;
};

/** Handoff tokens are only for browser-to-desktop launch. */
export const DESKTOP_EDIT_HANDOFF_TTL_MS =
  DESKTOP_HANDOFF_LIFETIME_SECONDS * 1000;

export const computeDesktopEditHandoffExpiresAt = () =>
  new Date(
    Temporal.Now.instant().epochMilliseconds + DESKTOP_EDIT_HANDOFF_TTL_MS,
  );

export const createDesktopEditHandoffToken = (
  principal: CredentialPrincipal,
) => {
  requireSessionCredentialIssuer("desktopHandoff", principal);
  return createOpaqueToken();
};

export const hashDesktopEditHandoffToken = hashDesktopEditSessionToken;

export const DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE =
  "desktop_edit_session_taken_over";
export const DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE =
  "Desktop editing moved to another device. This local copy is preserved.";

/**
 * The edit is over and no retry can change that. The app sets its local copy
 * aside on this code alone, so an answer that may still change never carries it.
 */
export const DESKTOP_EDIT_SESSION_ENDED_CODE = "desktop_edit_session_ended";

/** The 404 body of a desktop edit; the app reads the code to say why it ended. */
export const missingDesktopEditSessionBody = ({
  reason,
}: Extract<DesktopEditSessionAuthorizationResult, { status: "missing" }>) =>
  reason === "document-removed"
    ? {
        code: "desktop_edit_session_document_removed",
        message: "The document was moved or is no longer available.",
      }
    : {
        code: DESKTOP_EDIT_SESSION_ENDED_CODE,
        message: "Desktop edit session not found.",
      };

/** Why an edit that was live a moment ago is not, once its lock is reached. */
export const readLapsedDesktopEditSession = async (
  tx: Pick<Transaction, "select">,
  sessionId: SafeId<"desktopEditSession">,
): Promise<
  Extract<
    DesktopEditSessionAuthorizationResult,
    { status: "missing" | "permission-revoked" | "token-expired" }
  >
> => {
  const session = await readSessionWithCreatorAccess(tx, sessionId);
  // A kept draft outlives its document, and then names none.
  if (!session || session.entityId === null) {
    return { status: "missing", reason: "document-removed" };
  }
  return session.status === "open"
    ? { status: "token-expired" }
    : readEndedDesktopEditSession(session);
};

type CreatorAccess = Parameters<typeof canWriteWorkspaceEntities>[0];

/**
 * An edit that ended without being finished may have left text on the
 * computer. Whoever can no longer write in the matter cannot upload it there.
 */
const readEndedDesktopEditSession = (
  session: CreatorAccess & {
    status: typeof desktopEditSessions.$inferSelect.status;
  },
) =>
  session.status === "finalized" || canWriteWorkspaceEntities(session)
    ? ({ status: "missing", reason: "ended" } as const)
    : ({ status: "permission-revoked" } as const);

type AuthorizeDesktopEditSessionOptions = {
  sessionId: SafeId<"desktopEditSession">;
  sessionToken: string;
};

export const authorizeDesktopEditSession = async (
  options: AuthorizeDesktopEditSessionOptions,
): Promise<DesktopEditSessionAuthorizationResult> => {
  const authorization = await authorizeDesktopEditSessionWithDb(
    options,
    rootDb,
  );
  return authorization;
};

export const authorizeDesktopEditSessionWithDb = async (
  { sessionId, sessionToken }: AuthorizeDesktopEditSessionOptions,
  db: Pick<Transaction, "select">,
): Promise<DesktopEditSessionAuthorizationResult> =>
  await authorizeSession(
    {
      sessionId,
      type: "client",
      tokenHash: hashDesktopEditSessionToken(sessionToken),
    },
    db,
  );

/**
 * Admits a checkpoint sent again after its reply was lost. The same liveness
 * and access checks apply as to a current token; the caller must match the
 * request again under the session's row lock before it answers.
 */
export const authorizeDesktopEditCheckpointReplay = async (
  options: Omit<Extract<SessionAuthority, { type: "replay" }>, "type">,
): Promise<DesktopEditSessionAuthorizationResult> => {
  const authorization = await authorizeSession(
    { ...options, type: "replay" },
    rootDb,
  );
  return authorization;
};

type SessionAuthority = { sessionId: SafeId<"desktopEditSession"> } & (
  | { type: "client"; tokenHash: string }
  | { type: "expiry"; tokenHash: string; cutoff: Date }
  | ({ type: "replay" } & Pick<
      NextSessionTokenInput,
      "sessionToken" | "contentSha256Hex" | "suggestions"
    >)
);

const holdsSessionToken = (
  session: CheckpointedSession,
  authority: SessionAuthority,
): boolean =>
  authority.type === "replay"
    ? matchCheckpointToken(session, authority).type !== "mismatch"
    : sameSessionTokenHash(session.sessionTokenHash, authority.tokenHash);

export const authorizeExpiredDocxDraft = async (
  options: Extract<SessionAuthority, { type: "expiry" }>,
  db: Pick<Transaction, "select">,
) => await authorizeSession(options, db);

const authorizeSession = async (
  authority: SessionAuthority,
  db: Pick<Transaction, "select">,
): Promise<DesktopEditSessionAuthorizationResult> => {
  const { sessionId } = authority;

  const rows = await db
    .select({
      id: desktopEditSessions.id,
      checkpointSha256Hex: desktopEditSessions.checkpointSha256Hex,
      createdBy: desktopEditSessions.createdBy,
      entityId: desktopEditSessions.entityId,
      fileName: desktopEditSessions.fileName,
      onExpiry: desktopEditSessions.onExpiry,
      fileType: desktopEditSessions.fileType,
      organizationId: workspaces.organizationId,
      organizationRole: member.role,
      sessionStatus: desktopEditSessions.status,
      sessionTokenHash: desktopEditSessions.sessionTokenHash,
      tokenExpiresAt: desktopEditSessions.tokenExpiresAt,
      reachesMatter: memberReachesMatterSql(
        {
          organizationId: workspaces.organizationId,
          userId: desktopEditSessions.createdBy,
        },
        desktopEditSessions.workspaceId,
      ),
      workspaceId: desktopEditSessions.workspaceId,
    })
    .from(desktopEditSessions)
    .innerJoin(workspaces, eq(desktopEditSessions.workspaceId, workspaces.id))
    .leftJoin(
      member,
      and(
        eq(member.userId, desktopEditSessions.createdBy),
        eq(member.organizationId, workspaces.organizationId),
      ),
    )
    .where(
      and(
        eq(desktopEditSessions.id, sessionId),
        authority.type === "expiry"
          ? expiredDocxDraft(authority.cutoff)
          : undefined,
      ),
    )
    .limit(1);

  const session = rows.at(0);
  // A kept draft outlives its document, and then names none.
  if (!session || session.entityId === null) {
    return { status: "missing", reason: "document-removed" };
  }
  if (session.sessionStatus !== "open") {
    return authority.type === "client" && holdsSessionToken(session, authority)
      ? readEndedDesktopEditSession({
          organizationRole: session.organizationRole,
          reachesMatter: session.reachesMatter,
          status: session.sessionStatus,
        })
      : { status: "missing", reason: "ended" };
  }

  if (!holdsSessionToken(session, authority)) {
    return {
      status: "token-mismatch",
    };
  }

  if (authority.type !== "expiry" && session.tokenExpiresAt < new Date()) {
    return {
      status: "token-expired",
    };
  }

  if (
    !canWriteWorkspaceEntities({
      organizationRole: session.organizationRole,
      reachesMatter: session.reachesMatter,
    })
  ) {
    return {
      status: "permission-revoked",
    };
  }

  const userId = brandPersistedUserId(session.createdBy);

  return {
    status: "authorized",
    value: {
      entityId: session.entityId,
      fileName: session.fileName,
      onExpiry: session.onExpiry,
      fileType: session.fileType,
      organizationId: session.organizationId,
      scopedDb: createRootScopedDb({
        organizationId: session.organizationId,
        userId,
        workspaceIds: [session.workspaceId],
      }),
      savedSha256Hex: session.checkpointSha256Hex,
      userId,
      workspaceId: session.workspaceId,
    },
  };
};

type FinishedDesktopEditSession =
  ReturnType<typeof finalizedReply> | ReturnType<typeof noChangesReply>;

type ReadFinishedSessionOptions = AuthorizeDesktopEditSessionOptions & {
  now: Date;
};

/**
 * The stored result of a finish sent again after its reply was lost. Answers
 * only the session's last token, for as long as an edit token lives, while its
 * matter accepts writes, its creator can still edit and the version concerned
 * still exists. A cancelled
 * session answers only when what it had stored is what its base version holds,
 * so a closed session never hides a draft that did not become a version.
 */
export const readFinishedDesktopEditSession = async ({
  sessionId,
  sessionToken,
  now,
}: ReadFinishedSessionOptions): Promise<FinishedDesktopEditSession | null> => {
  const session = (
    await rootDb
      .select({
        baseVersionId: desktopEditSessions.baseVersionId,
        checkpointSha256Hex: desktopEditSessions.checkpointSha256Hex,
        closedAt: desktopEditSessions.closedAt,
        entityId: desktopEditSessions.entityId,
        fileType: desktopEditSessions.fileType,
        finalizedVersionId: desktopEditSessions.finalizedVersionId,
        organizationRole: member.role,
        propertyId: desktopEditSessions.propertyId,
        reachesMatter: memberReachesMatterSql(
          {
            organizationId: workspaces.organizationId,
            userId: desktopEditSessions.createdBy,
          },
          desktopEditSessions.workspaceId,
        ),
        sessionStatus: desktopEditSessions.status,
        sessionTokenHash: desktopEditSessions.sessionTokenHash,
        workspaceId: desktopEditSessions.workspaceId,
        workspaceStatus: workspaces.status,
      })
      .from(desktopEditSessions)
      .innerJoin(workspaces, eq(desktopEditSessions.workspaceId, workspaces.id))
      .leftJoin(
        member,
        and(
          eq(member.userId, desktopEditSessions.createdBy),
          eq(member.organizationId, workspaces.organizationId),
        ),
      )
      .where(eq(desktopEditSessions.id, sessionId))
      .limit(1)
  ).at(0);
  if (
    !session ||
    session.entityId === null ||
    (session.sessionStatus !== "finalized" &&
      session.sessionStatus !== "cancelled") ||
    session.closedAt === null ||
    now.getTime() - session.closedAt.getTime() >= SESSION_TOKEN_TTL_MS ||
    !sameSessionTokenHash(
      session.sessionTokenHash,
      hashDesktopEditSessionToken(sessionToken),
    ) ||
    !workspaceAcceptsWrites(session.workspaceStatus) ||
    !canWriteWorkspaceEntities(session)
  ) {
    return null;
  }

  const versionId =
    session.sessionStatus === "finalized"
      ? session.finalizedVersionId
      : session.baseVersionId;
  if (versionId === null) {
    return null;
  }
  const stored = (
    await rootDb
      .select({
        content: fields.content,
        fieldId: fields.id,
        versionNumber: entityVersions.versionNumber,
      })
      .from(entityVersions)
      .innerJoin(
        fields,
        and(
          eq(fields.entityVersionId, entityVersions.id),
          eq(fields.workspaceId, entityVersions.workspaceId),
          eq(fields.propertyId, session.propertyId),
        ),
      )
      .where(
        and(
          eq(entityVersions.id, versionId),
          eq(entityVersions.entityId, session.entityId),
          eq(entityVersions.workspaceId, session.workspaceId),
          isNull(entityVersions.deletedAt),
        ),
      )
      .limit(1)
  ).at(0);
  if (!stored) {
    return null;
  }

  if (session.sessionStatus === "finalized") {
    return finalizedReply({
      entityId: session.entityId,
      fieldId: stored.fieldId,
      fileType: session.fileType,
      versionId,
      versionNumber: stored.versionNumber,
    });
  }
  const nothingUnpublished =
    session.checkpointSha256Hex === null ||
    (stored.content.type === "file" &&
      stored.content.sha256Hex === session.checkpointSha256Hex);
  return nothingUnpublished ? noChangesReply() : null;
};

/**
 * Whether the edit's holder may still write in its matter. A step asks once it
 * holds the locks it takes; access that ends between this answer and the
 * commit counts as ended just after the step.
 */
export const canSessionCreatorStillEdit = async (
  tx: Pick<Transaction, "select">,
  sessionId: SafeId<"desktopEditSession">,
) => {
  const session = await readSessionWithCreatorAccess(tx, sessionId);
  return (
    session?.status === "open" &&
    session.readOnly === false &&
    canWriteWorkspaceEntities(session)
  );
};

const readSessionWithCreatorAccess = async (
  tx: Pick<Transaction, "select">,
  sessionId: SafeId<"desktopEditSession">,
) => {
  const sessions = await tx
    .select({
      entityId: desktopEditSessions.entityId,
      readOnly: entities.readOnly,
      status: desktopEditSessions.status,
      organizationRole: member.role,
      reachesMatter: memberReachesMatterSql(
        {
          organizationId: workspaces.organizationId,
          userId: desktopEditSessions.createdBy,
        },
        desktopEditSessions.workspaceId,
      ),
    })
    .from(desktopEditSessions)
    .leftJoin(entities, eq(entities.id, desktopEditSessions.entityId))
    .innerJoin(workspaces, eq(desktopEditSessions.workspaceId, workspaces.id))
    .leftJoin(
      member,
      and(
        eq(member.userId, desktopEditSessions.createdBy),
        eq(member.organizationId, workspaces.organizationId),
      ),
    )
    .where(eq(desktopEditSessions.id, sessionId))
    .limit(1);
  return sessions.at(0);
};

type CanMemberStillEditOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/**
 * {@link canSessionCreatorStillEdit} for a signed-in member who does not hold
 * the edit yet: one who opens it, asks to take it over, or is to be given it.
 */
export const canMemberStillEdit = async (
  tx: Pick<Transaction, "select">,
  { organizationId, userId, workspaceId }: CanMemberStillEditOptions,
) => {
  const matters = await tx
    .select({
      organizationRole: member.role,
      reachesMatter: memberReachesMatterSql(
        { organizationId, userId },
        workspaces.id,
      ),
    })
    .from(workspaces)
    .leftJoin(
      member,
      and(
        eq(member.userId, userId),
        eq(member.organizationId, workspaces.organizationId),
      ),
    )
    .where(
      and(
        eq(workspaces.id, workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .limit(1);

  const matter = matters.at(0);
  return matter !== undefined && canWriteWorkspaceEntities(matter);
};

/**
 * The session creator's current access and any pending takeover request, read
 * in the session's own scoped transaction (see
 * {@link authorizeDesktopEditSession}). That scope pins the session's
 * workspace, so row visibility alone would not notice a revoked membership:
 * the database access rule decides it here. The requester's name is joined
 * through their membership of the same organization, so a requester who has
 * since left reads as no name.
 */
export const readDesktopEditSessionEventState = async (
  tx: Pick<Transaction, "select">,
  sessionId: SafeId<"desktopEditSession">,
) => {
  if (!(await canSessionCreatorStillEdit(tx, sessionId))) {
    return null;
  }

  const pendingRequests = await tx
    .select({
      requestedByName: user.name,
      requestedAt: desktopEditSessions.takeoverRequestedAt,
    })
    .from(desktopEditSessions)
    .innerJoin(workspaces, eq(desktopEditSessions.workspaceId, workspaces.id))
    .leftJoin(
      member,
      and(
        eq(desktopEditSessions.takeoverRequestedBy, member.userId),
        eq(member.organizationId, workspaces.organizationId),
      ),
    )
    .leftJoin(user, eq(member.userId, user.id))
    .where(eq(desktopEditSessions.id, sessionId))
    .limit(1);

  const pendingRequest = pendingRequests.at(0);

  return {
    pendingRequest: pendingRequest ?? null,
  };
};

type EditSession = typeof desktopEditSessions.$inferSelect;

/** A browser has no copy of its own: the saved draft is the only one. */
export const isBrowserDraft = ({
  fileType,
  onExpiry,
}: Pick<EditSession, "fileType" | "onExpiry">) =>
  onExpiry === "finalize" && supportsBrowserEdit(fileType);

type VersionConflictOptions = {
  session: Pick<EditSession, "fileType" | "onExpiry" | "baseVersionId">;
  currentVersionId: SafeId<"entityVersion"> | null;
  /** What the document's shared edits hold against a new version. */
  sharedEdit: FolioCollabRoomsOnReplace["type"];
  onConflict: "discard" | undefined;
  /** Whether the draft may become a version of the document it started from. */
  publishable: boolean;
};

/**
 * A draft diverges when the document has a newer version, or when a shared
 * edit holds text that a version of the draft would leave behind. Only a
 * second, explicit request can retire a divergent browser draft.
 */
export const resolveEditVersionConflict = ({
  session,
  currentVersionId,
  sharedEdit,
  onConflict,
  publishable,
}: VersionConflictOptions) => {
  const diverged =
    session.baseVersionId !== currentVersionId || sharedEdit !== "replaceable";
  const browser = isBrowserDraft(session);
  if (onConflict === "discard") {
    return diverged && browser ? "discard" : "stale";
  }
  if (!publishable) {
    return "keep";
  }
  if (!diverged) {
    return "continue";
  }
  return browser ? "retain" : "cancel";
};
