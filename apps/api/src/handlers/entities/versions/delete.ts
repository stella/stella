import { Result } from "better-result";
import { and, asc, desc, eq, isNull, ne, or } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  desktopEditSessions,
  documentProcessingRuns,
  entities,
  entityVersions,
  extractedContent,
  fields,
  folioCollabRooms,
  pdfSigningSessions,
  searchDocuments,
} from "@/api/db/schema";
import { onMatter } from "@/api/db/scoped";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { keepDocumentName } from "@/api/lib/entities/document-file-name";
import { endEditsKeepingText } from "@/api/lib/entities/end-edits";
import {
  confirmedUnsavedTextSchema,
  refuseEndingText,
} from "@/api/lib/entities/ending-text";
import { lockDocxEditTarget } from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  broadcastWorkspaceResourceSetUpdated,
  broadcastWorkspaceResourceUpdated,
} from "@/api/lib/resource-realtime";
import { processExtraction } from "@/api/lib/search/process-extraction";
import {
  flushEntitySearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const paramsSchema = workspaceParams({
  entityId: resourceIdSchema("entity"),
  versionId: resourceIdSchema("entityVersion"),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Tombstone one version of a document: it disappears from listings, " +
    "downloads, and restores, but the row and its stored file are retained for " +
    "chain of custody. Deleting the current version promotes the next " +
    "surviving one; the last remaining version, a read-only document, and a " +
    "version still being processed are refused.",
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "delete_document" },
  params: paramsSchema,
  body: v.optional(
    v.strictObject({ confirmedUnsavedText: confirmedUnsavedTextSchema }),
  ),
} satisfies WorkspaceHandlerConfig;

type DeleteEntityVersionHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  deletedByUserId: SafeId<"user">;
  /** The value of the question the person said yes to; without it, text asks. */
  confirmedUnsavedText?: string | undefined;
  recordAuditEvent: AuditRecorder;
  processPromotedVersion?: typeof processExtraction;
};

export const deleteEntityVersionHandler = async function* ({
  safeDb,
  workspaceId,
  entityId,
  versionId,
  deletedByUserId,
  confirmedUnsavedText,
  recordAuditEvent,
  processPromotedVersion = processExtraction,
}: DeleteEntityVersionHandlerProps) {
  const params = { entityId, versionId };

  // All validation (live-version count, current-version promotion) and the
  // tombstone mutation run in ONE transaction, serialized on the owning entity
  // row via `FOR UPDATE`. Two concurrent deletes must not each observe more
  // than one live version and tombstone the last two, nor leave
  // currentVersionId pointing at a tombstone: locking the entity row forces the
  // racing deletes to run one at a time, so the second re-reads the live count
  // and current version the first already changed.
  //
  // Canonical docx-edit lock order (issue #1139): docx-edit advisory lock ->
  // desktop_edit_session rows -> entities row. Acquire every target lock for
  // this version in stable order before checking room ownership. A concurrent
  // first join must therefore publish its room before this handler decides
  // whether the version can be tombstoned.
  const txOutcome = yield* Result.await(
    onMatter(
      safeDb,
      workspaceId,
    )(async (tx) => {
      const workspace = await tx.query.workspaces.findFirst({
        where: { id: { eq: workspaceId } },
        columns: { organizationId: true },
      });
      if (!workspace) {
        return {
          ok: false as const,
          status: 404 as const,
          message: "Version not found",
        };
      }
      const hold = await requireNoHold({
        tx,
        organizationId: workspace.organizationId,
        target: { type: "entityVersion", entityVersionId: versionId },
      });
      if (hold.isErr()) {
        return {
          ok: false as const,
          status: 409 as const,
          message: hold.error.message,
          error: hold.error,
        };
      }
      // The matter before the edits, as a save takes them: making another
      // version current below needs the matter's row.
      await withAggregateLock({
        tx,
        aggregate: "workspace",
        id: { id: workspaceId, organizationId: workspace.organizationId },
        mode: "key share",
      });
      const targetProperties = await tx
        .select({ propertyId: fields.propertyId })
        .from(fields)
        .innerJoin(
          entityVersions,
          eq(fields.entityVersionId, entityVersions.id),
        )
        .where(
          and(
            eq(entityVersions.id, params.versionId),
            eq(entityVersions.entityId, params.entityId),
            eq(entityVersions.workspaceId, workspaceId),
          ),
        )
        .orderBy(asc(fields.propertyId))
        .limit(LIMITS.propertiesCount);
      for (const { propertyId } of targetProperties) {
        // db-await-in-loop: ordered advisory-lock acquisition; a single statement guarantees no evaluation order
        await lockDocxEditTarget({
          entityId: params.entityId,
          propertyId,
          tx,
          workspaceId,
        });
      }

      // Lock every edit owner anchored to this version first, whatever its
      // state, establishing the edit-state -> entity order: a session's base
      // never changes, so the cancellations below reach only rows locked
      // here or opened since. Desktop sessions can be cancelled below;
      // durable collaboration rooms must instead block the tombstone so their
      // shared working state never loses its base.
      await tx
        .select({ id: desktopEditSessions.id })
        .from(desktopEditSessions)
        .where(
          and(
            eq(desktopEditSessions.baseVersionId, params.versionId),
            eq(desktopEditSessions.workspaceId, workspaceId),
          ),
        )
        .for("update");
      await tx
        .select({ id: pdfSigningSessions.id })
        .from(pdfSigningSessions)
        .where(
          and(
            eq(pdfSigningSessions.baseVersionId, params.versionId),
            eq(pdfSigningSessions.workspaceId, workspaceId),
          ),
        )
        .for("update");
      const collabRooms = await tx
        .select({ id: folioCollabRooms.id })
        .from(folioCollabRooms)
        .where(
          and(
            or(
              eq(folioCollabRooms.baseVersionId, params.versionId),
              eq(folioCollabRooms.sourceVersionId, params.versionId),
            ),
            eq(folioCollabRooms.workspaceId, workspaceId),
          ),
        )
        .for("update");

      const lockedEntityRows = await tx
        .select({
          currentVersionId: entities.currentVersionId,
          readOnly: entities.readOnly,
        })
        .from(entities)
        .where(
          and(
            eq(entities.id, params.entityId),
            eq(entities.workspaceId, workspaceId),
          ),
        )
        .for("update");
      const lockedEntity = lockedEntityRows.at(0);
      // entityVersions FKs to entities, so a versionId can only resolve when its
      // entity row exists; a missing entity here means the version is
      // unaddressable, which reads as a 404 rather than a structural panic.
      if (!lockedEntity) {
        return {
          ok: false as const,
          status: 404 as const,
          message: "Version not found",
        };
      }

      // Verify the version belongs to this entity in this workspace and is not
      // already tombstoned (re-deleting a tombstoned version is a no-op 404).
      // Read under the entity lock so the checks below see a stable snapshot.
      const version = await tx.query.entityVersions.findFirst({
        where: {
          id: { eq: params.versionId },
          entityId: { eq: params.entityId },
          workspaceId: { eq: workspaceId },
          deletedAt: { isNull: true },
        },
        columns: { id: true, versionNumber: true },
      });
      if (!version) {
        return {
          ok: false as const,
          status: 404 as const,
          message: "Version not found",
        };
      }
      if (collabRooms.at(0)) {
        return {
          ok: false as const,
          status: 409 as const,
          message: "This version is required by a collaborative editing room",
        };
      }

      // A worker locks this entity immediately before moving the same version's
      // OCR run to `running`. Refuse the tombstone while that dispatch owns the
      // fence; otherwise a successful delete could race a provider request for
      // bytes that have just been withdrawn.
      const runningOcrRuns = await tx
        .select({ id: documentProcessingRuns.id })
        .from(documentProcessingRuns)
        .where(
          and(
            eq(documentProcessingRuns.entityId, params.entityId),
            eq(documentProcessingRuns.entityVersionId, params.versionId),
            eq(documentProcessingRuns.workspaceId, workspaceId),
            eq(documentProcessingRuns.status, "running"),
          ),
        )
        .limit(1);
      if (runningOcrRuns.at(0)) {
        return {
          ok: false as const,
          status: 409 as const,
          message: "Wait for document processing to finish before deleting",
        };
      }

      // Count live (non-tombstoned) versions under the lock — can't delete the
      // last one.
      const liveVersions = await tx
        .select({ id: entityVersions.id })
        .from(entityVersions)
        .where(
          and(
            eq(entityVersions.entityId, params.entityId),
            eq(entityVersions.workspaceId, workspaceId),
            isNull(entityVersions.deletedAt),
          ),
        )
        .orderBy(desc(entityVersions.versionNumber))
        .limit(LIMITS.versionsPerEntity);
      if (liveVersions.length <= 1) {
        return {
          ok: false as const,
          status: 400 as const,
          message: "Cannot delete the only remaining version",
        };
      }

      if (lockedEntity.readOnly) {
        return {
          ok: false as const,
          status: 409 as const,
          message: "Entity is read-only",
        };
      }

      // Under the locks above: text saved since the person was asked is read
      // here, before anything changes.
      const endingText = await refuseEndingText({
        tx,
        organizationId: workspace.organizationId,
        workspaceId,
        userId: deletedByUserId,
        ending: { type: "version", versionId: params.versionId },
        confirmedUnsavedText,
      });
      if (endingText !== null) {
        return { ok: false as const, refusal: endingText };
      }

      const isDeletingCurrent =
        lockedEntity.currentVersionId === params.versionId;

      // Chain-of-custody: a prior version is never hard-deleted, and its S3
      // objects are retained under legal hold. Tombstone the row (server clock
      // + actor) so every read / list / restore / download path excludes it
      // while the bytes and audit trail survive. The `fields` rows are
      // deliberately kept: they keep the version's files "referenced" so
      // unrelated cleanup paths cannot GC them.
      //
      // If tombstoning the current version, promote the next live version FIRST
      // (FK constraint on entities.currentVersionId is RESTRICT). The live-count
      // guard above guarantees at least one other non-tombstoned version exists.
      let promotedVersionId: typeof params.versionId | null = null;
      if (isDeletingCurrent) {
        const nextLatest = await tx
          .select({ id: entityVersions.id })
          .from(entityVersions)
          .where(
            and(
              eq(entityVersions.entityId, params.entityId),
              eq(entityVersions.workspaceId, workspaceId),
              ne(entityVersions.id, params.versionId),
              isNull(entityVersions.deletedAt),
            ),
          )
          .orderBy(desc(entityVersions.versionNumber))
          .limit(1);

        const next = nextLatest.at(0);
        if (next) {
          await tx
            .update(entities)
            .set({
              currentVersionId: next.id,
              updatedAt: new Date(),
            })
            .where(eq(entities.id, params.entityId));
          promotedVersionId = next.id;
        }
      }

      await tx
        .delete(extractedContent)
        .where(
          and(
            eq(extractedContent.entityId, params.entityId),
            eq(extractedContent.workspaceId, workspaceId),
            or(
              eq(extractedContent.sourceEntityVersionId, params.versionId),
              isDeletingCurrent
                ? isNull(extractedContent.sourceEntityVersionId)
                : undefined,
            ),
          ),
        );

      // The projection includes reference stamps from every live version.
      // Withdraw it atomically for current and historical tombstones alike;
      // the durable repair queued below rebuilds only from versions that remain
      // live. Missing search results are safer than serving withdrawn metadata
      // while asynchronous repair is pending.
      await tx
        .delete(searchDocuments)
        .where(
          and(
            eq(searchDocuments.entityId, params.entityId),
            eq(searchDocuments.workspaceId, workspaceId),
          ),
        );

      // Tombstone the version instead of deleting it. `fields` and S3 objects
      // stay; the row is hidden by the deletedAt filter on every read path.
      await tx
        .update(entityVersions)
        .set({ deletedAt: new Date(), deletedBy: deletedByUserId })
        .where(
          and(
            eq(entityVersions.id, params.versionId),
            eq(entityVersions.workspaceId, workspaceId),
          ),
        );

      // The projection carries every reference the document's live versions
      // hold, so tombstoning any of them changes it, not only the current one
      // whose promotion is handled above. Marked inside this transaction so
      // the repair shares the tombstone's fate.
      await enqueueEntitySearchRepairs(tx, [params.entityId]);

      // Withdraw desktop sessions in the same transaction so none can resume
      // from the tombstoned version. Durable collaboration rooms were rejected
      // above because they have no participant-owned close transition.
      const endedEdits = await endEditsKeepingText({
        tx,
        organizationId: workspace.organizationId,
        workspaceId,
        where: eq(desktopEditSessions.baseVersionId, params.versionId),
        reason: "version_withdrawn",
        actorUserId: deletedByUserId,
        now: new Date(),
      });
      // A signature over the tombstoned version could never be stored, so its
      // open signing exchanges end here, with the reason the browser shows.
      const cancelledSignings = await tx
        .update(pdfSigningSessions)
        .set({
          closeReason: "base_version_diverged",
          closedAt: new Date(),
          finalizeLeaseExpiresAt: null,
          status: "cancelled",
        })
        .where(
          and(
            eq(pdfSigningSessions.baseVersionId, params.versionId),
            eq(pdfSigningSessions.workspaceId, workspaceId),
            eq(pdfSigningSessions.status, "open"),
          ),
        )
        .returning({ id: pdfSigningSessions.id });
      const events: AuditEvent[] = [
        {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
          resourceId: params.versionId,
          changes: {
            deleted: {
              old: {
                entityId: params.entityId,
                versionNumber: version.versionNumber,
              },
              new: null,
            },
          },
        },
      ];
      if (promotedVersionId) {
        events.push({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: params.entityId,
          changes: {
            currentVersionId: {
              old: params.versionId,
              new: promotedVersionId,
            },
          },
        });
      }
      for (const ended of endedEdits) {
        events.push(ended);
      }
      for (const signing of cancelledSignings) {
        events.push({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
          resourceId: signing.id,
          changes: { status: { old: "open", new: "cancelled" } },
          metadata: { closeReason: "base_version_diverged" },
        });
      }
      await recordAuditEvent(tx, events);
      if (promotedVersionId) {
        await keepDocumentName(tx, {
          workspaceId,
          entityId: params.entityId,
          previousVersionId: params.versionId,
          recordAuditEvent,
        });
      }

      return { ok: true as const, promotedVersionId };
    }),
  );

  if (!txOutcome.ok) {
    if ("refusal" in txOutcome) {
      return Result.err(txOutcome.refusal);
    }
    if ("error" in txOutcome) {
      return Result.err(legalHoldRefusal(txOutcome.error));
    }
    return Result.err(
      new HandlerError({
        status: txOutcome.status,
        message: txOutcome.message,
      }),
    );
  }

  flushSearchRepairsAfterCommit({
    flush: flushEntitySearchRepairs,
    ids: [params.entityId],
    context: handlerErrorContext(
      "deleteEntityVersionHandler.flushEntitySearchRepairs",
    ),
  });

  const promotedVersionId = txOutcome.promotedVersionId;
  if (promotedVersionId !== null) {
    await processPromotedVersion(params.entityId).catch((error: unknown) =>
      captureError(
        error,
        handlerErrorContext("versions.deleteEntityVersionHandler", {
          entityId: params.entityId,
          versionId: promotedVersionId,
        }),
      ),
    );
  }

  broadcastWorkspaceResourceUpdated(
    workspaceId,
    resourceRef({ type: RESOURCE_TYPE.ENTITY, id: entityId }),
  );
  broadcastWorkspaceResourceSetUpdated(workspaceId, RESOURCE_TYPE.USER_FILE);

  return Result.ok({ deleted: true });
};

export default createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    params,
    body,
    user,
    recordAuditEvent,
  }) {
    return yield* deleteEntityVersionHandler({
      safeDb,
      workspaceId,
      entityId: params.entityId,
      versionId: params.versionId,
      deletedByUserId: user.id,
      confirmedUnsavedText: body?.confirmedUnsavedText,
      recordAuditEvent,
    });
  },
);
