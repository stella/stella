import { panic, Result } from "better-result";
import { and, eq, TransactionRollbackError } from "drizzle-orm";
import * as v from "valibot";

import {
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT,
  SHAREPOINT_SYNC_CONFLICT_STATUS,
} from "@stll/api-contract/sharepoint";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import type { ScopedDb } from "@/api/db/safe-db";
import { entities } from "@/api/db/schema";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  conflictNotFoundError,
  conflictView,
  decisionRefusal,
  readConflict,
  readConflictFiles,
  type SyncConflict,
  type VersionFile,
} from "@/api/handlers/sharepoint/conflicts/conflict-view";
import { assertSharepointConnectionEnabled } from "@/api/handlers/sharepoint/enablement";
import { driveItemStoreFailure } from "@/api/handlers/sharepoint/store-drive-item";
import {
  type ConflictRecorder,
  resolveSyncConflict,
} from "@/api/handlers/sharepoint/sync/sync-conflicts";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  documentWriteRefusal,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { readEntityVersionFile } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { storedFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { brandPersistedUserFileId } from "@/api/lib/safe-id-boundaries";

type SyncConflictResolveResult =
  (typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT)[keyof typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT];

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Copies the refused version's stored file into a new document when both are kept; the answer returns no stored-file bytes.",
  },
  description:
    "Decide a document's SharePoint sync conflict, as sharepoint.conflicts.list " +
    "lists it. Both versions stay in the document's history whatever the " +
    "decision. kept_both also makes the refused version a new document " +
    "beside this one, not linked to SharePoint; compared records that the " +
    "two versions were compared (compare Word versions with " +
    "documents.compare, base remoteVersionId and target localVersionId); " +
    "dismissed keeps SharePoint's version alone. A conflict is decided once " +
    "SharePoint's file is a version of the document; its decisions list " +
    "what applies. Deciding a closed conflict again changes nothing and " +
    "answers already_resolved. Refused while the matter is archived.",
  permissions: { workspace: ["read"], entity: ["create", "update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityFileRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: false,
  },
  params: v.strictObject({
    workspaceId: resourceIdSchema("workspace"),
    entityId: resourceIdSchema("entity"),
    conflictId: resourceIdSchema("sharepointSyncConflict"),
  }),
  body: v.strictObject({
    resolution: v.picklist(Object.values(SHAREPOINT_SYNC_CONFLICT_DECISION)),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "A decision moves one conflict from open to resolved through its transition; keeping both creates the new document through createEntityFromBuffer, which takes the matter's own locks, and resolves the conflict in that document's transaction, so a concurrent decision rolls the document back.",
  },
} satisfies WorkspaceHandlerConfig;

const keepBothStoreThrew = failureSink({
  event: "sharepoint_conflict.keep_both_store_threw",
  expected: [],
});

type KeepBothOptions = {
  recorder: ConflictRecorder;
  scopedDb: ScopedDb;
  userId: SafeId<"user">;
  signal: AbortSignal;
  conflict: SyncConflict;
  local: VersionFile;
  parentId: SafeId<"entity"> | null;
};

type KeptDocument = { entityId: SafeId<"entity">; fileName: string };

/**
 * The refused version as a new document beside the linked one; null when
 * another decision closed the conflict first. The conflict resolves in the
 * new document's transaction, so that decision rolls the document back.
 */
const keepBoth = async ({
  recorder,
  scopedDb,
  userId,
  signal,
  conflict,
  local,
  parentId,
}: KeepBothOptions): Promise<Result<KeptDocument | null, HandlerError>> => {
  const { organizationId, workspaceId, recordAuditEvent } = recorder;
  const scanned = await readEntityVersionFile(
    {
      entityId: conflict.entityId,
      workspaceId,
      entityVersionId: conflict.localVersionId,
      fileId: brandPersistedUserFileId(local.content.id),
      fileName: local.content.fileName,
      mimeType: local.content.mimeType,
      sizeBytes: local.content.sizeBytes,
      filePropertyId: local.propertyId,
    },
    organizationId,
    signal,
  );
  if (Result.isError(scanned)) {
    return Result.err(scanned.error);
  }
  // The copy holds bytes stored and scanned before, so their stored
  // attribute and warnings carry over.
  const scanWarnings = local.content.scanWarnings;
  const race = { decidedFirst: false };
  const created = await Result.tryPromise(
    async () =>
      await createEntityFromBuffer({
        authority: CALLER_AUTHORIZED,
        scopedDb,
        organizationId,
        workspaceId,
        userId,
        recordAuditEvent,
        buffer: scanned.value.bytes,
        fileName: local.content.fileName,
        mimeType: local.content.mimeType,
        encryption: storedFileEncryption(local.content),
        parentId,
        scanWarnings,
        afterCreate: async (tx, document) => {
          const resolved = await resolveSyncConflict(tx, {
            recorder,
            link: { id: conflict.linkId, entityId: conflict.entityId },
            conflictId: conflict.id,
            closing: {
              resolution: SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
              keptEntityId: document.entityId,
            },
          });
          if (!resolved) {
            race.decidedFirst = true;
            // The document writer reclaims the rolled-back document's bytes.
            tx.rollback();
          }
        },
      }),
  );
  if (Result.isError(created)) {
    if (
      race.decidedFirst &&
      created.error.cause instanceof TransactionRollbackError
    ) {
      return Result.ok(null);
    }
    // The throw is observed with its own grade, as a pulled version's store
    // is; the decision stays open for another try.
    observeFailure(created.error, { sink: keepBothStoreThrew });
    return Result.err(
      new HandlerError({
        status: 503,
        code: "upstream_unavailable",
        message: "Failed to keep the refused version as a new document",
      }),
    );
  }
  return created.value
    .mapError(driveItemStoreFailure)
    .map(({ entityId, fileName }) => ({ entityId, fileName }));
};

const resolveSharepointConflict = createSafeHandler(
  config,
  async function* ({
    body: { resolution },
    getWorkspaceAccess,
    params: { entityId, conflictId },
    recordAuditEvent,
    request,
    safeDb,
    scopedDb,
    session,
    user,
    workspaceId,
  }) {
    const organizationId = session.activeOrganizationId;
    yield* Result.await(
      assertSharepointConnectionEnabled({ organizationId, safeDb }),
    );
    if (
      !workspaceAcceptsWrites((await getWorkspaceAccess(workspaceId))?.status)
    ) {
      return Result.err(
        documentWriteRefusalHandlerError(
          documentWriteRefusal("workspace-not-active"),
        ),
      );
    }
    const scope = { workspaceId, entityId };
    const readDecidable = async () =>
      await safeDb(async (tx) => {
        const conflict = await readConflict(tx, { ...scope, conflictId });
        if (conflict === null) {
          return null;
        }
        const files = await readConflictFiles(tx, scope, [conflict]);
        return { conflict, files };
      });
    /** What the decision did, with the conflict as it now stands. */
    const answer = async (
      result: SyncConflictResolveResult,
      keptDocument: KeptDocument | null,
    ) =>
      (await readDecidable()).andThen((after) =>
        after === null
          ? Result.err(conflictNotFoundError())
          : Result.ok({
              result,
              conflict: conflictView(after.conflict, after.files),
              keptDocument,
            }),
      );

    const found = yield* Result.await(readDecidable());
    if (found === null) {
      return Result.err(conflictNotFoundError());
    }
    const { conflict, files } = found;
    if (conflict.status === SHAREPOINT_SYNC_CONFLICT_STATUS.resolved) {
      return await answer(
        SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved,
        null,
      );
    }
    const refusal = decisionRefusal(conflict, files, resolution);
    if (refusal !== null) {
      return Result.err(refusal);
    }
    const recorder: ConflictRecorder = {
      organizationId,
      workspaceId,
      recordAuditEvent,
    };
    const link = { id: conflict.linkId, entityId };

    switch (resolution) {
      case SHAREPOINT_SYNC_CONFLICT_DECISION.compared:
      case SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed: {
        const resolved = yield* Result.await(
          safeDb(
            async (tx) =>
              await resolveSyncConflict(tx, {
                recorder,
                link,
                conflictId,
                closing: { resolution },
              }),
          ),
        );
        return await answer(
          resolved
            ? SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved
            : SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved,
          null,
        );
      }
      case SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth: {
        // `decisionRefusal` answered that the history still holds the version.
        const local =
          files.get(conflict.localVersionId) ??
          panic("A conflict kept both without its refused version's file");
        const documents = yield* Result.await(
          safeDb(
            async (tx) =>
              await tx
                .select({ parentId: entities.parentId })
                .from(entities)
                .where(
                  and(
                    eq(entities.id, entityId),
                    eq(entities.workspaceId, workspaceId),
                  ),
                )
                .limit(1),
          ),
        );
        const document = documents.at(0);
        if (document === undefined) {
          // Deleting the document deletes its link and conflicts with it.
          return Result.err(conflictNotFoundError());
        }
        const kept = yield* Result.await(
          keepBoth({
            recorder,
            scopedDb,
            userId: user.id,
            signal: request.signal,
            conflict,
            local,
            parentId: document.parentId,
          }),
        );
        return await answer(
          kept === null
            ? SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved
            : SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved,
          kept,
        );
      }
      default:
        resolution satisfies never;
        return panic("Unhandled SharePoint sync conflict decision");
    }
  },
);

export default resolveSharepointConflict;
