import { panic } from "better-result";
/**
 * Which matter document holds which SharePoint drive item, and the content
 * the document last took from it: one `sharepoint_file_links` row per
 * imported document, one document per item in a matter.
 */
import { and, eq, isNull, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  entityVersions,
  SHAREPOINT_FILE_LINK_STATUS,
  sharepointFileLinks,
  type SharepointFileLinkStatus,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import type { DocumentSource } from "@/api/lib/document-source";

export type SharepointSource = Extract<DocumentSource, { kind: "sharepoint" }>;

/** What a matter holds of one drive item, as the item's link records it. */
export type SharepointLinkedCopy =
  | { type: "none" }
  /** The document still holds the version with the bytes last copied. */
  | { type: "copy"; entityId: SafeId<"entity">; contentHash: string }
  /** The version with the bytes last copied was deleted from the document. */
  | { type: "copy-deleted"; entityId: SafeId<"entity"> };

type FindLinkedCopyOptions = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  driveId: string;
  itemId: string;
};

export const findLinkedCopy = async ({
  safeDb,
  workspaceId,
  driveId,
  itemId,
}: FindLinkedCopyOptions) => {
  const rows = await safeDb((tx) =>
    tx
      .select({
        entityId: sharepointFileLinks.entityId,
        contentHash: sharepointFileLinks.remoteContentHash,
        liveSyncedVersionId: entityVersions.id,
      })
      .from(sharepointFileLinks)
      .leftJoin(
        entityVersions,
        and(
          eq(entityVersions.id, sharepointFileLinks.syncedVersionId),
          eq(entityVersions.workspaceId, workspaceId),
          isNull(entityVersions.deletedAt),
        ),
      )
      .where(
        and(
          eq(sharepointFileLinks.workspaceId, workspaceId),
          eq(sharepointFileLinks.driveId, driveId),
          eq(sharepointFileLinks.itemId, itemId),
        ),
      )
      .limit(1),
  );
  return rows.map((found): SharepointLinkedCopy => {
    const row = found.at(0);
    if (row === undefined) {
      return { type: "none" };
    }
    return row.liveSyncedVersionId === null
      ? { type: "copy-deleted", entityId: row.entityId }
      : { type: "copy", entityId: row.entityId, contentHash: row.contentHash };
  });
};

export const LINK_RECORD_OUTCOME = {
  recorded: "recorded",
  /** Another document of the matter holds the item; nothing was written. */
  heldByAnotherDocument: "held-by-another-document",
} as const;

export type LinkRecordOutcome =
  (typeof LINK_RECORD_OUTCOME)[keyof typeof LINK_RECORD_OUTCOME];

type RecordLinkedVersionOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  /** The version that holds the bytes `source` describes. */
  entityVersionId: SafeId<"entityVersion">;
  source: SharepointSource;
  /** The item's content tag when its bytes were read, if Graph gave one. */
  remoteCtag: string | null;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

type LinkStatusAuditOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  linkId: SafeId<"sharepointFileLink">;
  from: SharepointFileLinkStatus;
  to: SharepointFileLinkStatus;
};

/** The audit event for a link whose status moved; the document is the resource. */
export const linkStatusAuditEvent = ({
  workspaceId,
  entityId,
  linkId,
  from,
  to,
}: LinkStatusAuditOptions) => ({
  action: AUDIT_ACTION.UPDATE,
  resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
  resourceId: entityId,
  workspaceId,
  metadata: {
    operation: "sharepoint_link_status_changed",
    sharepointFileLinkId: linkId,
    from,
    to,
  },
});

/**
 * Records that `entityVersionId` holds the item's bytes, creating the link or
 * moving it to that version. Call it inside the transaction that writes the
 * version, so the link commits or rolls back with it. When two imports of
 * one item race, the item's unique key admits one document; the other caller
 * gets `heldByAnotherDocument` and must roll its document back.
 *
 * Moving the link advances its generation, so a check that read the link
 * before this write cannot record what it saw over it; a link that had seen
 * SharePoint move on is back in sync with the bytes just written.
 */
export const recordLinkedVersion = async (
  tx: Transaction,
  {
    organizationId,
    workspaceId,
    entityId,
    entityVersionId,
    source,
    remoteCtag,
    userId,
    recordAuditEvent,
  }: RecordLinkedVersionOptions,
): Promise<LinkRecordOutcome> => {
  const remote = {
    webUrl: source.webUrl,
    remoteEtag: source.eTag,
    remoteCtag,
    remoteContentHash: source.contentHash,
    syncedVersionId: entityVersionId,
  };
  // audit: skip - written in the same transaction as the audited document or version, whose event carries this source
  const recorded = await tx
    .insert(sharepointFileLinks)
    .values({
      organizationId,
      workspaceId,
      entityId,
      driveId: source.driveId,
      itemId: source.itemId,
      createdBy: userId,
      ...remote,
    })
    .onConflictDoUpdate({
      target: [
        sharepointFileLinks.workspaceId,
        sharepointFileLinks.driveId,
        sharepointFileLinks.itemId,
      ],
      set: {
        ...remote,
        generation: sql`${sharepointFileLinks.generation} + 1`,
        updatedAt: sql`now()`,
      },
      setWhere: eq(sharepointFileLinks.entityId, entityId),
    })
    .returning({
      id: sharepointFileLinks.id,
      status: sharepointFileLinks.status,
      generation: sharepointFileLinks.generation,
    });
  const link = recorded.at(0);
  if (link === undefined) {
    return LINK_RECORD_OUTCOME.heldByAnotherDocument;
  }
  if (link.status !== SHAREPOINT_FILE_LINK_STATUS.inSync) {
    const moved = await transition({
      tx,
      spec: TRANSITIONS.sharepointFileLinks,
      id: link.id,
      options: {
        from: [link.status],
        to: SHAREPOINT_FILE_LINK_STATUS.inSync,
        fence: link.generation,
        nextFence: link.generation + 1,
        set: { seenEtag: null, seenAt: null, observedAt: null },
      },
      recordTransitionAuditEvent: async (auditTx) => {
        await recordAuditEvent(
          auditTx,
          linkStatusAuditEvent({
            workspaceId,
            entityId,
            linkId: link.id,
            from: link.status,
            to: SHAREPOINT_FILE_LINK_STATUS.inSync,
          }),
        );
      },
    });
    // The upsert above holds the row's lock in this transaction.
    if (moved.type === "stale") {
      panic("A SharePoint link moved under its own transaction");
    }
  }
  return LINK_RECORD_OUTCOME.recorded;
};
