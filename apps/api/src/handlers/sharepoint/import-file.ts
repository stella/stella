/**
 * One SharePoint file copied into a matter, as a snapshot or kept up to date.
 *
 * The bytes go through the same scan, encryption detection and document
 * write owners as an upload (`store-drive-item.ts`), so OCR, search
 * indexing, permissions and audit behave as for any uploaded file. Each
 * stored version records the drive item,
 * its ETag and the SHA-256 of the copied bytes as a `sharepoint` document
 * source, and the item's link (`file-links.ts`) names the document and the
 * version holding those bytes, written in the same transaction. A later
 * import of the same item into the same matter compares the digests, so it
 * adds a version only when the file's content changed in SharePoint, or when
 * the copied version was deleted, and is a no-op otherwise. The ETag is
 * provenance only: it also changes on a rename or a metadata edit.
 */
import { panic, Result, UnhandledException } from "better-result";
import { and, desc, eq, sql, TransactionRollbackError } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_REFUSAL_CODE,
  type SharepointFileLinkMode,
} from "@stll/api-contract/sharepoint";
import { sha256Hex } from "@stll/sha256/bun";

import { member } from "@/api/db/auth-schema";
import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import { entities, entityVersions, sharepointFileLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  currentLinkKeeper,
  findLinkedCopy,
  keepLinkUpToDate,
  LINK_RECORD_OUTCOME,
  type LinkRecordOutcome,
  readDocumentLink,
  recordLinkedVersion,
  recordUnchangedLinkedCopy,
  type SharepointLinkedCopy,
  type SharepointSource,
  updateExistingLinkedVersion,
} from "@/api/handlers/sharepoint/file-links";
import {
  downloadSharepointFile,
  endsSharepointBatch,
  getSharepointDriveItem,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import {
  createDriveItemDocument,
  DRIVE_ITEM_SURFACE,
  driveItemStoreFailure,
  inspectDriveItemBytes,
  type InspectedDriveItemBytes,
  STORE_THREW,
  storeOrFail,
  writeDriveItemVersion,
} from "@/api/handlers/sharepoint/store-drive-item";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import {
  authorizeDocumentWrite,
  authorizeDocumentWriteAccess,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  type RequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

/** What an import does with one drive item, given what the matter holds. */
export type SharepointImportPlan =
  | { type: "create" }
  | {
      type: "version";
      linkId: SafeId<"sharepointFileLink">;
      entityId: SafeId<"entity">;
      generation: number;
    }
  | { type: "unchanged"; entityId: SafeId<"entity"> };

export const planSharepointImport = ({
  linked,
  contentHash,
}: {
  /** What the matter holds of this item, as its link records it. */
  linked: SharepointLinkedCopy;
  /** SHA-256 of the bytes SharePoint holds now. */
  contentHash: string;
}): SharepointImportPlan => {
  switch (linked.type) {
    case "none":
      return { type: "create" };
    case "copy":
      return linked.contentHash === contentHash
        ? { type: "unchanged", entityId: linked.entityId }
        : {
            type: "version",
            linkId: linked.linkId,
            entityId: linked.entityId,
            generation: linked.generation,
          };
    case "copy-deleted":
      // The document stays the item's document: the copy comes back as a
      // new version of it, not as a second document.
      return {
        type: "version",
        linkId: linked.linkId,
        entityId: linked.entityId,
        generation: linked.generation,
      };
    default: {
      linked satisfies never;
      return panic("Unhandled SharePoint linked copy");
    }
  }
};

/** One requested item's outcome; failures do not stop the other items. */
export type SharepointImportResult = {
  driveId: string;
  itemId: string;
} & (
  | {
      status: "created" | "versioned";
      entityId: SafeId<"entity">;
      name: string;
      versionNumber: number;
    }
  | { status: "unchanged"; entityId: SafeId<"entity">; name: string }
  | { status: "failed"; code: string; message: string }
  /** Not imported before this request ended; send it again. */
  | { status: "deferred" }
);

type ImportTarget = {
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  workspace: AccessibleWorkspace | null;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  recordAuditEvent: AuditRecorder;
  parentId: SafeId<"entity"> | null;
  /** Whether the imported files' links keep them up to date. */
  mode: SharepointFileLinkMode;
};

/**
 * An import asking for `synced` makes the caller the link's keeper, unless a
 * member who still reaches the matter keeps it. Returns `false` when the
 * expected link was removed concurrently (e.g. unlinked during download).
 */
const keepUpToDateIfVacant = async (
  tx: Transaction,
  { organizationId, workspaceId, userId, recordAuditEvent }: ImportTarget,
  entityId: SafeId<"entity">,
): Promise<boolean> => {
  const link = await readDocumentLink(tx, { workspaceId, entityId });
  if (link === null) {
    return false;
  }
  if (
    (await currentLinkKeeper(tx, { link, organizationId, workspaceId })) !==
    null
  ) {
    return true;
  }
  // A link changed since the read was claimed by a concurrent request; its
  // choice stands.
  await keepLinkUpToDate(tx, {
    link,
    workspaceId,
    keeper: userId,
    recordAuditEvent,
  });
  return true;
};

type ItemLookup = Parameters<typeof findLinkedCopy>[0];

/**
 * Read-repair for items imported before links existed: their only record is
 * the `sharepoint` source of the versions they wrote. The newest such version
 * becomes the link's synced version, as the link would name it had it been
 * written with that import: a tombstoned one too, so the item keeps its
 * document and the next import adds a version to it. The link is attributed
 * to that version's author. This is the one request-path read that filters
 * JSONB. It runs on every link miss, the first import of any item included;
 * once an item is linked, its re-imports skip it. Remove it once a bounded
 * backfill has linked every earlier import. Returns the version it linked, or
 * `null` when the matter holds no earlier import of the item.
 */
const linkEarlierImport = async ({
  lookup: { safeDb, workspaceId, driveId, itemId },
  organizationId,
}: {
  lookup: ItemLookup;
  organizationId: SafeId<"organization">;
}) => {
  const containment = JSON.stringify({
    kind: "sharepoint",
    driveId,
    itemId,
  });
  return await safeDb(async (tx) => {
    const findImported = async () =>
      await tx
        .select({
          entityId: entityVersions.entityId,
          entityVersionId: entityVersions.id,
          // A version names its author without a foreign key, the link with
          // one: an author who is no longer a member of the organization, or
          // whose account is gone, leaves the link unattributed.
          createdBy: member.userId,
          source: entityVersions.source,
        })
        .from(entityVersions)
        .innerJoin(
          entities,
          and(
            eq(entities.id, entityVersions.entityId),
            eq(entities.workspaceId, workspaceId),
          ),
        )
        .leftJoin(
          member,
          and(
            eq(member.userId, entityVersions.createdBy),
            eq(member.organizationId, organizationId),
          ),
        )
        // Tombstoned versions included: a deleted copy keeps the item's document.
        .where(
          and(
            eq(entityVersions.workspaceId, workspaceId),
            sql`${entityVersions.source} @> ${containment}::text::jsonb`,
          ),
        )
        .orderBy(desc(entityVersions.createdAt))
        .limit(1)
        .then((rows) => rows.at(0));
    if ((await findImported()) === undefined) {
      return null;
    }
    // The matter before the document, as a deletion takes them: the link
    // refers to both. Read again under it, since the document may be gone.
    await lockForWrite(tx, {
      organizationIds: [],
      workspaceIds: [workspaceId],
    });
    const row = await findImported();
    if (row === undefined) {
      return null;
    }
    if (row.source?.kind !== "sharepoint") {
      return panic(
        "A SharePoint containment match must be a SharePoint source",
      );
    }
    // A concurrent import may have linked the item first; its link stands.
    // audit: skip - reconstructs the link from the source an earlier import recorded on its version
    await tx
      .insert(sharepointFileLinks)
      .values({
        organizationId,
        workspaceId,
        entityId: row.entityId,
        driveId,
        itemId,
        webUrl: row.source.webUrl,
        remoteEtag: row.source.eTag,
        remoteContentHash: row.source.contentHash,
        syncedVersionId: row.entityVersionId,
        createdBy: row.createdBy,
      })
      .onConflictDoNothing();
    return row.entityVersionId;
  });
};

/** What the matter holds of the item, linking an earlier import first. */
const findImportedCopy = async ({
  lookup,
  target,
}: {
  lookup: ItemLookup;
  target: ImportTarget;
}): Promise<Result<SharepointLinkedCopy, SafeDbError>> => {
  const linked = await findLinkedCopy(lookup);
  if (Result.isError(linked) || linked.value.type !== "none") {
    return linked;
  }
  const repaired = await linkEarlierImport({
    lookup,
    organizationId: target.organizationId,
  });
  if (Result.isError(repaired)) {
    return Result.err(repaired.error);
  }
  return repaired.value === null ? linked : await findLinkedCopy(lookup);
};

const failed = (
  { driveId, itemId }: { driveId: string; itemId: string },
  error: HandlerError,
): SharepointImportResult => ({
  driveId,
  itemId,
  status: "failed",
  code: error.code ?? `http_${error.status}`,
  message: error.message,
});

/**
 * Another import of the same item linked its document between this import's
 * lookup and its write, so this import's document was rolled back.
 */
const ITEM_LINKED_CONCURRENTLY = Symbol("item-linked-concurrently");

/** What a write's transaction hook recorded for the item's link. */
type LinkWrite = { outcome: LinkRecordOutcome | null };

const storeThrew = ({
  driveId,
  itemId,
}: {
  driveId: string;
  itemId: string;
}): SharepointImportResult => ({
  driveId,
  itemId,
  status: "failed",
  code: "store_failed",
  message: "The document could not be stored; import the file again",
});

const linkChangedConflict = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.linkChanged,
    message:
      "The SharePoint link changed while this file was imported; import it again",
    retryable: true,
  });

/**
 * The matter already holds the file's content. The link records the tags
 * SharePoint reports for it, so a rename or an ETag the check could not tell
 * from new content stops reading as ahead, and the mode the import asked
 * for, so choosing to keep a file up to date takes effect without a new
 * version.
 */
const unchangedItem = async ({
  ref,
  target,
  source,
  remoteCtag,
  entityId,
  name,
}: {
  ref: { driveId: string; itemId: string };
  target: ImportTarget;
  source: SharepointSource;
  remoteCtag: string | null;
  entityId: SafeId<"entity">;
  name: string;
}): Promise<Result<SharepointImportResult, SafeDbError>> => {
  const recorded = await target.safeDb(async (tx) => {
    await recordUnchangedLinkedCopy(tx, {
      workspaceId: target.workspaceId,
      entityId,
      source,
      remoteCtag,
      recordAuditEvent: target.recordAuditEvent,
    });
    if (target.mode === SHAREPOINT_FILE_LINK_MODE.synced) {
      return await keepUpToDateIfVacant(tx, target, entityId);
    }
    return true;
  });
  if (Result.isError(recorded)) {
    return Result.err(recorded.error);
  }
  if (!recorded.value) {
    return Result.ok(failed(ref, linkChangedConflict()));
  }
  return Result.ok({ ...ref, status: "unchanged", entityId, name });
};

type ImportFileOptions = {
  budget: RequestBudget;
  graphAccess: Parameters<typeof getSharepointDriveItem>[0]["graphAccess"];
  ref: { driveId: string; itemId: string };
  target: ImportTarget;
};

type StoreItemOptions = {
  plan: SharepointImportPlan;
  ref: { driveId: string; itemId: string };
  target: ImportTarget;
  name: string;
  inspected: InspectedDriveItemBytes;
  source: SharepointSource;
  remoteCtag: string | null;
};

/**
 * Carries out one plan. The link is written by the document writers' own
 * transaction hooks, so a document or version and its link commit together.
 */
const storeItem = async ({
  plan,
  ref,
  target,
  name,
  inspected,
  source,
  remoteCtag,
}: StoreItemOptions): Promise<
  Result<SharepointImportResult | typeof ITEM_LINKED_CONCURRENTLY, SafeDbError>
> => {
  /** Moves the item's link to the version just written, in its transaction. */
  const recordLink = async (
    tx: Transaction,
    {
      entityId,
      entityVersionId,
    }: {
      entityId: SafeId<"entity">;
      entityVersionId: SafeId<"entityVersion">;
    },
  ) => {
    const outcome = await recordLinkedVersion(tx, {
      organizationId: target.organizationId,
      workspaceId: target.workspaceId,
      entityId,
      entityVersionId,
      source,
      remoteCtag,
      userId: target.userId,
      recordAuditEvent: target.recordAuditEvent,
    });
    if (
      outcome === LINK_RECORD_OUTCOME.recorded &&
      target.mode === SHAREPOINT_FILE_LINK_MODE.synced
    ) {
      await keepUpToDateIfVacant(tx, target, entityId);
    }
    return outcome;
  };
  switch (plan.type) {
    case "unchanged":
      return await unchangedItem({
        ref,
        target,
        source,
        remoteCtag,
        entityId: plan.entityId,
        name,
      });
    case "create": {
      const linkWrite: LinkWrite = { outcome: null };
      const created = await storeOrFail(
        DRIVE_ITEM_SURFACE.import,
        async () =>
          createDriveItemDocument({
            authority: CALLER_AUTHORIZED,
            scopedDb: target.scopedDb,
            organizationId: target.organizationId,
            workspaceId: target.workspaceId,
            userId: target.userId,
            recordAuditEvent: target.recordAuditEvent,
            parentId: target.parentId,
            name,
            inspected,
            source,
            afterCreate: async (tx, { entityId, entityVersionId }) => {
              linkWrite.outcome = await recordLink(tx, {
                entityId,
                entityVersionId,
              });
              if (
                linkWrite.outcome === LINK_RECORD_OUTCOME.heldByAnotherDocument
              ) {
                // The document writer reclaims the rolled-back document's bytes.
                tx.rollback();
              }
            },
          }),
        // The hook rolled the creation back: another document holds the item.
        (cause) =>
          linkWrite.outcome === LINK_RECORD_OUTCOME.heldByAnotherDocument &&
          cause instanceof TransactionRollbackError
            ? ITEM_LINKED_CONCURRENTLY
            : undefined,
      );
      if (created === STORE_THREW) {
        return Result.ok(storeThrew(ref));
      }
      if (created === ITEM_LINKED_CONCURRENTLY) {
        return Result.ok(ITEM_LINKED_CONCURRENTLY);
      }
      return Result.ok(
        Result.isError(created)
          ? failed(ref, driveItemStoreFailure(created.error))
          : {
              ...ref,
              status: "created",
              entityId: created.value.entityId,
              name: created.value.fileName,
              versionNumber: 1,
            },
      );
    }
    case "version": {
      const access = authorizeDocumentWriteAccess({
        authority: target.memberRole,
        workspace: target.workspace,
        operation: {
          type: "new_version",
          workspaceId: target.workspaceId,
          entityId: plan.entityId,
        },
      });
      if (Result.isError(access)) {
        return Result.ok(failed(ref, driveItemStoreFailure(access.error)));
      }
      const authorized = await authorizeDocumentWrite({
        access: access.value,
        safeDb: target.safeDb,
      });
      if (Result.isError(authorized)) {
        return DocumentWriteRefusedError.is(authorized.error)
          ? Result.ok(failed(ref, driveItemStoreFailure(authorized.error)))
          : Result.err(authorized.error);
      }
      const rolledBack = { linkChanged: false };
      const ROLLED_BACK_LINK_CHANGED = Symbol("rolled-back-link-changed");
      const versioned = await storeOrFail(
        DRIVE_ITEM_SURFACE.import,
        async () =>
          writeDriveItemVersion({
            authority: CALLER_AUTHORIZED,
            safeDb: target.safeDb,
            organizationId: target.organizationId,
            workspaceId: target.workspaceId,
            entityId: plan.entityId,
            userId: target.userId,
            recordAuditEvent: target.recordAuditEvent,
            name,
            inspected,
            source,
            writePolicy: { type: "replace-current-file" },
            afterWrite: async (tx, { entityVersionId }) => {
              // Fence on the link id and generation observed when planning:
              // if the document was unlinked or a concurrent pull/import
              // advanced the link, roll back rather than recreating the link
              // or overwriting a newer revision.
              const updated = await updateExistingLinkedVersion(tx, {
                workspaceId: target.workspaceId,
                entityId: plan.entityId,
                linkId: plan.linkId,
                expectedGeneration: plan.generation,
                entityVersionId,
                source,
                remoteCtag,
                recordAuditEvent: target.recordAuditEvent,
              });
              if (!updated) {
                rolledBack.linkChanged = true;
                tx.rollback();
              }
              if (target.mode === SHAREPOINT_FILE_LINK_MODE.synced) {
                await keepUpToDateIfVacant(tx, target, plan.entityId);
              }
            },
          }),
        (cause) =>
          rolledBack.linkChanged &&
          UnhandledException.is(cause) &&
          cause.cause instanceof TransactionRollbackError
            ? ROLLED_BACK_LINK_CHANGED
            : undefined,
      );
      if (versioned === STORE_THREW) {
        return Result.ok(storeThrew(ref));
      }
      if (versioned === ROLLED_BACK_LINK_CHANGED) {
        return Result.ok(failed(ref, linkChangedConflict()));
      }
      return Result.ok(
        Result.isError(versioned)
          ? failed(ref, driveItemStoreFailure(versioned.error))
          : {
              ...ref,
              status: "versioned",
              entityId: versioned.value.entityId,
              name: versioned.value.fileName,
              versionNumber: versioned.value.versionNumber,
            },
      );
    }
    default: {
      plan satisfies never;
      return panic("Unhandled SharePoint import plan");
    }
  }
};

/**
 * Imports one item. Lost access or Graph throttling is an error of its own:
 * the request ends there, and the caller regains access or waits and sends
 * the rest again. That converges, since items already copied at their current
 * content are no-ops. A file the budget does not reach comes back deferred,
 * before anything of it is stored.
 */
export const importSharepointFile = async ({
  budget,
  graphAccess,
  ref,
  target,
}: ImportFileOptions): Promise<
  Result<SharepointImportResult, SharepointGraphError | SafeDbError>
> => {
  const deferred = { ...ref, status: "deferred" } as const;
  /** A step the budget refused leaves the file for the next request. */
  const unstored = (error: SafeDbError | RequestOutOfTimeError) =>
    error instanceof RequestOutOfTimeError
      ? Result.ok(deferred)
      : Result.err(error);
  const { signal } = budget;
  const item = await getSharepointDriveItem({ graphAccess, ...ref, signal });
  if (Result.isError(item)) {
    if (Result.isError(budget.remaining())) {
      return Result.ok(deferred);
    }
    return endsSharepointBatch(item.error)
      ? item
      : Result.ok(failed(ref, item.error));
  }
  const { eTag, webUrl, size, kind, name } = item.value;
  if (kind !== SHAREPOINT_ITEM_KIND.file) {
    return Result.ok(
      failed(
        ref,
        new HandlerError({
          status: 422,
          code: SHAREPOINT_REFUSAL_CODE.notAFile,
          message: "Only files can be imported, not folders or notebooks",
        }),
      ),
    );
  }
  if (size === null || size > FILE_SIZE_LIMIT_BYTES.document) {
    return Result.ok(
      failed(
        ref,
        new HandlerError({
          status: 413,
          code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
          message: `The file exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte document size limit`,
        }),
      ),
    );
  }
  if (eTag === null || webUrl === null) {
    return Result.ok(
      failed(
        ref,
        new HandlerError({
          status: 502,
          code: "upstream_unavailable",
          message: "Microsoft Graph did not report the file's version",
        }),
      ),
    );
  }

  const lookup = {
    safeDb: target.safeDb,
    workspaceId: target.workspaceId,
    ...ref,
  };
  const imported = await budget.store(
    async () => await findImportedCopy({ lookup, target }),
  );
  if (Result.isError(imported)) {
    return unstored(imported.error);
  }
  const bytes = await downloadSharepointFile({
    graphAccess,
    ...ref,
    maxBytes: FILE_SIZE_LIMIT_BYTES.document,
    signal,
  });
  if (Result.isError(bytes)) {
    if (Result.isError(budget.remaining())) {
      return Result.ok(deferred);
    }
    return endsSharepointBatch(bytes.error)
      ? bytes
      : Result.ok(failed(ref, bytes.error));
  }
  // Hash before the scan takes ownership of the buffer.
  const contentHash = sha256Hex(bytes.value);
  const plan = planSharepointImport({
    linked: imported.value,
    contentHash,
  });
  const source = {
    kind: "sharepoint",
    driveId: item.value.driveId,
    itemId: item.value.id,
    eTag,
    webUrl,
    contentHash,
  } satisfies SharepointSource;
  if (plan.type === "unchanged") {
    const unchanged = await budget.store(
      async () =>
        await unchangedItem({
          ref,
          target,
          source,
          remoteCtag: item.value.cTag,
          entityId: plan.entityId,
          name,
        }),
    );
    return Result.isError(unchanged)
      ? unstored(unchanged.error)
      : Result.ok(unchanged.value);
  }
  const inspected = await inspectDriveItemBytes({
    surface: DRIVE_ITEM_SURFACE.import,
    bytes: bytes.value,
    item: item.value,
  });
  if (Result.isError(inspected)) {
    return Result.ok(failed(ref, inspected.error));
  }
  const store = {
    ref,
    target,
    name,
    inspected: inspected.value,
    source,
    remoteCtag: item.value.cTag,
  } satisfies Omit<StoreItemOptions, "plan">;
  const stored = await budget.store(
    async () => await storeItem({ ...store, plan }),
  );
  if (Result.isError(stored)) {
    return unstored(stored.error);
  }
  if (stored.value !== ITEM_LINKED_CONCURRENTLY) {
    return Result.ok(stored.value);
  }
  // Another import of the item committed its document between this import's
  // lookup and its write: converge on that document. A second race in a row
  // is reported as a failed store, which a resend converges.
  const retried = await budget.store(async () => {
    const winner = await findLinkedCopy(lookup);
    return Result.isError(winner)
      ? Result.err(winner.error)
      : await storeItem({
          ...store,
          plan: planSharepointImport({ linked: winner.value, contentHash }),
        });
  });
  if (Result.isError(retried)) {
    return unstored(retried.error);
  }
  return Result.ok(
    retried.value === ITEM_LINKED_CONCURRENTLY
      ? storeThrew(ref)
      : retried.value,
  );
};
