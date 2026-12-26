import { panic } from "better-result";
/**
 * Which matter document holds which SharePoint drive item, and the content
 * the document last took from it: one `sharepoint_file_links` row per
 * imported document, one document per item in a matter.
 */
import { and, eq, gt, isNull, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  type SharepointFileLinkMode,
  type SharepointFileLinkStatus,
  type SharepointLinkLastCheck,
} from "@stll/api-contract/sharepoint";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  entities,
  entityVersions,
  fields,
  sharepointFileLinks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { resolveWorkspaceMemberAccess } from "@/api/lib/db/member-authority";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import type { DocumentSource } from "@/api/lib/document-source";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

export type SharepointSource = Extract<DocumentSource, { kind: "sharepoint" }>;

/** What a matter holds of one drive item, as the item's link records it. */
export type SharepointLinkedCopy =
  | { type: "none" }
  /** The document still holds the version with the bytes last copied. */
  | {
      type: "copy";
      linkId: SafeId<"sharepointFileLink">;
      entityId: SafeId<"entity">;
      contentHash: string;
      generation: number;
    }
  /** The version with the bytes last copied was deleted from the document. */
  | {
      type: "copy-deleted";
      linkId: SafeId<"sharepointFileLink">;
      entityId: SafeId<"entity">;
      generation: number;
    };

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
        linkId: sharepointFileLinks.id,
        entityId: sharepointFileLinks.entityId,
        contentHash: sharepointFileLinks.remoteContentHash,
        generation: sharepointFileLinks.generation,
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
      ? {
          type: "copy-deleted",
          linkId: row.linkId,
          entityId: row.entityId,
          generation: row.generation,
        }
      : {
          type: "copy",
          linkId: row.linkId,
          entityId: row.entityId,
          contentHash: row.contentHash,
          generation: row.generation,
        };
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

type LinkLastCheckAuditOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  linkId: SafeId<"sharepointFileLink">;
  lastCheck: SharepointLinkLastCheck;
};

/** The audit event for a link whose last check now ended another way. */
export const linkLastCheckAuditEvent = ({
  workspaceId,
  entityId,
  linkId,
  lastCheck,
}: LinkLastCheckAuditOptions) => ({
  action: AUDIT_ACTION.UPDATE,
  resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
  resourceId: entityId,
  workspaceId,
  metadata: {
    operation: "sharepoint_link_last_check_changed",
    sharepointFileLinkId: linkId,
    lastCheck,
  },
});

/**
 * A member who has just granted access again: their synced links that the
 * check could not read while the grant was refused are due at once, the
 * backoff their misses built up cut to one, instead of waiting it out. One
 * miss stays: until that check reads the file, the link says it was missed. Runs in the member's own transaction, so it reaches the links
 * of the matters they can open, the only ones their check can read.
 */
export const resumeMemberLinkChecks = async (
  tx: Transaction,
  {
    organizationId,
    userId,
  }: { organizationId: SafeId<"organization">; userId: SafeId<"user"> },
): Promise<void> => {
  // audit: skip - schedules the member's link checks after their consent, which the callback audits
  await tx
    .update(sharepointFileLinks)
    .set({
      checkFailures: 1,
      nextCheckAt: sql`least(${sharepointFileLinks.nextCheckAt}, now())`,
    })
    .where(
      and(
        eq(sharepointFileLinks.organizationId, organizationId),
        eq(sharepointFileLinks.syncUserId, userId),
        eq(sharepointFileLinks.mode, SHAREPOINT_FILE_LINK_MODE.synced),
        gt(sharepointFileLinks.checkFailures, 0),
      ),
    );
};

type ReturnLinkToSyncOptions = {
  link: {
    id: SafeId<"sharepointFileLink">;
    status: SharepointFileLinkStatus;
    generation: number;
  };
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  recordAuditEvent: AuditRecorder;
};

/**
 * Moves a link that had seen SharePoint move on back in sync with the bytes
 * its document holds. Call it in the transaction that just wrote the link's
 * remote record: that write holds the row and set the generation it fences.
 */
const returnLinkToSync = async (
  tx: Transaction,
  { link, workspaceId, entityId, recordAuditEvent }: ReturnLinkToSyncOptions,
): Promise<void> => {
  const moved = await transition({
    tx,
    spec: TRANSITIONS.sharepointFileLinks,
    id: link.id,
    options: {
      from: [link.status],
      to: SHAREPOINT_FILE_LINK_STATUS.inSync,
      fence: link.generation,
      nextFence: link.generation + 1,
      set: {
        seenEtag: null,
        seenAt: null,
        observedAt: null,
        failureCode: null,
      },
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
  // The write before this one holds the row's lock in this transaction.
  if (moved.type === "stale") {
    panic("A SharePoint link moved under its own transaction");
  }
};

type RecordUnchangedCopyOptions = Pick<
  RecordLinkedVersionOptions,
  "workspaceId" | "entityId" | "source" | "remoteCtag" | "recordAuditEvent"
>;

/**
 * Records that the document already holds the bytes the item carries now, at
 * the tags SharePoint reports for them: a re-import that found nothing new.
 * A link that had seen SharePoint move on (a rename, or an ETag it could not
 * tell from new content) is back in sync, so the check stops reporting it
 * ahead. Writes nothing when the link records all of this already.
 */
export const recordUnchangedLinkedCopy = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
    source,
    remoteCtag,
    recordAuditEvent,
  }: RecordUnchangedCopyOptions,
): Promise<void> => {
  // audit: skip - records the tags of bytes the document already holds; a status move is audited by the transition below
  const updated = await tx
    .update(sharepointFileLinks)
    .set({
      webUrl: source.webUrl,
      remoteEtag: source.eTag,
      // Graph may omit the cTag; the one recorded for these bytes still holds.
      remoteCtag: sql`coalesce(${remoteCtag}::text, ${sharepointFileLinks.remoteCtag})`,
      generation: sql`${sharepointFileLinks.generation} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(sharepointFileLinks.workspaceId, workspaceId),
        eq(sharepointFileLinks.driveId, source.driveId),
        eq(sharepointFileLinks.itemId, source.itemId),
        eq(sharepointFileLinks.entityId, entityId),
        // An import of newer bytes since this one read the item keeps its tags.
        eq(sharepointFileLinks.remoteContentHash, source.contentHash),
        sql`(${sharepointFileLinks.remoteEtag} is distinct from ${source.eTag}
          or (${remoteCtag}::text is not null
            and ${sharepointFileLinks.remoteCtag} is distinct from ${remoteCtag})
          or ${sharepointFileLinks.webUrl} is distinct from ${source.webUrl}
          or ${sharepointFileLinks.status} <> ${SHAREPOINT_FILE_LINK_STATUS.inSync})`,
      ),
    )
    .returning({
      id: sharepointFileLinks.id,
      status: sharepointFileLinks.status,
      generation: sharepointFileLinks.generation,
    });
  const link = updated.at(0);
  if (
    link !== undefined &&
    link.status !== SHAREPOINT_FILE_LINK_STATUS.inSync
  ) {
    await returnLinkToSync(tx, {
      link,
      workspaceId,
      entityId,
      recordAuditEvent,
    });
  }
};

/**
 * Records that `entityVersionId` holds the item's bytes, creating the link or
 * moving it to that version. Call it inside the transaction that writes the
 * version, so the link commits or rolls back with it. When two imports of
 * one item race, the item's unique key admits one document; the other caller
 * gets `heldByAnotherDocument` and must roll its document back.
 *
 * Moving the link advances its generation, so a check that read the link
 * before this write cannot record what it saw over it; a link that had seen
 * SharePoint move on is back in sync with the bytes just written. A new link
 * is a snapshot and an existing one keeps its mode: `keepLinkUpToDate` is
 * the one way a link becomes synced, so that change is always audited.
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
    await returnLinkToSync(tx, {
      link,
      workspaceId,
      entityId,
      recordAuditEvent,
    });
  }
  return LINK_RECORD_OUTCOME.recorded;
};

type UpdateExistingLinkedVersionOptions = Pick<
  RecordLinkedVersionOptions,
  | "workspaceId"
  | "entityId"
  | "entityVersionId"
  | "source"
  | "remoteCtag"
  | "recordAuditEvent"
> & {
  linkId: SafeId<"sharepointFileLink">;
  expectedGeneration: number;
};

/**
 * Updates an existing link to point at `entityVersionId`, fenced on the link
 * `id` and `generation` the import planned against. Returns `false` if the
 * link was removed (unlinked) or advanced by another pull or import meanwhile,
 * so the caller can roll back the version instead of recreating the link or
 * overwriting a newer revision.
 */
export const updateExistingLinkedVersion = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
    linkId,
    expectedGeneration,
    entityVersionId,
    source,
    remoteCtag,
    recordAuditEvent,
  }: UpdateExistingLinkedVersionOptions,
): Promise<boolean> => {
  // audit: skip - written in the same transaction as the audited version, whose event carries this source
  const updated = await tx
    .update(sharepointFileLinks)
    .set({
      webUrl: source.webUrl,
      remoteEtag: source.eTag,
      remoteCtag,
      remoteContentHash: source.contentHash,
      syncedVersionId: entityVersionId,
      generation: expectedGeneration + 1,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(sharepointFileLinks.id, linkId),
        eq(sharepointFileLinks.workspaceId, workspaceId),
        eq(sharepointFileLinks.entityId, entityId),
        eq(sharepointFileLinks.generation, expectedGeneration),
      ),
    )
    .returning({
      id: sharepointFileLinks.id,
      status: sharepointFileLinks.status,
      generation: sharepointFileLinks.generation,
    });
  const link = updated.at(0);
  if (link === undefined) {
    return false;
  }
  if (link.status !== SHAREPOINT_FILE_LINK_STATUS.inSync) {
    await returnLinkToSync(tx, {
      link,
      workspaceId,
      entityId,
      recordAuditEvent,
    });
  }
  return true;
};

type LinkModeAuditOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  linkId: SafeId<"sharepointFileLink">;
  mode: SharepointFileLinkMode;
  /** The member who now keeps the link up to date; null on a snapshot. */
  syncUserId: string | null;
};

/** The audit event for a link whose mode or checking member was set. */
export const linkModeAuditEvent = ({
  workspaceId,
  entityId,
  linkId,
  mode,
  syncUserId,
}: LinkModeAuditOptions) => ({
  action: AUDIT_ACTION.UPDATE,
  resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
  resourceId: entityId,
  workspaceId,
  metadata: {
    operation: "sharepoint_link_mode_changed",
    sharepointFileLinkId: linkId,
    mode,
    syncUserId,
  },
});

type LinkKeeperOptions = {
  link: Pick<DocumentLink, "mode" | "syncUserId">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/**
 * The member who keeps the link up to date: its keeper while they still
 * reach the matter. A snapshot, or a keeper who left the matter, leaves the
 * link to whoever asks for it next.
 */
export const currentLinkKeeper = async (
  tx: Transaction,
  {
    link: { mode, syncUserId },
    organizationId,
    workspaceId,
  }: LinkKeeperOptions,
): Promise<SafeId<"user"> | null> => {
  if (mode !== SHAREPOINT_FILE_LINK_MODE.synced || syncUserId === null) {
    return null;
  }
  const keeper = brandPersistedUserId(syncUserId);
  const access = await resolveWorkspaceMemberAccess(
    { organizationId, userId: keeper, workspaceId },
    tx,
  );
  return access === null ? null : keeper;
};

type KeepLinkUpToDateOptions = {
  link: Pick<DocumentLink, "id" | "entityId" | "generation">;
  workspaceId: SafeId<"workspace">;
  keeper: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

/**
 * Makes the link `synced`, kept by `keeper`, unless it changed since `link`
 * was read. The one writer of a link becoming synced or changing keeper: the
 * keeper checks the file at once, with a former keeper's misses counted
 * as one: they do not delay it, and the link still says the file is unread. Answers whether it wrote.
 */
export const keepLinkUpToDate = async (
  tx: Transaction,
  { link, workspaceId, keeper, recordAuditEvent }: KeepLinkUpToDateOptions,
): Promise<boolean> => {
  const kept = await tx
    .update(sharepointFileLinks)
    .set({
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: keeper,
      nextCheckAt: sql`now()`,
      checkFailures: sql`least(${sharepointFileLinks.checkFailures}, 1)`,
      generation: link.generation + 1,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(sharepointFileLinks.id, link.id),
        eq(sharepointFileLinks.workspaceId, workspaceId),
        eq(sharepointFileLinks.generation, link.generation),
      ),
    )
    .returning({ id: sharepointFileLinks.id });
  if (kept.length === 0) {
    return false;
  }
  await recordAuditEvent(
    tx,
    linkModeAuditEvent({
      workspaceId,
      entityId: link.entityId,
      linkId: link.id,
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: keeper,
    }),
  );
  return true;
};

/** A document's version as it stands now, or one a member chose earlier. */
export type DocumentVersionRef =
  { type: "current" } | { type: "chosen"; id: SafeId<"entityVersion"> };

type ReadVersionFileFieldOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  version: DocumentVersionRef;
};

/**
 * The version and the field holding its file; null when it holds none, or was
 * deleted since it was chosen.
 */
export const readVersionFileField = async (
  tx: Transaction,
  { workspaceId, entityId, version }: ReadVersionFileFieldOptions,
) => {
  const rows = await tx
    .select({ versionId: entityVersions.id, fieldId: fields.id })
    .from(entities)
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.entityId, entities.id),
        eq(entityVersions.workspaceId, workspaceId),
        eq(
          entityVersions.id,
          version.type === "current" ? entities.currentVersionId : version.id,
        ),
        isNull(entityVersions.deletedAt),
      ),
    )
    .innerJoin(
      fields,
      and(
        eq(fields.entityVersionId, entityVersions.id),
        eq(fields.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(entities.id, entityId),
        eq(entities.workspaceId, workspaceId),
        sql`${fields.content}->>'type' = 'file'`,
      ),
    )
    .limit(1);
  return rows.at(0) ?? null;
};

/** A document's link as the link API reads and returns it. */
const DOCUMENT_LINK_COLUMNS = {
  entityId: sharepointFileLinks.entityId,
  id: sharepointFileLinks.id,
  driveId: sharepointFileLinks.driveId,
  itemId: sharepointFileLinks.itemId,
  webUrl: sharepointFileLinks.webUrl,
  mode: sharepointFileLinks.mode,
  syncUserId: sharepointFileLinks.syncUserId,
  status: sharepointFileLinks.status,
  seenEtag: sharepointFileLinks.seenEtag,
  seenAt: sharepointFileLinks.seenAt,
  observedAt: sharepointFileLinks.observedAt,
  failureCode: sharepointFileLinks.failureCode,
  checkFailures: sharepointFileLinks.checkFailures,
  remoteEtag: sharepointFileLinks.remoteEtag,
  remoteCtag: sharepointFileLinks.remoteCtag,
  remoteContentHash: sharepointFileLinks.remoteContentHash,
  syncedVersionId: sharepointFileLinks.syncedVersionId,
  generation: sharepointFileLinks.generation,
} as const;

/** A missing matter document remains distinct from one with no link. */
export const readDocumentWithLink = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
  }: {
    workspaceId: SafeId<"workspace">;
    entityId: SafeId<"entity">;
  },
) => {
  const rows = await tx
    .select({ id: entities.id, link: DOCUMENT_LINK_COLUMNS })
    .from(entities)
    .leftJoin(
      sharepointFileLinks,
      and(
        eq(sharepointFileLinks.workspaceId, entities.workspaceId),
        eq(sharepointFileLinks.entityId, entities.id),
      ),
    )
    .where(
      and(
        eq(entities.workspaceId, workspaceId),
        eq(entities.id, entityId),
        eq(entities.kind, "document"),
      ),
    )
    .limit(1);
  return rows.at(0);
};

/**
 * The link of one document, if it has one. A caller that writes it next
 * fences the write on the `generation` read here.
 */
export const readDocumentLink = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
  }: {
    workspaceId: SafeId<"workspace">;
    entityId: SafeId<"entity">;
  },
) => {
  const rows = await tx
    .select(DOCUMENT_LINK_COLUMNS)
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

export type DocumentLink = NonNullable<
  Awaited<ReturnType<typeof readDocumentLink>>
>;

/** The audit event for a link removed from its document. */
export const linkRemovedAuditEvent = ({
  workspaceId,
  entityId,
  linkId,
}: {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  linkId: SafeId<"sharepointFileLink">;
}) => ({
  action: AUDIT_ACTION.UPDATE,
  resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
  resourceId: entityId,
  workspaceId,
  metadata: {
    operation: "sharepoint_link_removed",
    sharepointFileLinkId: linkId,
  },
});
