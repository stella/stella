import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { isFileProperty } from "@stll/api-contract/property-policy";

import { properties } from "@/api/db/schema";
import { propertyRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";
import { deletePlaybookPositionColumns } from "@/api/lib/properties/delete-playbook-columns";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete one custom property (column) from a matter, with every " +
    "value stored under it on every document version, plus its cell metadata " +
    "and list placements. System properties, file properties, and properties " +
    "another property depends on are refused.",
  permissions: { property: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: propertyRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  params: workspaceParams({ propertyId: resourceIdSchema("property") }),
} satisfies WorkspaceHandlerConfig;

const deleteProperty = createSafeHandler(
  config,
  // oxlint-disable-next-line require-yield -- manual Result.isError checks preserve foreign-key error mapping
  async function* ({
    safeDb,
    workspaceId,
    recordAuditEvent,
    params: { propertyId },
  }) {
    const deleteResult = await safeDb(async (tx) => {
      const propertyRows = await tx
        .select({
          id: properties.id,
          name: properties.name,
          content: properties.content,
          tool: properties.tool,
          system: properties.system,
          playbookSourceId: properties.playbookSourceId,
        })
        .from(properties)
        .where(
          and(
            eq(properties.id, propertyId),
            eq(properties.workspaceId, workspaceId),
          ),
        )
        .for("update");
      const property = propertyRows.at(0);

      if (!property) {
        return {
          ok: false as const,
          status: 404 as const,
          message: "Property not found",
        };
      }

      if (property.system) {
        return {
          ok: false as const,
          status: 400 as const,
          message: "System properties cannot be deleted",
        };
      }

      // File properties are system-managed until file-property creation exists.
      if (isFileProperty(property.content)) {
        return {
          ok: false as const,
          status: 400 as const,
          message: "File properties cannot be deleted",
        };
      }

      if (property.playbookSourceId === null) {
        await tx
          .delete(properties)
          .where(
            and(
              eq(properties.id, propertyId),
              eq(properties.workspaceId, workspaceId),
            ),
          );
      } else {
        await deletePlaybookPositionColumns({
          tx,
          workspaceId,
          playbookSourceId: property.playbookSourceId,
        });
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.PROPERTY,
        resourceId: propertyId,
        changes: {
          deleted: {
            old: {
              name: property.name,
              content: property.content,
              tool: property.tool,
            },
            new: null,
          },
        },
      });

      return { ok: true as const };
    });

    if (Result.isError(deleteResult)) {
      if (
        DatabaseError.is(deleteResult.error) &&
        deleteResult.error.code === PG_ERROR.FOREIGN_KEY_VIOLATION
      ) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Property is referenced by other properties",
          }),
        );
      }
      return Result.err(deleteResult.error);
    }

    if (!deleteResult.value.ok) {
      return Result.err(
        new HandlerError({
          status: deleteResult.value.status,
          message: deleteResult.value.message,
        }),
      );
    }

    return Result.ok({});
  },
);

export default deleteProperty;
