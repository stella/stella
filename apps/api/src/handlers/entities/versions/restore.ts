import { Result } from "better-result";
import { eq } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import {
  cellMetadata,
  entities,
  fields,
  justifications,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { keepDocumentName } from "@/api/lib/entities/document-file-name";
import {
  CELL_COMPANION_BATCH,
  planCellCompanions,
} from "@/api/lib/entity-versions/cell-companions";
import {
  CARRIED_FIELD_COLUMNS,
  carriedFieldValues,
} from "@/api/lib/entity-versions/field-clone-policy";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import {
  buildVersionStamp,
  nextEntityVersionNumber,
} from "@/api/lib/entity-versions/version-utils";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  decideFolioCollabRoomsOnReplace,
  lockDocumentFolioCollabRooms,
  moveSavedFolioCollabRooms,
  readSavedFolioCollabRooms,
} from "@/api/lib/folio-collab-rooms";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { processExtraction } from "@/api/lib/search/process-extraction";
import { touchMatterActivity } from "@/api/lib/workspaces/matter-activity";

const paramsSchema = workspaceParams({
  entityId: resourceIdSchema("entity"),
  versionId: resourceIdSchema("entityVersion"),
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Compares a shared edit's stored state with its version and returns version metadata.",
  },
  description:
    "Restore a historical document version by copying it into a new current version; the prior history remains intact.",
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  params: paramsSchema,
} satisfies WorkspaceHandlerConfig;

type RestoreTarget = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
};

/**
 * Locks what a restore changes, in the order of an uploaded version: the
 * matter's row, which keeps anyone from joining or publishing a room and
 * records the matter's activity at the end, then the document's rooms, then
 * the document.
 */
const lockRestoreTarget = async (
  tx: Transaction,
  { organizationId, workspaceId, entityId }: RestoreTarget,
) => {
  const { rows: matters } = await withAggregateRowQuery({
    tx,
    aggregate: "workspace",
    id: { id: workspaceId, organizationId },
    mode: "no key update",
    select: (lockTx) =>
      lockTx
        .select({
          id: workspaces.id,
          organizationId: workspaces.organizationId,
          reference: workspaces.reference,
          status: workspaces.status,
        })
        .from(workspaces),
  });
  const rooms = await lockDocumentFolioCollabRooms(tx, {
    workspaceId,
    entityId,
  });
  // Serialize with delete-version (which tombstones under the same entity
  // lock) before reading the source version, so a concurrent delete cannot
  // tombstone the source mid-restore and resurrect withdrawn content.
  await withAggregateRowQuery({
    tx,
    aggregate: "entity",
    id: { id: entityId, workspaceId },
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({ id: entities.id, workspaceId: entities.workspaceId })
        .from(entities),
  });
  const matter = matters.at(0);
  return {
    acceptsWrites: workspaceAcceptsWrites(matter?.status),
    reference: matter?.reference ?? null,
    rooms,
  };
};

const RESTORE_REFUSALS = {
  "workspace-not-active": {
    status: 409,
    code: "workspace_not_active",
    message: "The document's matter is archived or unavailable",
  },
  "not-found": {
    status: 404,
    code: "source_version_not_found",
    message: "Version not found",
  },
  "read-only": {
    status: 409,
    code: "entity_read_only",
    message: "Entity is read-only",
  },
  editing: {
    status: 409,
    code: "edit_session_open",
    message: "This document is being edited together right now.",
    hint: "Save and close the shared edit, wait two minutes, then restore the version again.",
    retryable: true,
  },
  unsaved: {
    status: 409,
    code: "edit_session_open",
    message: "The shared edit of this document has unsaved changes.",
    hint: "Open the shared edit and save it as a version, then restore the version again.",
  },
} as const satisfies Record<
  string,
  ConstructorParameters<typeof HandlerError>[0]
>;

const restoreRefusal = (status: keyof typeof RESTORE_REFUSALS) =>
  new HandlerError(RESTORE_REFUSALS[status]);

export default createSafeHandler(
  config,
  async function* ({
    safeDb,
    session,
    workspaceId,
    params,
    user,
    recordAuditEvent,
  }) {
    const userId = user.id;
    const organizationId = session.activeOrganizationId;

    const nextVersionId = createSafeId<"entityVersion">();

    const savedRooms = yield* Result.await(
      readSavedFolioCollabRooms({
        safeDb,
        organizationId,
        workspaceId,
        entityId: params.entityId,
      }),
    );

    // Verify source version + entity state and create the new version
    // (copy-to-top) in one transaction under the entity row lock.
    const restoreOutcome = yield* Result.await(
      safeDb(async (tx) => {
        const { acceptsWrites, reference, rooms } = await lockRestoreTarget(
          tx,
          { organizationId, workspaceId, entityId: params.entityId },
        );
        if (!acceptsWrites) {
          return { status: "workspace-not-active" as const };
        }

        const version = await tx.query.entityVersions.findFirst({
          where: {
            id: { eq: params.versionId },
            entityId: { eq: params.entityId },
            workspaceId: { eq: workspaceId },
            deletedAt: { isNull: true },
          },
          columns: { id: true, versionNumber: true },
          with: {
            fields: { columns: { id: true, ...CARRIED_FIELD_COLUMNS } },
          },
        });
        if (!version) {
          return { status: "not-found" as const };
        }

        const entity = await tx.query.entities.findFirst({
          where: {
            id: { eq: params.entityId },
            workspaceId: { eq: workspaceId },
          },
          columns: {
            docSequence: true,
            readOnly: true,
            currentVersionId: true,
          },
        });
        if (entity?.readOnly) {
          return { status: "read-only" as const };
        }
        const previousCurrentVersionId = entity?.currentVersionId ?? null;

        const roomOutcome = decideFolioCollabRoomsOnReplace({
          rooms,
          saved: savedRooms,
          currentVersionId: previousCurrentVersionId,
        });
        if (roomOutcome.type !== "replaceable") {
          return { status: roomOutcome.type };
        }

        // Allocate from MAX over all versions (incl. tombstoned) under the
        // entity lock, not source/current + 1, and inside the mutation tx so
        // concurrent restores serialize instead of racing to the same number.
        const nextVersionNumber = await nextEntityVersionNumber(tx, {
          entityId: params.entityId,
          workspaceId,
        });
        const nextVersionStamp = buildVersionStamp({
          docSequence: entity?.docSequence ?? null,
          versionNumber: nextVersionNumber,
          workspaceReference: reference,
        });

        await insertEntityVersion(tx, {
          createdBy: userId,
          entityId: params.entityId,
          id: nextVersionId,
          label: `Restored from v${String(version.versionNumber)}`,
          stamp: nextVersionStamp.stamp,
          versionNumber: nextVersionNumber,
          workspaceId,
        });

        // Clone all fields from the source version, with what they carry.
        const fieldClones = new Map(
          version.fields.map((field) => [field.id, createSafeId<"field">()]),
        );
        if (version.fields.length > 0) {
          await tx.insert(fields).values(
            version.fields.map((field) => ({
              ...carriedFieldValues(field),
              id: fieldClones.get(field.id) ?? createSafeId<"field">(),
              entityVersionId: nextVersionId,
              workspaceId,
            })),
          );
        }
        const { metadata, justifications: cited } = await planCellCompanions({
          tx,
          kind: "restore",
          sourceWorkspaceId: workspaceId,
          targetWorkspaceId: workspaceId,
          versions: [
            { sourceVersionId: version.id, targetVersionId: nextVersionId },
          ],
          fieldClones,
        });
        for (const rows of chunkItems(metadata, CELL_COMPANION_BATCH)) {
          await tx.insert(cellMetadata).values(rows);
        }
        for (const rows of chunkItems(cited, CELL_COMPANION_BATCH)) {
          await tx.insert(justifications).values(rows);
        }

        // Point entity to the new version

        await tx
          .update(entities)
          .set({
            currentVersionId: nextVersionId,
            lastEditedBy: userId,
            updatedAt: new Date(),
          })
          .where(eq(entities.id, params.entityId));

        await touchMatterActivity({ tx, workspaceId, at: new Date() });

        await recordAuditEvent(tx, [
          {
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
            resourceId: nextVersionId,
            changes: {
              created: {
                old: null,
                new: {
                  entityId: params.entityId,
                  versionNumber: nextVersionNumber,
                  restoredFromVersionId: params.versionId,
                  restoredFromVersionNumber: version.versionNumber,
                },
              },
            },
            metadata: {
              restoredFromVersionId: params.versionId,
            },
          },
          {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            resourceId: params.entityId,
            changes: {
              currentVersionId: {
                old: previousCurrentVersionId,
                new: nextVersionId,
              },
            },
          },
        ]);

        await keepDocumentName(tx, {
          workspaceId,
          entityId: params.entityId,
          previousVersionId: previousCurrentVersionId,
          recordAuditEvent,
        });
        await moveSavedFolioCollabRooms({
          tx,
          rooms: roomOutcome.move,
          versionId: nextVersionId,
          organizationId,
          workspaceId,
          recordAuditEvent,
        });

        return {
          status: "restored" as const,
          versionNumber: nextVersionNumber,
        };
      }),
    );

    if (restoreOutcome.status !== "restored") {
      return Result.err(restoreRefusal(restoreOutcome.status));
    }

    // The restore creates a brand-new current version. Queue extraction (or a
    // metadata-only index for entities without an extractable file) so the
    // search freshness fence does not hide the restored entity indefinitely.
    await processExtraction(params.entityId).catch((error: unknown) =>
      captureError(
        error,
        handlerErrorContext("versions.capture", {
          entityId: params.entityId,
          versionId: nextVersionId,
        }),
      ),
    );

    broadcastWorkspaceResourceUpdated(
      workspaceId,
      resourceRef({ type: RESOURCE_TYPE.ENTITY, id: params.entityId }),
    );

    return Result.ok({
      versionId: nextVersionId,
      versionNumber: restoreOutcome.versionNumber,
    });
  },
);
