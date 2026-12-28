/**
 * Writes what a check found on its link, whoever ran the check: the
 * background run or the member who asked for one.
 */
import { panic } from "better-result";
import { and, eq, type SQL, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_LAST_CHECK,
  type SharepointLinkLastCheck,
} from "@stll/api-contract/sharepoint";

import { sharepointFileLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  linkLastCheckAuditEvent,
  linkStatusAuditEvent,
} from "@/api/handlers/sharepoint/file-links";
import {
  lastCheckOf,
  LINK_CHANGE,
  type LinkChange,
  type ObservedLink,
} from "@/api/handlers/sharepoint/sync/link-observation";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";

export type RecordedLinkChange = Exclude<
  LinkChange,
  { type: typeof LINK_CHANGE.unchanged }
>;

type RecordLinkChangeOptions = {
  tx: Transaction;
  link: Pick<ObservedLink, "status"> & {
    id: SafeId<"sharepointFileLink">;
    entityId: SafeId<"entity">;
    generation: number;
  };
  change: RecordedLinkChange;
  /** What the link must still meet beside its generation. */
  guard?: SQL;
  now: Date;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

/**
 * Records one change, fenced on the generation the check read. Returns false
 * when the link moved on since; the newer record stands.
 */
export const recordLinkChange = async ({
  tx,
  link,
  change,
  guard,
  now,
  workspaceId,
  recordAuditEvent,
}: RecordLinkChangeOptions): Promise<boolean> => {
  const fence = {
    fence: link.generation,
    nextFence: link.generation + 1,
    ...(guard === undefined ? {} : { guard }),
  };
  const recordTransitionAuditEvent = async (
    auditTx: Transaction,
    row: { status: ObservedLink["status"] },
  ) => {
    // A rename in sync, or a newer ETag while ahead, changes no status.
    if (row.status === link.status) {
      return;
    }
    await recordAuditEvent(
      auditTx,
      linkStatusAuditEvent({
        workspaceId,
        entityId: link.entityId,
        linkId: link.id,
        from: link.status,
        to: row.status,
      }),
    );
  };
  const spec = TRANSITIONS.sharepointFileLinks;
  const moved = await (async () => {
    switch (change.type) {
      case LINK_CHANGE.inSync:
        return await transition({
          tx,
          spec,
          id: link.id,
          options: {
            from: [
              SHAREPOINT_FILE_LINK_STATUS.inSync,
              SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
              SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
              SHAREPOINT_FILE_LINK_STATUS.accessLost,
              SHAREPOINT_FILE_LINK_STATUS.pullFailed,
              SHAREPOINT_FILE_LINK_STATUS.pushRefused,
            ],
            to: SHAREPOINT_FILE_LINK_STATUS.inSync,
            ...fence,
            set: {
              remoteEtag: change.remoteEtag,
              remoteCtag: change.remoteCtag,
              webUrl: change.webUrl,
              seenEtag: null,
              seenAt: null,
              observedAt: null,
              failureCode: null,
            },
          },
          recordTransitionAuditEvent,
        });
      case LINK_CHANGE.remoteAhead:
        return await transition({
          tx,
          spec,
          id: link.id,
          options: {
            from: [
              SHAREPOINT_FILE_LINK_STATUS.inSync,
              SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
              SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
              SHAREPOINT_FILE_LINK_STATUS.accessLost,
              SHAREPOINT_FILE_LINK_STATUS.pullFailed,
              SHAREPOINT_FILE_LINK_STATUS.pushRefused,
            ],
            to: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
            ...fence,
            set: {
              seenEtag: change.seenEtag,
              seenAt: now,
              observedAt: null,
              failureCode: null,
            },
          },
          recordTransitionAuditEvent,
        });
      case LINK_CHANGE.remoteUnavailable:
        return await transition({
          tx,
          spec,
          id: link.id,
          options: {
            from: [
              SHAREPOINT_FILE_LINK_STATUS.inSync,
              SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
              SHAREPOINT_FILE_LINK_STATUS.accessLost,
              SHAREPOINT_FILE_LINK_STATUS.pullFailed,
              SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
              SHAREPOINT_FILE_LINK_STATUS.pushRefused,
            ],
            to: SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
            ...fence,
            set: {
              seenEtag: null,
              seenAt: null,
              observedAt: now,
              failureCode: null,
            },
          },
          recordTransitionAuditEvent,
        });
      case LINK_CHANGE.accessLost:
        return await transition({
          tx,
          spec,
          id: link.id,
          options: {
            from: [
              SHAREPOINT_FILE_LINK_STATUS.inSync,
              SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
              SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
              SHAREPOINT_FILE_LINK_STATUS.pullFailed,
              SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
              SHAREPOINT_FILE_LINK_STATUS.pushRefused,
            ],
            to: SHAREPOINT_FILE_LINK_STATUS.accessLost,
            ...fence,
            set: {
              seenEtag: null,
              seenAt: null,
              observedAt: now,
              failureCode: null,
            },
          },
          recordTransitionAuditEvent,
        });
      default:
        change satisfies never;
        return panic("Unhandled SharePoint link change");
    }
  })();
  return moved.type === "transitioned";
};

type RecordLastCheckOptions = {
  tx: Transaction;
  /** The link as the check read it. */
  link: {
    id: SafeId<"sharepointFileLink">;
    entityId: SafeId<"entity">;
    generation: number;
  };
  workspaceId: SafeId<"workspace">;
  /** The member the link is checked for, who asked for this check. */
  userId: SafeId<"user">;
  lastCheck: SharepointLinkLastCheck;
  recordAuditEvent: AuditRecorder;
};

/**
 * Records whether a check a member asked for read the file, audited when the
 * link did not say so already. One that missed counts as a miss without
 * moving the background check's schedule. The generation stays: a write to
 * SharePoint under way holds the link by it. The write holds the link until
 * the transaction ends. Returns false when the link moved on or has another
 * keeper since the check read it; the newer record stands.
 */
export const recordLastCheck = async ({
  tx,
  link,
  workspaceId,
  userId,
  lastCheck,
  recordAuditEvent,
}: RecordLastCheckOptions): Promise<boolean> => {
  const [recorded] = await tx
    .update(sharepointFileLinks)
    .set({
      checkFailures:
        lastCheck === SHAREPOINT_LINK_LAST_CHECK.read
          ? 0
          : sql`greatest(${sharepointFileLinks.checkFailures}, 1)`,
      // A background check still running finds this one by it.
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(sharepointFileLinks.id, link.id),
        eq(sharepointFileLinks.workspaceId, workspaceId),
        eq(sharepointFileLinks.generation, link.generation),
        eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
        eq(sharepointFileLinks.syncUserId, userId),
      ),
    )
    .returning({
      failuresBefore: sql`old.check_failures`.mapWith(
        sharepointFileLinks.checkFailures,
      ),
    });
  if (recorded === undefined) {
    return false;
  }
  if (lastCheckOf(recorded.failuresBefore) === lastCheck) {
    return true;
  }
  await recordAuditEvent(
    tx,
    linkLastCheckAuditEvent({
      workspaceId,
      entityId: link.entityId,
      linkId: link.id,
      lastCheck,
    }),
  );
  return true;
};
