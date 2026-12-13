/**
 * Owns the record of document versions SharePoint did not take. A refused
 * push opens one; the pull that brings SharePoint's file over it, or a later
 * push of another version, names SharePoint's version; a later push of the
 * same version, or a member's decision, resolves it. Each write runs in the transaction of the push, pull or decision it
 * records, so a conflict never outlives or precedes its cause.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_SYNC_CONFLICT_RESOLUTION,
  SHAREPOINT_SYNC_CONFLICT_STATUS,
  type SharepointSyncConflictReason,
  type SharepointSyncConflictResolution,
} from "@stll/api-contract/sharepoint";

import { sharepointSyncConflicts } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition, transitionBatch } from "@/api/lib/db/transitions";

/** The matter a conflict is written in, with its audit trail. */
export type ConflictRecorder = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

/**
 * How a conflict closes. Keeping both names the document the refused version
 * became, so the audit trail leads to it.
 */
type ConflictClosing =
  | {
      resolution: Exclude<
        SharepointSyncConflictResolution,
        typeof SHAREPOINT_SYNC_CONFLICT_RESOLUTION.keptBoth
      >;
    }
  | {
      resolution: typeof SHAREPOINT_SYNC_CONFLICT_RESOLUTION.keptBoth;
      keptEntityId: SafeId<"entity">;
    };

type ConflictLink = {
  id: SafeId<"sharepointFileLink">;
  entityId: SafeId<"entity">;
};

type ConflictAuditOptions = {
  workspaceId: SafeId<"workspace">;
  link: ConflictLink;
  conflictId: SafeId<"sharepointSyncConflict">;
  metadata:
    | {
        operation: "sharepoint_sync_conflict_recorded";
        reason: SharepointSyncConflictReason;
        localVersionId: SafeId<"entityVersion">;
        remoteVersionId: SafeId<"entityVersion"> | null;
      }
    | ({ operation: "sharepoint_sync_conflict_resolved" } & ConflictClosing);
};

/** The audit event for a conflict recorded or resolved, on its document. */
const conflictAuditEvent = ({
  workspaceId,
  link,
  conflictId,
  metadata,
}: ConflictAuditOptions) => ({
  action: AUDIT_ACTION.UPDATE,
  resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
  resourceId: link.entityId,
  workspaceId,
  metadata: {
    ...metadata,
    sharepointFileLinkId: link.id,
    sharepointSyncConflictId: conflictId,
  },
});

// Literal SQL, identical to the partial unique index's predicate: a bound
// parameter would stop it matching the index under a generic plan.
const OPEN = sql`${sharepointSyncConflicts.status} = 'open'`;

type VersionConflictOptions = {
  workspaceId: SafeId<"workspace">;
  linkId: SafeId<"sharepointFileLink">;
  localVersionId: SafeId<"entityVersion">;
};

/**
 * Whether the version already has a conflict on the link, open or decided:
 * a version is named once, and a decision is not asked again.
 */
const hasConflict = async (
  tx: Transaction,
  { workspaceId, linkId, localVersionId }: VersionConflictOptions,
) =>
  (
    await tx
      .select({ id: sharepointSyncConflicts.id })
      .from(sharepointSyncConflicts)
      .where(
        and(
          eq(sharepointSyncConflicts.linkId, linkId),
          eq(sharepointSyncConflicts.workspaceId, workspaceId),
          eq(sharepointSyncConflicts.localVersionId, localVersionId),
        ),
      )
      .limit(1)
  ).length > 0;

type RefusedVersionOptions = {
  recorder: ConflictRecorder;
  link: ConflictLink;
  localVersionId: SafeId<"entityVersion">;
  userId: SafeId<"user">;
  reason: SharepointSyncConflictReason;
};

/**
 * Records that SharePoint did not take `localVersionId`. A version refused
 * again keeps its open record, and one a member decided gets no new record;
 * a locked file that has since changed turns an open record into a
 * changed-file one.
 */
export const recordRefusedVersion = async (
  tx: Transaction,
  { recorder, link, localVersionId, userId, reason }: RefusedVersionOptions,
): Promise<void> => {
  const recorded = await hasConflict(tx, {
    workspaceId: recorder.workspaceId,
    linkId: link.id,
    localVersionId,
  });
  const inserted = recorded
    ? []
    : await tx
        .insert(sharepointSyncConflicts)
        .values({
          id: createSafeId<"sharepointSyncConflict">(),
          organizationId: recorder.organizationId,
          workspaceId: recorder.workspaceId,
          linkId: link.id,
          entityId: link.entityId,
          localVersionId,
          userId,
          reason,
        })
        .onConflictDoNothing({
          target: [
            sharepointSyncConflicts.linkId,
            sharepointSyncConflicts.localVersionId,
          ],
          where: OPEN,
        })
        .returning({ id: sharepointSyncConflicts.id });
  const changed =
    inserted.length > 0 ||
    reason !== SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged
      ? inserted
      : await tx
          .update(sharepointSyncConflicts)
          .set({ reason, userId, updatedAt: sql`now()` })
          .where(
            and(
              eq(sharepointSyncConflicts.linkId, link.id),
              eq(sharepointSyncConflicts.workspaceId, recorder.workspaceId),
              eq(sharepointSyncConflicts.localVersionId, localVersionId),
              eq(
                sharepointSyncConflicts.reason,
                SHAREPOINT_SYNC_CONFLICT_REASON.remoteLocked,
              ),
              OPEN,
            ),
          )
          .returning({ id: sharepointSyncConflicts.id });
  await recorder.recordAuditEvent(
    tx,
    changed.map(({ id }) =>
      conflictAuditEvent({
        workspaceId: recorder.workspaceId,
        link,
        conflictId: id,
        metadata: {
          operation: "sharepoint_sync_conflict_recorded",
          reason,
          localVersionId,
          remoteVersionId: null,
        },
      }),
    ),
  );
};

type PulledOverOptions = {
  recorder: ConflictRecorder;
  link: ConflictLink & {
    syncedVersionId: SafeId<"entityVersion"> | null;
  };
  /** The current version the pull replaced. */
  localVersionId: SafeId<"entityVersion">;
  /** The version now holding SharePoint's file. */
  remoteVersionId: SafeId<"entityVersion">;
};

/**
 * Records a pull that replaced document versions SharePoint never took:
 * every open conflict still waiting names SharePoint's version, and a
 * replaced current version never pushed gets its own conflict unless it has
 * one already. A member may decide a conflict before SharePoint's version
 * arrives, and is not asked about that version again. Both versions stay in
 * the document's history.
 */
export const recordPulledOver = async (
  tx: Transaction,
  { recorder, link, localVersionId, remoteVersionId }: PulledOverOptions,
): Promise<void> => {
  const remoteChanged = SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged;
  const named = await tx
    .update(sharepointSyncConflicts)
    .set({ remoteVersionId, reason: remoteChanged, updatedAt: sql`now()` })
    .where(
      and(
        eq(sharepointSyncConflicts.linkId, link.id),
        eq(sharepointSyncConflicts.workspaceId, recorder.workspaceId),
        isNull(sharepointSyncConflicts.remoteVersionId),
        OPEN,
      ),
    )
    .returning({
      id: sharepointSyncConflicts.id,
      localVersionId: sharepointSyncConflicts.localVersionId,
    });
  const recorded =
    localVersionId === link.syncedVersionId ||
    (await hasConflict(tx, {
      workspaceId: recorder.workspaceId,
      linkId: link.id,
      localVersionId,
    }));
  const opened = recorded
    ? []
    : await tx
        .insert(sharepointSyncConflicts)
        .values({
          id: createSafeId<"sharepointSyncConflict">(),
          organizationId: recorder.organizationId,
          workspaceId: recorder.workspaceId,
          linkId: link.id,
          entityId: link.entityId,
          localVersionId,
          remoteVersionId,
          reason: remoteChanged,
        })
        .onConflictDoNothing({
          target: [
            sharepointSyncConflicts.linkId,
            sharepointSyncConflicts.localVersionId,
          ],
          where: OPEN,
        })
        .returning({
          id: sharepointSyncConflicts.id,
          localVersionId: sharepointSyncConflicts.localVersionId,
        });
  await recorder.recordAuditEvent(
    tx,
    [...named, ...opened].map((conflict) =>
      conflictAuditEvent({
        workspaceId: recorder.workspaceId,
        link,
        conflictId: conflict.id,
        metadata: {
          operation: "sharepoint_sync_conflict_recorded",
          reason: remoteChanged,
          localVersionId: conflict.localVersionId,
          remoteVersionId,
        },
      }),
    ),
  );
};

type PushedOptions = {
  recorder: ConflictRecorder;
  link: ConflictLink;
  /** The version SharePoint took. */
  pushedVersionId: SafeId<"entityVersion">;
};

/**
 * Records a push that landed. The pushed version's own conflict is settled.
 * Any other conflict still waiting now has the pushed version as SharePoint's
 * file: nothing shows that it holds the waiting version's work (a restore of
 * an older version does not), so a member decides it.
 */
export const resolvePushedConflicts = async (
  tx: Transaction,
  { recorder, link, pushedVersionId }: PushedOptions,
): Promise<void> => {
  const waiting = await tx
    .select({
      id: sharepointSyncConflicts.id,
      localVersionId: sharepointSyncConflicts.localVersionId,
    })
    .from(sharepointSyncConflicts)
    .where(
      and(
        eq(sharepointSyncConflicts.linkId, link.id),
        eq(sharepointSyncConflicts.workspaceId, recorder.workspaceId),
        isNull(sharepointSyncConflicts.remoteVersionId),
        OPEN,
      ),
    );
  const remoteChanged = SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged;
  const others = waiting.filter(
    ({ localVersionId }) => localVersionId !== pushedVersionId,
  );
  if (others.length > 0) {
    // A conflict decided since the read keeps its decision and records
    // nothing: only the rows this update changed are audited.
    const named = await tx
      .update(sharepointSyncConflicts)
      .set({
        remoteVersionId: pushedVersionId,
        reason: remoteChanged,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(sharepointSyncConflicts.linkId, link.id),
          eq(sharepointSyncConflicts.workspaceId, recorder.workspaceId),
          inArray(
            sharepointSyncConflicts.id,
            others.map(({ id }) => id),
          ),
          OPEN,
        ),
      )
      .returning({
        id: sharepointSyncConflicts.id,
        localVersionId: sharepointSyncConflicts.localVersionId,
      });
    await recorder.recordAuditEvent(
      tx,
      named.map((conflict) =>
        conflictAuditEvent({
          workspaceId: recorder.workspaceId,
          link,
          conflictId: conflict.id,
          metadata: {
            operation: "sharepoint_sync_conflict_recorded",
            reason: remoteChanged,
            localVersionId: conflict.localVersionId,
            remoteVersionId: pushedVersionId,
          },
        }),
      ),
    );
  }
  const resolution = SHAREPOINT_SYNC_CONFLICT_RESOLUTION.pushed;
  await transitionBatch({
    tx,
    spec: TRANSITIONS.sharepointSyncConflicts,
    ids: waiting
      .filter(({ localVersionId }) => localVersionId === pushedVersionId)
      .map(({ id }) => id),
    options: {
      from: [SHAREPOINT_SYNC_CONFLICT_STATUS.open],
      to: SHAREPOINT_SYNC_CONFLICT_STATUS.resolved,
      set: { resolution },
    },
    recordTransitionAuditEvent: async (auditTx, resolved) => {
      await recorder.recordAuditEvent(
        auditTx,
        resolved.map(({ id }) =>
          conflictAuditEvent({
            workspaceId: recorder.workspaceId,
            link,
            conflictId: id,
            metadata: {
              operation: "sharepoint_sync_conflict_resolved",
              resolution,
            },
          }),
        ),
      );
    },
  });
};

type ResolveSyncConflictOptions = {
  recorder: ConflictRecorder;
  link: ConflictLink;
  conflictId: SafeId<"sharepointSyncConflict">;
  closing: ConflictClosing;
};

/** Resolves an open conflict; false when it was resolved already. */
export const resolveSyncConflict = async (
  tx: Transaction,
  { recorder, link, conflictId, closing }: ResolveSyncConflictOptions,
): Promise<boolean> => {
  const resolved = await transition({
    tx,
    spec: TRANSITIONS.sharepointSyncConflicts,
    id: conflictId,
    options: {
      from: [SHAREPOINT_SYNC_CONFLICT_STATUS.open],
      to: SHAREPOINT_SYNC_CONFLICT_STATUS.resolved,
      set: { resolution: closing.resolution },
    },
    recordTransitionAuditEvent: async (auditTx) => {
      await recorder.recordAuditEvent(
        auditTx,
        conflictAuditEvent({
          workspaceId: recorder.workspaceId,
          link,
          conflictId,
          metadata: {
            operation: "sharepoint_sync_conflict_resolved",
            ...closing,
          },
        }),
      );
    },
  });
  return resolved.type === "transitioned";
};
