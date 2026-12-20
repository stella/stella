import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  LIBRARY_COLLECTION_CYCLE_CODE,
  LIBRARY_COLLECTION_DEPTH_EXCEEDED_CODE,
  LIBRARY_COLLECTION_MAX_DEPTH,
  LIBRARY_COLLECTION_NOT_FOUND_CODE,
} from "@stll/api-contract/library";

import { libraryCollections } from "@/api/db/schema";
import {
  libraryCollectionParamsSchema,
  updateLibraryCollectionBodySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { readCapped } from "@/api/lib/db/read-bounded";
import { lockTree } from "@/api/lib/db/tree-parent-guard";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const MAX_COLLECTIONS_PER_ORG = 500;

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library collection mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Updates name or parent of one internal library collection scoped to the active organization.",
  },
  description:
    "Rename or move an internal library collection within the active organization.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryCollectionParamsSchema,
  body: updateLibraryCollectionBodySchema,
} satisfies HandlerConfig;

const subtreeHeight = (
  rootId: string,
  childrenByParent: ReadonlyMap<string | null, readonly string[]>,
): number => {
  const children = childrenByParent.get(rootId);
  if (!children) {
    return 1;
  }
  let maxChild = 0;
  for (const childId of children) {
    maxChild = Math.max(maxChild, subtreeHeight(childId, childrenByParent));
  }
  return 1 + maxChild;
};

const updateLibraryCollection = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { collectionId } = params;

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        // Even a rename needs the current parent for the patch and audit.
        await lockTree(tx, {
          tree: "libraryCollections",
          scopeId: organizationId,
        });
        const { rows: allCollections } = await readCapped(
          tx
            .select()
            .from(libraryCollections)
            .where(eq(libraryCollections.organizationId, organizationId)),
          MAX_COLLECTIONS_PER_ORG,
        );
        const existing = allCollections.find((c) => c.id === collectionId);
        if (!existing) {
          return { type: "not_found" as const };
        }

        const nextParentId =
          body.parentId !== undefined ? body.parentId : existing.parentId;
        const nextName = body.name ?? existing.name;
        const nextColor =
          body.color !== undefined ? body.color : existing.color;

        if (nextParentId !== existing.parentId && nextParentId !== null) {
          const parentById = new Map(
            allCollections.map((c) => [c.id, c.parentId]),
          );
          if (!parentById.has(nextParentId)) {
            return { type: "parent_not_found" as const };
          }
          let ancestorDepth = 0;
          let cursor: SafeId<"libraryCollection"> | null = nextParentId;
          while (cursor !== null) {
            if (cursor === collectionId) {
              return { type: "cycle" as const };
            }
            ancestorDepth += 1;
            cursor = parentById.get(cursor) ?? null;
          }
          const childrenByParent = new Map<string | null, string[]>();
          for (const col of allCollections) {
            const existingChildren = childrenByParent.get(col.parentId);
            if (existingChildren) {
              existingChildren.push(col.id);
            } else {
              childrenByParent.set(col.parentId, [col.id]);
            }
          }
          const height = subtreeHeight(collectionId, childrenByParent);
          if (ancestorDepth + height > LIBRARY_COLLECTION_MAX_DEPTH) {
            return { type: "depth_exceeded" as const };
          }
        }

        const [updated] = await tx
          .update(libraryCollections)
          .set({
            name: nextName,
            parentId: nextParentId,
            color: nextColor,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(libraryCollections.id, collectionId),
              eq(libraryCollections.organizationId, organizationId),
            ),
          )
          .returning();

        if (!updated) {
          return panic("Library collection update returned no row");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: updated.id,
          changes: {
            updated: {
              old: { name: existing.name, parentId: existing.parentId },
              new: { name: updated.name, parentId: updated.parentId },
            },
          },
        });

        return { type: "updated" as const, row: updated };
      }),
    );

    if (outcome.type === "not_found" || outcome.type === "parent_not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_COLLECTION_NOT_FOUND_CODE,
          message: "Library collection not found",
        }),
      );
    }

    if (outcome.type === "cycle") {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_COLLECTION_CYCLE_CODE,
          message:
            "A collection cannot be moved inside itself or its descendant",
        }),
      );
    }

    if (outcome.type === "depth_exceeded") {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_COLLECTION_DEPTH_EXCEEDED_CODE,
          message: `Collections can be nested at most ${String(LIBRARY_COLLECTION_MAX_DEPTH)} levels deep`,
        }),
      );
    }

    return Result.ok(outcome.row);
  },
);

export default updateLibraryCollection;
