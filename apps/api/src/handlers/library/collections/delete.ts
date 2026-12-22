import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { LIBRARY_COLLECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { libraryCollections } from "@/api/db/schema";
import { libraryCollectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { lockTree } from "@/api/lib/db/tree-parent-guard";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library collection deletion invalidates organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Deletes one internal library collection (and cascades subcollections and memberships; books remain intact).",
  },
  description:
    "Delete an internal library collection and its subcollections without deleting any books.",
  permissions: { libraryWork: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryCollectionParamsSchema,
} satisfies HandlerConfig;

const deleteLibraryCollection = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { collectionId } = params;

    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        await lockTree(tx, {
          tree: "libraryCollections",
          scopeId: organizationId,
        });
        const [row] = await tx
          .delete(libraryCollections)
          .where(
            and(
              eq(libraryCollections.id, collectionId),
              eq(libraryCollections.organizationId, organizationId),
            ),
          )
          .returning({
            id: libraryCollections.id,
            name: libraryCollections.name,
          });

        if (!row) {
          return null;
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: row.id,
          changes: {
            deleted: {
              old: { name: row.name },
              new: null,
            },
          },
        });

        return row;
      }),
    );

    if (!deleted) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_COLLECTION_NOT_FOUND_CODE,
          message: "Library collection not found",
        }),
      );
    }

    return Result.ok({ deleted: true, id: deleted.id });
  },
);

export default deleteLibraryCollection;
