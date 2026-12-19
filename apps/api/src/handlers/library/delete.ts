import { panic, Result } from "better-result";
import { and, eq, inArray, notExists, sql } from "drizzle-orm";

import { LIBRARY_WORK_NOT_FOUND_CODE } from "@stll/api-contract/library";
import { mapWithConcurrency } from "@stll/concurrency";
import { chunk } from "@stll/concurrency/chunk";
import { Temporal } from "@stll/time";

import {
  libraryEditions,
  libraryRevisionParts,
  librarySourceFiles,
  libraryWorks,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { OBJECT_WRITE_RECOVERY_DELAY_MS } from "@/api/lib/buffer-intent-reconciliation";
import { lockLibraryWorkForRemoval } from "@/api/lib/db/aggregate-lock";
import {
  consumeInBatches,
  DESTRUCTIVE_EFFECT_CHUNK_INSERT_BATCH_SIZE,
} from "@/api/lib/destructive-effect-chunks";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  insertWritingObjectCleanupIntents,
  lockOrganizationObjectIntentsForWriter,
} from "@/api/lib/files/object-cleanup-intent-fence";
import { cleanupLibrarySourceObject } from "@/api/lib/library/source-upload";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";

import { libraryWorkParamsSchema } from "./schemas";

const SOURCE_CLEANUP_CONCURRENCY = 4;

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

    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        await lockOrganizationObjectIntentsForWriter(tx, organizationId);
        const editions = await lockLibraryWorkForRemoval(tx, {
          organizationId,
          workId,
        });
        if (!editions) {
          return null;
        }
        const parts = await tx
          .selectDistinct({ id: libraryRevisionParts.sourceFileId })
          .from(libraryRevisionParts)
          .innerJoin(
            libraryEditions,
            eq(libraryEditions.id, libraryRevisionParts.editionId),
          )
          .where(
            and(
              eq(libraryEditions.workId, workId),
              eq(libraryRevisionParts.organizationId, organizationId),
            ),
          );
        const [work] = await tx
          .delete(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .returning({ id: libraryWorks.id, title: libraryWorks.title });
        if (!work) {
          return panic("Locked library work disappeared during removal");
        }

        const keys = new Set(
          editions.map(({ sourceObjectKey }) => sourceObjectKey),
        );
        for (const batch of chunk(
          parts,
          DESTRUCTIVE_EFFECT_CHUNK_INSERT_BATCH_SIZE,
        )) {
          // db-await-in-loop: bound parameters per delete on the same transaction connection.
          const orphans = await tx
            .delete(librarySourceFiles)
            .where(
              and(
                eq(librarySourceFiles.organizationId, organizationId),
                inArray(
                  librarySourceFiles.id,
                  batch.map(({ id }) => id),
                ),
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
            )
            .returning({ key: librarySourceFiles.objectKey });
          for (const { key } of orphans) {
            keys.add(key);
          }
        }

        // A multipart edition can reuse a source. Never reserve a key that
        // still belongs to another edition or retained source record.
        const nextAttemptAt = new Date(
          Temporal.Now.instant().epochMilliseconds +
            OBJECT_WRITE_RECOVERY_DELAY_MS,
        );
        const cleanup = [...keys].map((objectKey) => ({
          objectKey,
          id: createSafeId<"pendingUpload">(),
          organizationId,
          workspaceId: null,
          chatThreadId: null,
          nextAttemptAt,
        }));
        await consumeInBatches({
          items: cleanup,
          batchSize: DESTRUCTIVE_EFFECT_CHUNK_INSERT_BATCH_SIZE,
          consume: async (batch) => {
            const candidates = batch.map(({ objectKey }) => objectKey);
            const storedKey = sql<string>`${librarySourceFiles.objectKey}`;
            const retained = await tx
              .select({ key: storedKey.as("key") })
              .from(librarySourceFiles)
              .where(
                and(
                  eq(librarySourceFiles.organizationId, organizationId),
                  inArray(storedKey, candidates),
                ),
              )
              .union(
                tx
                  .select({ key: libraryEditions.sourceObjectKey })
                  .from(libraryEditions)
                  .where(
                    and(
                      eq(libraryEditions.organizationId, organizationId),
                      inArray(libraryEditions.sourceObjectKey, candidates),
                    ),
                  ),
              );
            for (const { key } of retained) {
              keys.delete(key);
            }
            await insertWritingObjectCleanupIntents(
              tx,
              batch.filter(({ objectKey }) => keys.has(objectKey)),
            );
          },
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
          resourceId: work.id,
          changes: {
            deleted: {
              old: { title: work.title, editionCount: editions.length },
              new: null,
            },
          },
        });
        return {
          id: work.id,
          cleanup: cleanup.filter(({ objectKey }) => keys.has(objectKey)),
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

    await mapWithConcurrency({
      items: deleted.cleanup,
      limit: SOURCE_CLEANUP_CONCURRENCY,
      operation: async ({ objectKey, id }) =>
        await cleanupLibrarySourceObject({
          safeDb,
          organizationId,
          objectKey,
          intentIds: [id],
          writeState: S3_OBJECT_WRITE_CERTAINTY.CONFIRMED,
        }),
    });

    return Result.ok({ deleted: true, id: deleted.id });
  },
);

export default deleteLibraryWork;
