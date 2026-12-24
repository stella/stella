import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import {
  LIBRARY_COLLECTION_DEPTH_EXCEEDED_CODE,
  LIBRARY_COLLECTION_MAX_DEPTH,
  LIBRARY_COLLECTION_NOT_FOUND_CODE,
} from "@stll/api-contract/library";

import { libraryCollections } from "@/api/db/schema";
import { libraryCollectionLimitError } from "@/api/handlers/library/collections/limit-error";
import { createLibraryCollectionBodySchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { lockTree } from "@/api/lib/db/tree-parent-guard";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library collection mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Creates a standalone internal library collection scoped to the active organization.",
  },
  description:
    "Create an internal library collection (or nested subcollection) for the active organization.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  body: createLibraryCollectionBodySchema,
} satisfies HandlerConfig;

const createLibraryCollection = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const collectionId = createSafeId<"libraryCollection">();
    const parentId = body.parentId ?? null;

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        await lockTree(tx, {
          tree: "libraryCollections",
          scopeId: organizationId,
        });
        const collections = await readBounded(
          tx
            .select({
              id: libraryCollections.id,
              parentId: libraryCollections.parentId,
            })
            .from(libraryCollections)
            .where(eq(libraryCollections.organizationId, organizationId)),
          LIMITS.libraryCollectionsPerOrganization - 1,
        );
        if (collections.type === "overflow") {
          return { type: "limit_reached" as const };
        }

        if (parentId !== null) {
          const parentById = new Map(
            collections.rows.map((c) => [c.id, c.parentId]),
          );
          if (!parentById.has(parentId)) {
            return { type: "parent_not_found" as const };
          }
          let depth = 1;
          let cursor: SafeId<"libraryCollection"> | null = parentId;
          while (cursor !== null) {
            depth += 1;
            if (depth > LIBRARY_COLLECTION_MAX_DEPTH) {
              return { type: "depth_exceeded" as const };
            }
            cursor = parentById.get(cursor) ?? null;
          }
        }

        const [row] = await tx
          .insert(libraryCollections)
          .values({
            id: collectionId,
            organizationId,
            parentId,
            name: body.name,
            color: body.color ?? null,
            createdBy: user.id,
          })
          .returning();

        if (!row) {
          return panic("Library collection insert returned no row");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: row.id,
          changes: {
            created: {
              old: null,
              new: { name: row.name, parentId: row.parentId },
            },
          },
        });

        return { type: "created" as const, row };
      }),
    );

    if (outcome.type === "limit_reached") {
      return Result.err(libraryCollectionLimitError());
    }

    if (outcome.type === "parent_not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_COLLECTION_NOT_FOUND_CODE,
          message: "Parent library collection not found",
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

export default createLibraryCollection;
