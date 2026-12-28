import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import {
  LIBRARY_COLLECTION_NOT_FOUND_CODE,
  LIBRARY_WORK_NOT_FOUND_CODE,
} from "@stll/api-contract/library";

import { libraryCollections, libraryCollectionWorks } from "@/api/db/schema";
import {
  libraryWorkParamsSchema,
  setWorkCollectionsBodySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { lockLibraryWorkForCollectionChange } from "@/api/lib/db/aggregate-lock";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Updating a book's collections invalidates organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Replaces collection memberships for one internal library work within the active organization.",
  },
  description:
    "Set the exact list of Zotero-style collections an internal library work belongs to.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryWorkParamsSchema,
  body: setWorkCollectionsBodySchema,
} satisfies HandlerConfig;

const setLibraryWorkCollections = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { workId } = params;
    const uniqueCollectionIds = [...new Set(body.collectionIds)];

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const work = await lockLibraryWorkForCollectionChange(tx, {
          organizationId,
          workId,
        });
        if (!work) {
          return { type: "work_not_found" as const };
        }

        if (uniqueCollectionIds.length > 0) {
          const foundCollections = await boundedAll({
            invariant: "library_collections primary key, one row per asked id",
            max: uniqueCollectionIds.length,
            table: "library_collections",
            query: (limit) =>
              tx
                .select({ id: libraryCollections.id })
                .from(libraryCollections)
                .where(
                  and(
                    eq(libraryCollections.organizationId, organizationId),
                    inArray(libraryCollections.id, uniqueCollectionIds),
                  ),
                )
                .limit(limit),
          });
          if (foundCollections.length !== uniqueCollectionIds.length) {
            return { type: "collection_not_found" as const };
          }
        }

        const previous = await tx
          .delete(libraryCollectionWorks)
          .where(
            and(
              eq(libraryCollectionWorks.organizationId, organizationId),
              eq(libraryCollectionWorks.workId, workId),
            ),
          )
          .returning({ collectionId: libraryCollectionWorks.collectionId });

        if (uniqueCollectionIds.length > 0) {
          await tx.insert(libraryCollectionWorks).values(
            uniqueCollectionIds.map((collectionId) => ({
              organizationId,
              collectionId,
              workId,
              addedBy: user.id,
            })),
          );
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: workId,
          changes: {
            collectionIds: {
              old: previous.map((row) => row.collectionId),
              new: uniqueCollectionIds,
            },
          },
        });

        return { type: "updated" as const, collectionIds: uniqueCollectionIds };
      }),
    );

    if (outcome.type === "work_not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_WORK_NOT_FOUND_CODE,
          message: "Library work not found",
        }),
      );
    }

    if (outcome.type === "collection_not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_COLLECTION_NOT_FOUND_CODE,
          message: "One or more library collections were not found",
        }),
      );
    }

    return Result.ok({ workId, collectionIds: outcome.collectionIds });
  },
);

export default setLibraryWorkCollections;
