/**
 * Writes a linked document's version to its SharePoint file. The upload
 * session opens on the tag the link last recorded (`if-match`), so a file
 * that changed in SharePoint before then is refused. An attempt row commits
 * before the upload: after a crash or a lost answer the next push resolves
 * that attempt instead of writing blind. Every link write is fenced on
 * `generation`, so a late push cannot mark a newer version synced.
 * SharePoint may store other bytes than it was sent, so the hash the link
 * records after a write is of the file as read back; that one update is
 * fenced on the record the write left instead (see `recordStoredHash`).
 */
import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_PUSH_RESULT,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_WRITE_REFUSAL,
  type SharepointFileLinkMode,
  type SharepointFileLinkStatus,
} from "@stll/api-contract/sharepoint";
import { sha256Hex } from "@stll/sha256/bun";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  entities,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointFileLinks,
  sharepointPushAttempts,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { linkStatusAuditEvent } from "@/api/handlers/sharepoint/file-links";
import {
  downloadSharepointFile,
  DRIVE_ITEM_READ,
  getSharepointDriveItem,
  getSharepointDriveItemIfChanged,
  type GraphAccess,
  GraphAccessRefused,
  type SharepointDriveFile,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import {
  ACCESS_REFUSED,
  recordedRefusal,
  type SharepointWriteRefusal,
  UPLOAD_COMMIT_WINDOW_MS,
  UPLOAD_FAILURE,
  uploadDriveItemContent,
  type UploadedDriveItem,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  recordRefusedVersion,
  resolvePushedConflicts,
} from "@/api/handlers/sharepoint/sync/sync-conflicts";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import {
  type TimestampCasToken,
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition, transitionBatch } from "@/api/lib/db/transitions";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** The longest a push reads back the file it wrote. */
const STORED_READ_WINDOW_MS = 2 * 60_000;

/**
 * A started attempt younger than this may still be uploading. An upload
 * cannot commit past its window, and the minute on top covers the claim that
 * comes before it, so an attempt older than this has an outcome to read.
 */
const PUSH_LEASE_MS = UPLOAD_COMMIT_WINDOW_MS + 60_000;

/** Whether an attempt started at `startedAt` may still be uploading. */
export const withinPushLease = (startedAt: Date, now: Date) =>
  startedAt.getTime() > now.getTime() - PUSH_LEASE_MS;

type PushInFlightOptions = {
  workspaceId: SafeId<"workspace">;
  linkId: SafeId<"sharepointFileLink">;
  now: Date;
};

/**
 * Whether a push owns the link: its claim has taken the link's generation
 * and it may still be uploading, so SharePoint's file is about to change.
 * Read after the link, it covers every claim the reader's generation
 * includes; a later claim moves the generation past the reader's fence.
 */
export const isPushInFlight = async (
  tx: Transaction,
  { workspaceId, linkId, now }: PushInFlightOptions,
): Promise<boolean> => {
  const started = await tx
    .select({ updatedAt: sharepointPushAttempts.updatedAt })
    .from(sharepointPushAttempts)
    .where(
      and(
        eq(sharepointPushAttempts.linkId, linkId),
        eq(sharepointPushAttempts.workspaceId, workspaceId),
        eq(
          sharepointPushAttempts.status,
          SHAREPOINT_PUSH_ATTEMPT_STATUS.started,
        ),
      ),
    )
    .limit(1);
  const open = started.at(0);
  return open !== undefined && withinPushLease(open.updatedAt, now);
};

/** The link as the push read it; every write is fenced on `generation`. */
export type PushableLink = {
  id: SafeId<"sharepointFileLink">;
  entityId: SafeId<"entity">;
  driveId: string;
  itemId: string;
  mode: SharepointFileLinkMode;
  status: SharepointFileLinkStatus;
  remoteEtag: string;
  syncedVersionId: SafeId<"entityVersion"> | null;
  generation: number;
};

/** One document's link with what a push needs, if it has one. */
export const readPushableLink = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
  }: { workspaceId: SafeId<"workspace">; entityId: SafeId<"entity"> },
): Promise<PushableLink | null> => {
  const rows = await tx
    .select({
      id: sharepointFileLinks.id,
      entityId: sharepointFileLinks.entityId,
      driveId: sharepointFileLinks.driveId,
      itemId: sharepointFileLinks.itemId,
      mode: sharepointFileLinks.mode,
      status: sharepointFileLinks.status,
      remoteEtag: sharepointFileLinks.remoteEtag,
      syncedVersionId: sharepointFileLinks.syncedVersionId,
      generation: sharepointFileLinks.generation,
    })
    .from(sharepointFileLinks)
    .where(
      and(
        eq(sharepointFileLinks.workspaceId, workspaceId),
        eq(sharepointFileLinks.entityId, entityId),
      ),
    )
    .limit(1);
  return rows.at(0) ?? null;
};

/**
 * A link a push may write through. Only a synced link is written back; a
 * snapshot link only records where an import came from.
 */
export type SyncedPushableLink = Omit<PushableLink, "mode"> & {
  mode: typeof SHAREPOINT_FILE_LINK_MODE.synced;
};

export const syncedPushableLink = (
  link: PushableLink,
): SyncedPushableLink | null => {
  const { mode } = link;
  switch (mode) {
    case SHAREPOINT_FILE_LINK_MODE.synced:
      return { ...link, mode };
    case SHAREPOINT_FILE_LINK_MODE.snapshot:
      return null;
    default:
      mode satisfies never;
      return panic("Unhandled SharePoint link mode");
  }
};

/** Who writes, on whose Microsoft grant, with the audit trail. */
export type PushWriter = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

export const PUSH_ORIGIN = { ours: "ours", theirs: "theirs" } as const;
type PushOrigin = (typeof PUSH_ORIGIN)[keyof typeof PUSH_ORIGIN];

type PushEvidence = {
  attempt: { entityVersionId: SafeId<"entityVersion">; baseEtag: string };
  /** The item as Graph reports it now; its eTag is not the attempt's base. */
  item: SharepointDriveFile;
};

/**
 * Whether the file SharePoint holds is the write an attempt sent, when no
 * commit answer said so (a crash or a lost answer). Bytes cannot tell:
 * SharePoint rewrites Office files it stores. Which evidence does is decided
 * on a tenant: whether tags settle after the commit answer, what the
 * modifier and version history show.
 */
export type RecognisePush = (evidence: PushEvidence) => PushOrigin;

/**
 * Until a tenant shows which evidence holds, a file that moved on is someone
 * else's: the link waits for a person rather than claim a write it cannot
 * prove, and nothing is overwritten.
 */
export const recognisePushConservatively: RecognisePush = () =>
  PUSH_ORIGIN.theirs;

export const PUSH_OUTCOME = {
  ...SHAREPOINT_LINK_PUSH_RESULT,
  /** SharePoint did not take the version; a synced link records why. */
  refused: "refused",
} as const;

export type PushOutcome =
  | { type: typeof PUSH_OUTCOME.pushed }
  | { type: typeof PUSH_OUTCOME.inSync }
  | { type: typeof PUSH_OUTCOME.superseded }
  | { type: typeof PUSH_OUTCOME.refused; refusal: SharepointWriteRefusal };

// Also the answer while another push of the link is still uploading.
const SUPERSEDED = { type: PUSH_OUTCOME.superseded } as const;

const refused = (refusal: SharepointWriteRefusal): PushOutcome => ({
  type: PUSH_OUTCOME.refused,
  refusal,
});

/** A link in a status a push may leave. */
type PushingLink = Omit<SyncedPushableLink, "status"> & {
  status:
    | typeof SHAREPOINT_FILE_LINK_STATUS.inSync
    | typeof SHAREPOINT_FILE_LINK_STATUS.pushBlocked;
};

/**
 * A link whose file changed in SharePoint, or whose file is gone or
 * unreadable, is resolved by a pull or a person before a push.
 */
const pushingLink = (
  link: SyncedPushableLink,
): Result<PushingLink, SharepointWriteRefusal> => {
  const { status } = link;
  switch (status) {
    case SHAREPOINT_FILE_LINK_STATUS.inSync:
    case SHAREPOINT_FILE_LINK_STATUS.pushBlocked:
      return Result.ok({ ...link, status });
    case SHAREPOINT_FILE_LINK_STATUS.remoteAhead:
    case SHAREPOINT_FILE_LINK_STATUS.pullFailed:
    case SHAREPOINT_FILE_LINK_STATUS.pushRefused:
      return Result.err({ kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged });
    case SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable:
      return Result.err({ kind: SHAREPOINT_WRITE_REFUSAL.remoteUnavailable });
    case SHAREPOINT_FILE_LINK_STATUS.accessLost:
      return Result.err({ kind: SHAREPOINT_WRITE_REFUSAL.accessDenied });
    default:
      status satisfies never;
      return panic("Unhandled SharePoint link status");
  }
};

type StartedAttempt = {
  id: SafeId<"sharepointPushAttempt">;
  entityVersionId: SafeId<"entityVersion">;
  baseEtag: string;
  updatedAt: Date;
  /** `updatedAt` at the column's own precision, to settle this start only. */
  startToken: TimestampCasToken;
};

const CLAIM = {
  claimed: "claimed",
  /** A started attempt outlived its lease; its outcome is resolved first. */
  unresolved: "unresolved",
  busy: "busy",
  superseded: "superseded",
} as const;

type Claim =
  | {
      type: typeof CLAIM.claimed;
      start: TimestampCasToken;
      attemptId: SafeId<"sharepointPushAttempt">;
      generation: number;
    }
  | { type: typeof CLAIM.unresolved; attempt: StartedAttempt }
  | { type: typeof CLAIM.busy }
  | { type: typeof CLAIM.superseded };

type ClaimOptions = {
  writer: PushWriter;
  link: PushingLink;
  versionId: SafeId<"entityVersion">;
  now: Date;
};

/**
 * Records the attempt and takes the link's generation, so a concurrent push
 * or a late one finds the link moved. A refused attempt of the same version
 * starts again on the link's current tag.
 */
const claimPush = async ({
  writer,
  link,
  versionId,
  now,
}: ClaimOptions): Promise<Result<Claim, SafeDbError>> =>
  await writer.safeDb(async (tx): Promise<Claim> => {
    // The matter before the link, as a deletion takes them: the attempt
    // refers to both.
    await lockForWrite(tx, {
      organizationIds: [],
      workspaceIds: [writer.workspaceId],
    });
    const started = await tx
      .select({
        id: sharepointPushAttempts.id,
        entityVersionId: sharepointPushAttempts.entityVersionId,
        baseEtag: sharepointPushAttempts.baseEtag,
        updatedAt: sharepointPushAttempts.updatedAt,
        startToken: timestampCasToken(sharepointPushAttempts.updatedAt),
      })
      .from(sharepointPushAttempts)
      .where(
        and(
          eq(sharepointPushAttempts.linkId, link.id),
          eq(sharepointPushAttempts.workspaceId, writer.workspaceId),
          eq(
            sharepointPushAttempts.status,
            SHAREPOINT_PUSH_ATTEMPT_STATUS.started,
          ),
        ),
      )
      .limit(1);
    const open = started.at(0);
    if (open !== undefined) {
      const { baseEtag } = open;
      if (baseEtag === null) {
        // The kind check requires it on every attempt that names a link.
        return panic("A SharePoint update attempt has no base tag");
      }
      return withinPushLease(open.updatedAt, now)
        ? { type: CLAIM.busy }
        : { type: CLAIM.unresolved, attempt: { ...open, baseEtag } };
    }
    const [entityRow] = await tx
      .select({ currentVersionId: entities.currentVersionId })
      .from(entities)
      .where(
        and(
          eq(entities.id, link.entityId),
          eq(entities.workspaceId, writer.workspaceId),
        ),
      )
      .limit(1);
    if (entityRow?.currentVersionId !== versionId) {
      return { type: CLAIM.superseded };
    }
    // audit: skip - takes the link's generation for the push; the write's outcome is audited when it settles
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
      return { type: CLAIM.superseded };
    }
    const existing = await tx
      .select({
        id: sharepointPushAttempts.id,
        status: sharepointPushAttempts.status,
      })
      .from(sharepointPushAttempts)
      .where(
        and(
          eq(sharepointPushAttempts.linkId, link.id),
          eq(sharepointPushAttempts.workspaceId, writer.workspaceId),
          eq(sharepointPushAttempts.entityVersionId, versionId),
        ),
      )
      .limit(1);
    const previous = existing.at(0);
    if (previous === undefined) {
      const attemptId = createSafeId<"sharepointPushAttempt">();
      // audit: skip - the attempt is the write's own record; its outcome is audited on the document when it settles
      const [inserted] = await tx
        .insert(sharepointPushAttempts)
        .values({
          id: attemptId,
          organizationId: writer.organizationId,
          workspaceId: writer.workspaceId,
          linkId: link.id,
          entityVersionId: versionId,
          baseEtag: link.remoteEtag,
          actorUserId: writer.userId,
        })
        .returning({
          start: timestampCasToken(sharepointPushAttempts.updatedAt),
        });
      if (!inserted) {
        return panic("The SharePoint upload claim returned no attempt");
      }
      return {
        type: CLAIM.claimed,
        start: inserted.start,
        attemptId,
        generation: link.generation + 1,
      };
    }
    if (previous.status !== SHAREPOINT_PUSH_ATTEMPT_STATUS.refused) {
      // A committed write of this version whose link update lost a race:
      // the link no longer names the file it wrote, so a person decides.
      return { type: CLAIM.superseded };
    }
    const restarted = await transition({
      tx,
      spec: TRANSITIONS.sharepointPushAttempts,
      id: previous.id,
      options: {
        from: [SHAREPOINT_PUSH_ATTEMPT_STATUS.refused],
        to: SHAREPOINT_PUSH_ATTEMPT_STATUS.started,
        set: {
          baseEtag: link.remoteEtag,
          actorUserId: writer.userId,
          errorCode: null,
        },
      },
      recordTransitionAuditEvent: async () => {
        // audit: skip - an attempt starting again is not an outcome; the write's outcome is audited when it settles
        await Promise.resolve();
      },
    });
    if (restarted.type !== "transitioned") {
      return { type: CLAIM.superseded };
    }
    // The transition holds the row until this transaction commits.
    const [claimed] = await tx
      .select({ start: timestampCasToken(sharepointPushAttempts.updatedAt) })
      .from(sharepointPushAttempts)
      .where(
        and(
          eq(sharepointPushAttempts.id, previous.id),
          eq(sharepointPushAttempts.workspaceId, writer.workspaceId),
        ),
      );
    if (!claimed) {
      return panic("The restarted SharePoint upload attempt is missing");
    }
    return {
      type: CLAIM.claimed,
      attemptId: previous.id,
      generation: link.generation + 1,
      start: claimed.start,
    };
  });

type AttemptSettlement = {
  writer: PushWriter;
  link: PushingLink;
  attemptId: SafeId<"sharepointPushAttempt">;
  // A retry reuses the row. Even the original uploader can return after
  // its lease expires and must only settle its own start.
  start: TimestampCasToken;
};

type UpdateAttemptOutcome =
  | { type: typeof PUSH_OUTCOME.pushed; written: UploadedDriveItem }
  | { type: typeof PUSH_OUTCOME.refused; refusal: SharepointWriteRefusal };

type SettleUpdateAttemptOptions = Pick<
  AttemptSettlement,
  "attemptId" | "start"
> & {
  tx: Transaction;
  outcome: UpdateAttemptOutcome;
  recordTransitionAuditEvent: (tx: Transaction) => Promise<void>;
};

/** Success and refusal can only settle the start whose upload returned. */
const settleUpdateAttempt = async ({
  tx,
  attemptId,
  start,
  outcome,
  recordTransitionAuditEvent,
}: SettleUpdateAttemptOptions) =>
  await transitionBatch({
    tx,
    spec: TRANSITIONS.sharepointPushAttempts,
    ids: [attemptId],
    options: {
      from: [SHAREPOINT_PUSH_ATTEMPT_STATUS.started],
      guard: timestampMatchesCasToken(sharepointPushAttempts.updatedAt, start),
      ...(outcome.type === PUSH_OUTCOME.pushed
        ? {
            to: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
            set: {
              pushedEtag: outcome.written.eTag,
              pushedCtag: outcome.written.cTag,
            },
          }
        : {
            to: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
            set: { errorCode: recordedRefusal(outcome.refusal) },
          }),
    },
    recordTransitionAuditEvent,
  });

type SettleOptions = AttemptSettlement & {
  versionId: SafeId<"entityVersion">;
  /** The generation the claim took. */
  generation: number;
  written: UploadedDriveItem;
  /** SHA-256 of the bytes sent; the file SharePoint stores may differ. */
  contentHash: string | null;
};

/**
 * Records a landed write: the attempt commits with the file's new tags, and
 * the link names the version and those tags unless it moved since the claim.
 * An unlink takes the link's row before its attempts' and this takes the
 * attempt's first, so the two can deadlock; the loser here runs again and
 * finds the attempt gone.
 */
const settlePushed = async ({
  writer,
  link,
  attemptId,
  versionId,
  generation,
  written,
  contentHash,
  start,
}: SettleOptions): Promise<Result<PushOutcome, SafeDbError>> =>
  await writer.safeDb(async (tx): Promise<PushOutcome> => {
    // The matter before the attempt and the link, as a deletion takes them.
    await lockForWrite(tx, {
      organizationIds: [],
      workspaceIds: [writer.workspaceId],
    });
    const committed = await settleUpdateAttempt({
      tx,
      attemptId,
      start,
      outcome: { type: PUSH_OUTCOME.pushed, written },
      recordTransitionAuditEvent: async (auditTx) => {
        await writer.recordAuditEvent(auditTx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: link.entityId,
          workspaceId: writer.workspaceId,
          metadata: {
            operation: "sharepoint_file_pushed",
            sharepointFileLinkId: link.id,
            entityVersionId: versionId,
          },
        });
      },
    });
    if (committed.length === 0) {
      return SUPERSEDED;
    }
    const record = {
      remoteEtag: written.eTag,
      remoteCtag: written.cTag,
      syncedVersionId: versionId,
      ...(contentHash === null ? {} : { remoteContentHash: contentHash }),
    };
    const moved = await transition({
      tx,
      spec: TRANSITIONS.sharepointFileLinks,
      id: link.id,
      options: {
        from: [link.status],
        to: SHAREPOINT_FILE_LINK_STATUS.inSync,
        fence: generation,
        nextFence: generation + 1,
        set: {
          ...record,
          seenEtag: null,
          seenAt: null,
          observedAt: null,
          failureCode: null,
        },
      },
      recordTransitionAuditEvent: async (auditTx) => {
        if (link.status !== SHAREPOINT_FILE_LINK_STATUS.inSync) {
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
        }
      },
    });
    if (moved.type !== "transitioned") {
      return SUPERSEDED;
    }
    await resolvePushedConflicts(tx, {
      recorder: writer,
      link,
      pushedVersionId: versionId,
    });
    return { type: PUSH_OUTCOME.pushed };
  }, defaultDatabaseRetry);

/**
 * A blocked link whose document is back at the version the file holds (the
 * blocked version was deleted) has nothing left to write: it returns to
 * `in_sync`, so the background check reads the file again.
 */
const unblockSynced = async ({
  writer,
  link,
  versionId,
}: {
  writer: PushWriter;
  link: PushingLink;
  /** The synced version, which the push read as the document's current one. */
  versionId: SafeId<"entityVersion">;
}): Promise<Result<PushOutcome, SafeDbError>> =>
  await writer.safeDb(async (tx): Promise<PushOutcome> => {
    // A save moves the document's current version and not the link's
    // generation, so the fence alone would unblock a link over a version
    // saved since the push read the document. The document's row is held
    // while the link moves.
    const held = await withAggregateRowQuery({
      tx,
      aggregate: "entity",
      id: { id: link.entityId, workspaceId: writer.workspaceId },
      mode: "share",
      select: (lockTx) =>
        lockTx
          .select({
            id: entities.id,
            workspaceId: entities.workspaceId,
            currentVersionId: entities.currentVersionId,
          })
          .from(entities),
    });
    if (held.rows.at(0)?.currentVersionId !== versionId) {
      return SUPERSEDED;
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
      ? { type: PUSH_OUTCOME.inSync }
      : SUPERSEDED;
  });

type RefuseOptions = AttemptSettlement & {
  versionId: SafeId<"entityVersion">;
  /** The generation the claim took. */
  generation: number;
  refusal: SharepointWriteRefusal;
};

/** The status a refusal leaves the link in, if it moves it. */
const linkStatusOf = (refusal: SharepointWriteRefusal) => {
  switch (refusal.kind) {
    case SHAREPOINT_WRITE_REFUSAL.remoteChanged:
      return SHAREPOINT_FILE_LINK_STATUS.pushRefused;
    case SHAREPOINT_WRITE_REFUSAL.remoteLocked:
    case SHAREPOINT_WRITE_REFUSAL.throttled:
      return SHAREPOINT_FILE_LINK_STATUS.pushBlocked;
    case SHAREPOINT_WRITE_REFUSAL.remoteUnavailable:
    case SHAREPOINT_WRITE_REFUSAL.accessDenied:
    case SHAREPOINT_WRITE_REFUSAL.quotaExceeded:
    case ACCESS_REFUSED:
    case SHAREPOINT_WRITE_REFUSAL.upstream:
      // The background check owns unavailable and lost access; the rest
      // pass and leave the link as it was.
      return null;
    default:
      refusal satisfies never;
      return panic("Unhandled SharePoint write refusal");
  }
};

/** The conflict a refusal leaves for a person, if it leaves one. */
const conflictReasonOf = (refusal: SharepointWriteRefusal) => {
  switch (refusal.kind) {
    case SHAREPOINT_WRITE_REFUSAL.remoteChanged:
      return SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged;
    case SHAREPOINT_WRITE_REFUSAL.remoteLocked:
      return SHAREPOINT_SYNC_CONFLICT_REASON.remoteLocked;
    case SHAREPOINT_WRITE_REFUSAL.throttled:
    case SHAREPOINT_WRITE_REFUSAL.remoteUnavailable:
    case SHAREPOINT_WRITE_REFUSAL.accessDenied:
    case SHAREPOINT_WRITE_REFUSAL.quotaExceeded:
    case ACCESS_REFUSED:
    case SHAREPOINT_WRITE_REFUSAL.upstream:
      return null;
    default:
      refusal satisfies never;
      return panic("Unhandled SharePoint write refusal");
  }
};

/**
 * Records a write that was refused, or not confirmed, on its attempt: the
 * link records a changed file (`push_refused`) or a lock or throttling
 * (`push_blocked`), and a changed or locked file opens a conflict on the
 * version; any other refusal leaves the link as it is, and only the caller
 * hears why.
 */
const settleRefused = async ({
  writer,
  link,
  attemptId,
  versionId,
  generation,
  start,
  refusal,
}: RefuseOptions): Promise<Result<PushOutcome, SafeDbError>> =>
  await writer.safeDb(async (tx): Promise<PushOutcome> => {
    // The matter before the attempt and the link, as a deletion takes them: a
    // conflict recorded below refers to it.
    await lockForWrite(tx, {
      organizationIds: [],
      workspaceIds: [writer.workspaceId],
    });
    // audit: skip - a refused attempt records no confirmed write and leaves the document as it was; a link status change is audited below
    const settled = await settleUpdateAttempt({
      tx,
      attemptId,
      start,
      outcome: { type: PUSH_OUTCOME.refused, refusal },
      recordTransitionAuditEvent: async () => {
        await Promise.resolve();
      },
    });
    if (settled.length === 0) {
      return SUPERSEDED;
    }
    const to = linkStatusOf(refusal);
    if (to === null) {
      return refused(refusal);
    }
    const moved = await transition({
      tx,
      spec: TRANSITIONS.sharepointFileLinks,
      id: link.id,
      options: {
        from: [link.status],
        to,
        fence: generation,
        nextFence: generation + 1,
      },
      recordTransitionAuditEvent: async (auditTx) => {
        if (link.status !== to) {
          await writer.recordAuditEvent(
            auditTx,
            linkStatusAuditEvent({
              workspaceId: writer.workspaceId,
              entityId: link.entityId,
              linkId: link.id,
              from: link.status,
              to,
            }),
          );
        }
      },
    });
    if (moved.type !== "transitioned") {
      return SUPERSEDED;
    }
    const reason = conflictReasonOf(refusal);
    if (reason !== null) {
      await recordRefusedVersion(tx, {
        recorder: writer,
        link,
        localVersionId: versionId,
        userId: writer.userId,
        reason,
      });
    }
    return refused(refusal);
  }, defaultDatabaseRetry);

type ReadStoredHashOptions = {
  graphAccess: GraphAccess;
  link: PushableLink;
  /** The tag the write left on the file. */
  eTag: string;
};

/**
 * SHA-256 of the file as SharePoint stores it under `eTag`, or null when it
 * could not be read under that tag. The item is read after the download: a
 * file someone else wrote in between carries another tag, and recording its
 * hash would hide that write from the next check.
 */
const readStoredHash = async ({
  graphAccess,
  link,
  eTag,
}: ReadStoredHashOptions): Promise<string | null> => {
  const signal = AbortSignal.timeout(STORED_READ_WINDOW_MS);
  const ref = { graphAccess, driveId: link.driveId, itemId: link.itemId };
  const bytes = await downloadSharepointFile({
    ...ref,
    maxBytes: FILE_SIZE_LIMIT_BYTES.document,
    signal,
  });
  // Graph answers 304 while the file still carries the write's tag.
  const still = Result.isOk(bytes)
    ? await getSharepointDriveItemIfChanged({
        ...ref,
        ifNoneMatch: eTag,
        signal,
      })
    : null;
  if (
    Result.isOk(bytes) &&
    still !== null &&
    Result.isOk(still) &&
    still.value.type === DRIVE_ITEM_READ.notModified
  ) {
    return sha256Hex(bytes.value);
  }
  logger.warn("sharepoint.push_stored_file_unread", {
    "sharepoint.link.id": link.id,
  });
  return null;
};

type RecordStoredHashOptions = {
  graphAccess: GraphAccess;
  writer: PushWriter;
  link: PushableLink;
  /** The version the write settled. */
  versionId: SafeId<"entityVersion">;
  /** The tag the write left on the file. */
  eTag: string;
};

/** A stored hash the database refused; the settled push stands. */
const STORED_HASH_UNRECORDED = failureSink({
  event: "sharepoint_push.stored_hash_unrecorded",
  expected: [],
});

/**
 * Replaces the hash of the bytes sent, which a settled write records, with
 * the hash of the file SharePoint stored. It runs after the settlement, so a
 * check meanwhile cannot take the link from the write.
 *
 * The update is fenced on what the link records of the write (its version and
 * the tag it left), not on the generation: a later push refused without
 * writing leaves that record and moves only the generation, and still gets
 * the hash, while a newer write, a pull that took the file, or an unlink
 * changes the record and keeps what changed it. It leaves the generation as
 * it is, so a push that claimed the link meanwhile still settles.
 *
 * The write has landed and settled by then, so a failure here is reported
 * and the push still answers that it pushed.
 */
const recordStoredHash = async ({
  graphAccess,
  writer,
  link,
  versionId,
  eTag,
}: RecordStoredHashOptions): Promise<void> => {
  const contentHash = await readStoredHash({ graphAccess, link, eTag });
  if (contentHash === null) {
    return;
  }
  const written = await writer.safeDb(async (tx) => {
    // audit: skip - corrects the hash of the write audited as sharepoint_file_pushed
    await tx
      .update(sharepointFileLinks)
      .set({ remoteContentHash: contentHash, updatedAt: sql`now()` })
      .where(
        and(
          eq(sharepointFileLinks.id, link.id),
          eq(sharepointFileLinks.workspaceId, writer.workspaceId),
          eq(sharepointFileLinks.syncedVersionId, versionId),
          eq(sharepointFileLinks.remoteEtag, eTag),
        ),
      );
  });
  if (Result.isError(written)) {
    observeFailure(written.error, { sink: STORED_HASH_UNRECORDED });
  }
};

type ReadItemOptions = {
  graphAccess: GraphAccess;
  link: PushableLink;
};

const readItem = async ({
  graphAccess,
  link,
}: ReadItemOptions): Promise<
  Result<SharepointDriveFile, SharepointGraphError>
> =>
  await getSharepointDriveItem({
    graphAccess,
    driveId: link.driveId,
    itemId: link.itemId,
  });

type ResolveOptions = {
  graphAccess: GraphAccess;
  writer: PushWriter;
  link: PushingLink;
  attempt: {
    id: SafeId<"sharepointPushAttempt">;
    entityVersionId: SafeId<"entityVersion">;
    baseEtag: string;
  };
  generation: number;
  start: AttemptSettlement["start"];
  /** Why the write's outcome is unknown, for the attempt's record. */
  refusal: SharepointWriteRefusal;
  recognise: RecognisePush;
};

const RESOLUTION = {
  landed: "landed",
  notLanded: "not_landed",
  theirs: "theirs",
  /** Graph could not be read; the attempt stays started. */
  unknown: "unknown",
} as const;

type Resolution = {
  type: (typeof RESOLUTION)[keyof typeof RESOLUTION];
  outcome: PushOutcome;
};

/**
 * Settles an attempt whose answer never came. A file still carrying the
 * attempt's base tag proves nothing landed (`if-match`); a file that moved
 * on is the write or someone else's, as `recognise` judges.
 */
const resolveUnknownOutcome = async ({
  graphAccess,
  writer,
  link,
  attempt,
  generation,
  start,
  refusal,
  recognise,
}: ResolveOptions): Promise<Result<Resolution, SafeDbError>> => {
  const settle = {
    writer,
    link,
    attemptId: attempt.id,
    versionId: attempt.entityVersionId,
    generation,
    start,
  };
  const item = await readItem({ graphAccess, link });
  if (Result.isError(item) || item.value.eTag === null) {
    // The attempt stays started; its lease decides when a push looks again.
    // Lost access is the answer then: every later request would meet it too.
    return Result.ok({
      type: RESOLUTION.unknown,
      outcome: refused(
        Result.isError(item) && GraphAccessRefused.is(item.error)
          ? { kind: ACCESS_REFUSED, refused: item.error }
          : refusal,
      ),
    });
  }
  const as = (type: Resolution["type"]) => (outcome: PushOutcome) => ({
    type,
    outcome,
  });
  if (item.value.eTag === attempt.baseEtag) {
    return (await settleRefused({ ...settle, refusal })).map(
      as(RESOLUTION.notLanded),
    );
  }
  const origin = recognise({ attempt, item: item.value });
  switch (origin) {
    case PUSH_ORIGIN.ours: {
      const { eTag, cTag } = item.value;
      const settled = await settlePushed({
        ...settle,
        written: { eTag, cTag },
        contentHash: null,
      });
      if (Result.isOk(settled) && settled.value.type === PUSH_OUTCOME.pushed) {
        await recordStoredHash({
          graphAccess,
          writer,
          link,
          versionId: attempt.entityVersionId,
          eTag,
        });
      }
      return settled.map(as(RESOLUTION.landed));
    }
    case PUSH_ORIGIN.theirs:
      return (
        await settleRefused({
          ...settle,
          refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
        })
      ).map(as(RESOLUTION.theirs));
    default:
      origin satisfies never;
      return panic("Unhandled SharePoint push origin");
  }
};

type PushLinkedDocumentOptions = {
  graphAccess: GraphAccess;
  link: SyncedPushableLink;
  version: { id: SafeId<"entityVersion">; bytes: Uint8Array };
  writer: PushWriter;
  recognise: RecognisePush;
  now: Date;
  /** Stops the upload; what it sent is still settled. */
  signal: AbortSignal | null;
};

/**
 * Writes `version` to the link's file unless the link already names it.
 * Reads the link again after settling an earlier attempt, so the write is
 * conditional on the tag that attempt left.
 */
export const pushLinkedDocument = async (
  options: PushLinkedDocumentOptions,
): Promise<Result<PushOutcome, SafeDbError>> => {
  const first = await pushOnce(options);
  if (Result.isError(first) || first.value.type !== CLAIM.unresolved) {
    return first.map(settledOutcome);
  }
  const { graphAccess, writer, recognise } = options;
  const resolved = await resolveUnknownOutcome({
    graphAccess,
    writer,
    link: first.value.link,
    attempt: first.value.attempt,
    generation: first.value.link.generation,
    start: first.value.attempt.startToken,
    refusal: {
      kind: SHAREPOINT_WRITE_REFUSAL.upstream,
      message: "An earlier write to the file never answered",
    },
    recognise,
  });
  if (Result.isError(resolved)) {
    return resolved;
  }
  const { type, outcome } = resolved.value;
  if (
    type === RESOLUTION.unknown ||
    type === RESOLUTION.theirs ||
    outcome.type === PUSH_OUTCOME.superseded
  ) {
    return Result.ok(outcome);
  }
  const again = await writer.safeDb(
    async (tx) =>
      await readPushableLink(tx, {
        workspaceId: writer.workspaceId,
        entityId: options.link.entityId,
      }),
  );
  if (Result.isError(again)) {
    return again;
  }
  // A link removed, replaced, or switched to snapshot meanwhile has moved on.
  const relinked =
    again.value === null ? null : syncedPushableLink(again.value);
  if (relinked === null || relinked.id !== options.link.id) {
    return Result.ok(SUPERSEDED);
  }
  const second = await pushOnce({ ...options, link: relinked });
  return second.map(settledOutcome);
};

/** A second unresolved attempt is left to its lease. */
const settledOutcome = (result: PushOnceResult): PushOutcome =>
  result.type === CLAIM.unresolved ? SUPERSEDED : result;

type PushOnceResult =
  | PushOutcome
  | {
      type: typeof CLAIM.unresolved;
      link: PushingLink;
      attempt: StartedAttempt;
    };

const pushOnce = async ({
  graphAccess,
  link: found,
  version,
  writer,
  recognise,
  now,
  signal,
}: PushLinkedDocumentOptions): Promise<Result<PushOnceResult, SafeDbError>> => {
  const pushing = pushingLink(found);
  if (Result.isError(pushing)) {
    return Result.ok(refused(pushing.error));
  }
  const link = pushing.value;
  if (link.syncedVersionId === version.id) {
    return link.status === SHAREPOINT_FILE_LINK_STATUS.pushBlocked
      ? await unblockSynced({ writer, link, versionId: version.id })
      : Result.ok({ type: PUSH_OUTCOME.inSync });
  }
  const claim = await claimPush({ writer, link, versionId: version.id, now });
  if (Result.isError(claim)) {
    return claim;
  }
  switch (claim.value.type) {
    case CLAIM.busy:
      return Result.ok(SUPERSEDED);
    case CLAIM.superseded:
      return Result.ok(SUPERSEDED);
    case CLAIM.unresolved:
      return Result.ok({
        type: CLAIM.unresolved,
        link,
        attempt: claim.value.attempt,
      });
    case CLAIM.claimed:
      break;
    default:
      claim.value satisfies never;
      return panic("Unhandled SharePoint push claim");
  }
  const { attemptId, generation, start } = claim.value;
  const written = await uploadDriveItemContent({
    graphAccess,
    driveId: link.driveId,
    itemId: link.itemId,
    bytes: version.bytes,
    ifMatch: link.remoteEtag,
    signal,
  });
  const settle = {
    writer,
    link,
    attemptId,
    versionId: version.id,
    generation,
    start,
  };
  if (Result.isOk(written)) {
    const settled = await settlePushed({
      ...settle,
      written: written.value,
      contentHash: sha256Hex(version.bytes),
    });
    if (Result.isOk(settled) && settled.value.type === PUSH_OUTCOME.pushed) {
      await recordStoredHash({
        graphAccess,
        writer,
        link,
        versionId: version.id,
        eTag: written.value.eTag,
      });
    }
    return settled;
  }
  const failure = written.error;
  const { refusal } = failure;
  switch (failure.type) {
    // The bytes may have landed whatever refused the write after; the file
    // says whether they did.
    case UPLOAD_FAILURE.unconfirmed:
      return (
        await resolveUnknownOutcome({
          graphAccess,
          writer,
          link,
          attempt: {
            id: attemptId,
            entityVersionId: version.id,
            baseEtag: link.remoteEtag,
          },
          generation,
          start,
          refusal,
          recognise,
        })
      ).map(({ outcome }) => outcome);
    // None of the bytes landed: a file that moved on is someone else's.
    case UPLOAD_FAILURE.refused:
      return await settleRefused({ ...settle, refusal });
    default:
      failure.type satisfies never;
      return panic("Unhandled SharePoint upload failure");
  }
};
