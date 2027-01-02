import { Result } from "better-result";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  ENTITY_DELETE_MODE,
  ENTITY_DELETE_MODES,
  FOLDER_NOT_EMPTY_REFUSAL_CODE,
} from "@stll/api-contract/entity-delete";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  desktopEditSessions,
  documentProcessingRuns,
  entities,
  entityDeletionCleanupRequests,
  entityVersions,
  fields,
  folioCollabRooms,
  workspaces,
} from "@/api/db/schema";
import { onMatter } from "@/api/db/scoped";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  lockEditsBeforeDocuments,
  lockWorkspaceLifecycle,
  withAggregateEntityBatch,
  withAggregateFolioCollabRoomBatch,
  withAggregateParentBatch,
} from "@/api/lib/db/aggregate-lock";
import {
  detachKeptDraftsOnTx,
  endEditsKeepingText,
} from "@/api/lib/entities/end-edits";
import {
  confirmedUnsavedTextSchema,
  refuseEndingText,
} from "@/api/lib/entities/ending-text";
import { validateEntityRemovalState } from "@/api/lib/entities/entity-removal-state";
import { unsavedCopyObjectKeys } from "@/api/lib/entities/unsaved-document-copies";
import { handoffCommittedEntityDeletionCleanupBatch } from "@/api/lib/entity-deletion-cleanup-handoff";
import { enqueueEntityDeletionCleanup } from "@/api/lib/entity-deletion-cleanup-queue";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  extractFieldFileRefs,
  filterUnreferencedFieldFileRefs,
} from "@/api/lib/files/field-file-refs";
import {
  createFileKey,
  createOcrSearchablePdfKey,
} from "@/api/lib/files/utils";
import { collectFolioCollabStoredRoomFiles } from "@/api/lib/folio-collab-rooms";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  forEachOcrDerivativePage,
  ocrDerivativeCursorFilter,
  ocrDerivativePageOrder,
} from "@/api/lib/ocr-derivative-pages";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import {
  flushSearchRepairsAfterCommit,
  flushWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueWorkspaceSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";
import { touchMatterActivity } from "@/api/lib/workspaces/matter-activity";

import { selectCanonicalFileContents } from "./delete-file-snapshot";
import { withContents } from "./deletion-tree";

const deleteEntitiesBodySchema = v.object({
  entityIds: v.pipe(
    v.array(resourceIdSchema("entity")),
    v.minLength(1),
    v.maxLength(LIMITS.entitiesPageSizeMax),
  ),
  mode: v.optional(
    v.pipe(
      v.picklist(ENTITY_DELETE_MODES),
      v.description(
        "What happens to items inside the named folders: with_contents " +
          "(default) deletes them too; only_if_empty deletes nothing and " +
          "answers folder_not_empty while a named folder holds an item that " +
          "is not itself named.",
      ),
    ),
  ),
  confirmedUnsavedText: confirmedUnsavedTextSchema,
});

type DeleteEntitiesBodySchema = v.InferOutput<typeof deleteEntitiesBodySchema>;

export type DeleteEntitiesHandlerProps = {
  enqueueCleanup?: (
    requestId: SafeId<"entityDeletionCleanupRequest">,
  ) => Promise<void>;
  flushSearchRepairs?: typeof flushWorkspaceSearchRepairs;
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  deletedByUserId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  body: DeleteEntitiesBodySchema;
};

export const deleteEntitiesHandler = async function* ({
  enqueueCleanup = enqueueEntityDeletionCleanup,
  flushSearchRepairs = flushWorkspaceSearchRepairs,
  safeDb,
  organizationId,
  workspaceId,
  deletedByUserId,
  recordAuditEvent,
  body,
}: DeleteEntitiesHandlerProps) {
  const txOutcome = yield* Result.await(
    onMatter(
      safeDb,
      workspaceId,
    )(async (tx) => {
      await lockLegalHoldOrganization({
        tx,
        organizationId,
        mode: "share",
      });
      await lockWorkspaceLifecycle(tx, workspaceId);
      const named = inArray(entities.id, body.entityIds);
      // This read precedes the row locks, so an item can still leave a folder
      // after it. Only the named items may go in `only_if_empty` mode; what a
      // folder holds by then is decided under the locks.
      const selected =
        body.mode === ENTITY_DELETE_MODE.onlyIfEmpty
          ? named
          : withContents(workspaceId, body.entityIds);
      const deletionEntities = await tx
        .select({ id: entities.id })
        .from(entities)
        .where(and(eq(entities.workspaceId, workspaceId), selected));
      const deletionEntityIds = deletionEntities.map(({ id }) => id);
      const entityHolds = await requireNoHold({
        tx,
        organizationId,
        target: { type: "entities", entityIds: deletionEntityIds },
      });
      if (entityHolds.isErr()) {
        return { status: "rejected" as const, error: entityHolds.error };
      }
      await withAggregateParentBatch({
        tx,
        organizationIds: [],
        workspaceIds: [workspaceId],
        mode: "update",
      });
      const workspaceRows = await tx
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .limit(1);
      if (!workspaceAcceptsWrites(workspaceRows.at(0)?.status)) {
        return {
          status: "rejected" as const,
          error: new HandlerError({
            status: 409,
            message: "Workspace is not active",
          }),
        };
      }

      await lockEditsBeforeDocuments(tx, {
        workspaceId,
        entityIds: deletionEntityIds,
      });

      // Room pointer publication and version deletion both lock a room before
      // its entity. Follow that order so the cleanup request captures the last
      // committed snapshot pointer without introducing an inverse lock edge.
      const collabRoomCandidates = await tx
        .select({ id: folioCollabRooms.id })
        .from(folioCollabRooms)
        .where(
          and(
            eq(folioCollabRooms.workspaceId, workspaceId),
            inArray(folioCollabRooms.entityId, deletionEntityIds),
          ),
        )
        .orderBy(asc(folioCollabRooms.id))
        .limit(Math.max(1, deletionEntityIds.length * LIMITS.propertiesCount));
      const collabRooms = await withAggregateFolioCollabRoomBatch({
        tx,
        ids: collabRoomCandidates.map(({ id }) => ({ id, workspaceId })),
        mode: "update",
      });

      // OCR dispatch takes this same entity fence before changing a run to
      // `running`. The committed entity deletion is the durable withdrawal
      // fence; storage cleanup happens later from a durable request, never
      // while this transaction owns locks.
      const lockedEntities =
        deletionEntityIds.length === 0
          ? []
          : await withAggregateEntityBatch({
              tx,
              ids: deletionEntityIds.map((id) => ({ id, workspaceId })),
              mode: "update",
              limit: deletionEntityIds.length,
            });
      // A folder's descendants can conceal a missing selection in a count
      // comparison. Check each requested root against the locked tree.
      const lockedIds = new Set(lockedEntities.map(({ id }) => id));
      if (
        lockedIds.size !== deletionEntityIds.length ||
        body.entityIds.some((id) => !lockedIds.has(id))
      ) {
        return {
          status: "rejected" as const,
          error: new HandlerError({
            status: 404,
            code: "entity_not_found",
            message: "Entity not found",
          }),
        };
      }
      if (body.mode === ENTITY_DELETE_MODE.onlyIfEmpty) {
        // Read after the row locks: filing an item in a folder takes a key
        // share on the folder's row, so one that arrived first is visible here
        // and a later one waits for this deletion.
        const contents = await tx
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.workspaceId, workspaceId),
              inArray(entities.parentId, body.entityIds),
              notInArray(entities.id, body.entityIds),
            ),
          )
          .limit(1);
        if (contents.length > 0) {
          return {
            status: "rejected" as const,
            error: new HandlerError({
              status: 409,
              code: FOLDER_NOT_EMPTY_REFUSAL_CODE,
              message: "Folder is not empty",
              hint: "Nothing was deleted. Leave the folder out, move its contents, or delete with mode with_contents.",
            }),
          };
        }
      }
      if (lockedEntities.some(({ readOnly }) => readOnly)) {
        return {
          status: "rejected" as const,
          error: new HandlerError({
            status: 409,
            message: "Entity is read-only",
          }),
        };
      }

      const removalState = await validateEntityRemovalState({
        tx,
        workspaceId,
        entityIds: deletionEntityIds,
        operation: "delete",
        now: new Date(),
      });
      if (removalState.isErr()) {
        return {
          status: "rejected" as const,
          error: removalState.error,
        };
      }
      // Under the locks of the edits and the documents: text saved since the
      // person was asked is read here, and none can follow.
      const endingText = await refuseEndingText({
        tx,
        organizationId,
        workspaceId,
        userId: deletedByUserId,
        ending: { type: "documents", entityIds: deletionEntityIds },
        confirmedUnsavedText: body.confirmedUnsavedText,
      });
      if (endingText !== null) {
        return { status: "rejected" as const, error: endingText };
      }

      const entityVersionIds = tx
        .select({ id: entityVersions.id })
        .from(entityVersions)
        .innerJoin(entities, eq(entityVersions.entityId, entities.id))
        .where(
          and(
            eq(entities.workspaceId, workspaceId),
            inArray(entities.id, deletionEntityIds),
          ),
        );

      const fieldRows = await tx
        .select({
          content: fields.content,
          entityVersionId: fields.entityVersionId,
          id: fields.id,
        })
        .from(fields)
        .where(
          and(
            inArray(fields.entityVersionId, entityVersionIds),
            sql`${fields.content}->>'type' = 'file'`,
          ),
        );

      const entityIdByCurrentVersionId = new Map(
        lockedEntities.flatMap(({ currentVersionId, id }) =>
          currentVersionId === null ? [] : [[currentVersionId, id] as const],
        ),
      );
      const currentFileByEntityId = selectCanonicalFileContents(
        fieldRows,
        entityIdByCurrentVersionId,
      );

      const fileRefs = fieldRows.flatMap((row) =>
        extractFieldFileRefs(row.content),
      );
      const unreferencedFileRefs = await filterUnreferencedFieldFileRefs({
        tx,
        workspaceId,
        fileRows: fileRefs,
        excludedEntityIds: deletionEntityIds,
      });

      // A long-lived document accumulates one OCR run per version and field,
      // so the derivative set is unbounded. Record it as bounded cleanup
      // request pages instead of capping how much a caller may delete.
      const cleanupRequestIds: SafeId<"entityDeletionCleanupRequest">[] = [];
      const recordCleanupRequest = async (s3Keys: string[]): Promise<void> => {
        if (s3Keys.length === 0) {
          return;
        }
        const cleanupRequestId = createSafeId<"entityDeletionCleanupRequest">();
        // audit: skip — outbox bookkeeping for the deletion this transaction
        // already audits; the request rows carry no user-visible state.
        await tx.insert(entityDeletionCleanupRequests).values({
          id: cleanupRequestId,
          organizationId,
          workspaceId,
          s3Keys,
        });
        cleanupRequestIds.push(cleanupRequestId);
      };

      await recordCleanupRequest(
        unreferencedFileRefs.map(({ fileId, mimeType }) =>
          createFileKey({ organizationId, workspaceId, fileId, mimeType }),
        ),
      );
      await recordCleanupRequest(
        collabRooms.flatMap((room) =>
          collectFolioCollabStoredRoomFiles(room).map(({ fileId, mimeType }) =>
            createFileKey({
              fileId,
              mimeType,
              organizationId,
              workspaceId,
            }),
          ),
        ),
      );
      await recordCleanupRequest(
        await unsavedCopyObjectKeys(tx, {
          organizationId,
          workspaceId,
          entityIds: deletionEntityIds,
        }),
      );
      await forEachOcrDerivativePage({
        readPage: async (cursor, limit) =>
          await tx
            .select({ id: documentProcessingRuns.id })
            .from(documentProcessingRuns)
            .where(
              and(
                eq(documentProcessingRuns.workspaceId, workspaceId),
                inArray(documentProcessingRuns.entityId, deletionEntityIds),
                ocrDerivativeCursorFilter(cursor),
              ),
            )
            .orderBy(() => [...ocrDerivativePageOrder()])
            .limit(limit),
        onPage: async (runs) =>
          await recordCleanupRequest(
            runs.map(({ id }) =>
              createOcrSearchablePdfKey({
                organizationId,
                workspaceId,
                runId: id,
              }),
            ),
          ),
      });

      const endedEdits =
        deletionEntityIds.length === 0
          ? []
          : await endEditsKeepingText({
              tx,
              organizationId,
              workspaceId,
              where: inArray(desktopEditSessions.entityId, deletionEntityIds),
              reason: "document_deleted",
              actorUserId: deletedByUserId,
              now: new Date(),
            });
      await detachKeptDraftsOnTx({
        tx,
        workspaceId,
        entityIds: deletionEntityIds,
        recordAuditEvent,
      });

      // Cascade: entities → entityVersions → fields →
      // justifications (all cascade).
      const deleted = await tx
        .delete(entities)
        .where(
          and(
            eq(entities.workspaceId, workspaceId),
            inArray(entities.id, deletionEntityIds),
          ),
        )
        .returning({
          id: entities.id,
          kind: entities.kind,
          name: entities.name,
          parentId: entities.parentId,
        });

      await touchMatterActivity({ tx, workspaceId, at: new Date() });
      await enqueueWorkspaceSearchRepairs(tx, [workspaceId]);

      await recordAuditEvent(tx, [
        ...endedEdits,
        ...deleted.map((entity) => {
          const file = currentFileByEntityId.get(entity.id);
          return {
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            resourceId: entity.id,
            changes: {
              deleted: {
                old: {
                  kind: entity.kind,
                  name: entity.name,
                  parentId: entity.parentId,
                  ...(file
                    ? {
                        fileName: sanitizeFilename(file.fileName),
                        mimeType: file.mimeType,
                      }
                    : {}),
                },
                new: null,
              },
            },
          };
        }),
      ]);

      return {
        status: "deleted" as const,
        cleanupRequestIds,
      };
    }),
  );
  if (txOutcome.status === "rejected") {
    return Result.err(
      LegalHoldActiveError.is(txOutcome.error)
        ? legalHoldRefusal(txOutcome.error)
        : txOutcome.error,
    );
  }
  // Accelerate only a bounded prefix. The requests are already committed and
  // the reconciler claims every `pending` row on its own schedule, so a
  // deletion that produced many pages must not fan out an unbounded number of
  // queue calls or hold its response open behind the slowest one.
  await handoffCommittedEntityDeletionCleanupBatch({
    captureDeliveryError: captureError,
    enqueueCleanup,
    requestIds: txOutcome.cleanupRequestIds,
  });

  // The items' own search documents went with their rows.
  flushSearchRepairsAfterCommit({
    flush: flushSearchRepairs,
    ids: [workspaceId],
    context: handlerErrorContext("deleteEntitiesHandler.flushSearchRepairs"),
  });

  return Result.ok({});
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete documents, folders, or tasks from one matter, together " +
    "with their versions, field values, and stored files. Refused while any of " +
    "them is read-only or has a document-processing run in flight; unlike " +
    "entities.versions.delete this is a real delete, not a tombstone. A folder " +
    "takes everything inside it along; mode only_if_empty refuses instead.",
  permissions: { entity: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityFileRealtimeUpdates,
  mcp: { type: "tool", name: "delete_document" },
  body: deleteEntitiesBodySchema,
} satisfies WorkspaceHandlerConfig;

const deleteEntities = createSafeHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    workspaceId,
    body,
    recordAuditEvent,
  }) {
    return yield* deleteEntitiesHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      workspaceId,
      deletedByUserId: user.id,
      recordAuditEvent,
      body,
    });
  },
);

export default deleteEntities;
