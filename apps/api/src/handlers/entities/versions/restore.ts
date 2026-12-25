import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import {
  cellMetadata,
  entities,
  fields,
  justifications,
  workspaces,
} from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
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
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { processExtraction } from "@/api/lib/search/process-extraction";

const paramsSchema = workspaceParams({
  entityId: resourceIdSchema("entity"),
  versionId: resourceIdSchema("entityVersion"),
});

const config = {
  effect: "write",
  contract: "patch",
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

export default createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, user, recordAuditEvent }) {
    const userId = user.id;

    const nextVersionId = createSafeId<"entityVersion">();

    // Verify source version + entity state and create the new version
    // (copy-to-top) in one transaction under the entity row lock.
    const restoreOutcome = yield* Result.await(
      safeDb(async (tx) => {
        // Serialize with delete-version (which tombstones under the same entity
        // FOR UPDATE) before reading the source version so a concurrent delete
        // cannot tombstone the source mid-restore and resurrect withdrawn
        // content.
        await tx
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.id, params.entityId),
              eq(entities.workspaceId, workspaceId),
            ),
          )
          .for("update");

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

        const workspace = await tx.query.workspaces.findFirst({
          where: { id: { eq: workspaceId } },
          columns: { reference: true },
        });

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
          workspaceReference: workspace?.reference ?? null,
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

        await tx
          .update(workspaces)
          .set({ lastActivityAt: new Date() })
          .where(eq(workspaces.id, workspaceId));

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

        return {
          status: "restored" as const,
          versionNumber: nextVersionNumber,
        };
      }),
    );

    if (restoreOutcome.status === "not-found") {
      return Result.err(
        new HandlerError({ status: 404, message: "Version not found" }),
      );
    }
    if (restoreOutcome.status === "read-only") {
      return Result.err(
        new HandlerError({ status: 409, message: "Entity is read-only" }),
      );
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
