import { Result } from "better-result";
import { and, eq, inArray, notExists } from "drizzle-orm";

import { LIBRARY_WORK_NOT_FOUND_CODE } from "@stll/api-contract/library";

import {
  libraryEditions,
  libraryRevisionParts,
  librarySourceFiles,
  libraryWorks,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { reserveObjectCleanupIntentsForKey } from "@/api/lib/buffer-intent-reconciliation";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cleanupLibrarySourceObject } from "@/api/lib/library/source-upload";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";

import { libraryWorkParamsSchema } from "./schemas";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Deletes an internal library work and its cascading editions, revisions, and source objects.",
  },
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

    // Snapshot object keys and reserve durable cleanup intents before deleting
    // DB rows so transient S3 failures are reconciled asynchronously.
    const existingAssets = yield* Result.await(
      safeDb(async (tx) => {
        const [work] = await tx
          .select({ id: libraryWorks.id })
          .from(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .limit(1);
        if (!work) {
          return null;
        }
        const editions = await tx
          .select({
            id: libraryEditions.id,
            sourceObjectKey: libraryEditions.sourceObjectKey,
          })
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.organizationId, organizationId),
              eq(libraryEditions.workId, workId),
            ),
          );
        const editionIds = editions.map((e) => e.id);
        const partSources =
          editionIds.length > 0
            ? await tx
                .select({
                  sourceFileId: librarySourceFiles.id,
                  objectKey: librarySourceFiles.objectKey,
                })
                .from(libraryRevisionParts)
                .innerJoin(
                  librarySourceFiles,
                  and(
                    eq(
                      librarySourceFiles.id,
                      libraryRevisionParts.sourceFileId,
                    ),
                    eq(
                      librarySourceFiles.organizationId,
                      libraryRevisionParts.organizationId,
                    ),
                  ),
                )
                .where(
                  and(
                    eq(libraryRevisionParts.organizationId, organizationId),
                    inArray(libraryRevisionParts.editionId, editionIds),
                  ),
                )
            : [];

        const objectKeys = [
          ...new Set([
            ...editions.map((e) => e.sourceObjectKey),
            ...partSources.map((p) => p.objectKey),
          ]),
        ];
        const sourceFileIds = [
          ...new Set(partSources.map((p) => p.sourceFileId)),
        ];
        return { objectKeys, sourceFileIds };
      }),
    );

    if (existingAssets === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_WORK_NOT_FOUND_CODE,
          message: "Library work not found",
        }),
      );
    }

    const reservedResults = await Promise.all(
      existingAssets.objectKeys.map(async (objectKey) => ({
        objectKey,
        // db-await-in-loop: each edition S3 object reserves its own cleanup intent before cascade delete
        result: await reserveObjectCleanupIntentsForKey({
          safeDb,
          organizationId,
          objectKey,
          workspaceIds: [],
        }),
      })),
    );
    const reservedCleanup: {
      objectKey: string;
      intentIds: SafeId<"pendingUpload">[];
    }[] = [];
    for (const { objectKey, result } of reservedResults) {
      if (Result.isError(result)) {
        return Result.err(result.error);
      }
      reservedCleanup.push({ objectKey, intentIds: result.value });
    }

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

        if (existingAssets.sourceFileIds.length > 0) {
          await tx.delete(librarySourceFiles).where(
            and(
              eq(librarySourceFiles.organizationId, organizationId),
              inArray(librarySourceFiles.id, existingAssets.sourceFileIds),
              notExists(
                tx
                  .select({ id: libraryRevisionParts.id })
                  .from(libraryRevisionParts)
                  .where(
                    and(
                      eq(libraryRevisionParts.organizationId, organizationId),
                      eq(
                        libraryRevisionParts.sourceFileId,
                        librarySourceFiles.id,
                      ),
                    ),
                  ),
              ),
            ),
          );
        }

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

        return { id: workId };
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

    // db-await-in-loop: each edition S3 object completes its own post-delete cleanup intent
    await Promise.all(
      reservedCleanup.map(
        async (item) =>
          await cleanupLibrarySourceObject({
            safeDb,
            organizationId,
            objectKey: item.objectKey,
            intentIds: item.intentIds,
            writeState: S3_OBJECT_WRITE_CERTAINTY.CONFIRMED,
          }),
      ),
    );

    return Result.ok({ deleted: true, id: deleted.id });
  },
);

export default deleteLibraryWork;
