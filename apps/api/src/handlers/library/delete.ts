import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { LIBRARY_WORK_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { libraryEditions, libraryWorks } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { BUFFER_INTENT_DELETE_TIMEOUT_MS } from "@/api/lib/buffer-intent-reconciliation";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import { libraryWorkParamsSchema } from "./schemas";

const LIBRARY_DELETE_OBJECT_FAILURE = failureSink({
  event: "library.work_delete_object_cleanup_failed",
  expected: [],
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Delete an internal library work and cascade-remove all its editions, revisions, sections, coverages, and citation occurrences.",
  permissions: { libraryWork: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryWorkParamsSchema,
} satisfies HandlerConfig;

const deleteLibraryWork = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { workId } = params;

    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        const [existing] = await tx
          .select({ id: libraryWorks.id, title: libraryWorks.title })
          .from(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!existing) {
          return null;
        }

        const editionKeys = await tx
          .select({ sourceObjectKey: libraryEditions.sourceObjectKey })
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.organizationId, organizationId),
              eq(libraryEditions.workId, workId),
            ),
          );

        await tx
          .delete(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          );

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: workId,
          changes: {
            deleted: {
              old: { title: existing.title, editionCount: editionKeys.length },
              new: null,
            },
          },
        });

        return {
          id: workId,
          objectKeys: editionKeys.map((e) => e.sourceObjectKey),
        };
      }),
    );

    if (!deleted) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_WORK_NOT_FOUND_CODE,
          message: "Library work not found",
        }),
      );
    }

    for (const objectKey of deleted.objectKeys) {
      const removed = await deleteOrganizationFileWithSignal(
        objectKey,
        AbortSignal.timeout(BUFFER_INTENT_DELETE_TIMEOUT_MS),
      );
      if (Result.isError(removed)) {
        observeFailure(removed.error, {
          sink: LIBRARY_DELETE_OBJECT_FAILURE,
          ctx: { organizationId },
        });
      }
    }

    return Result.ok({ deleted: true, id: deleted.id });
  },
);

export default deleteLibraryWork;
