import { panic, Result } from "better-result";
import { eq, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { entities } from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { nameDocumentFile } from "@/api/lib/entities/document-file-name";
import { normalizeEntityName } from "@/api/lib/entities/entity-name";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  flushEntitySearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { DOCUMENT_NAMING_RENAMED_ERROR_CODE } from "@/api/lib/uploads/document-naming/document-naming.logic";

type RenameEntityHandlerProps = {
  requiredKind?: "document" | undefined;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
  body: {
    entityId: SafeId<"entity">;
    name: string;
    /** Rename only while the entity still has this name; a rename since wins. */
    expectedName?: string;
  };
};

type RenameEntityDependencies = {
  enqueueEntitySearchRepairs: typeof enqueueEntitySearchRepairs;
  flushEntitySearchRepairs: typeof flushEntitySearchRepairs;
};

export const createRenameEntityHandler = ({
  enqueueEntitySearchRepairs: enqueueRepairs,
  flushEntitySearchRepairs: flushRenamedSearchRepairs,
}: RenameEntityDependencies) =>
  async function* ({
    safeDb,
    requiredKind,
    workspaceId,
    recordAuditEvent,
    body,
  }: RenameEntityHandlerProps) {
    const txResult = yield* Result.await(
      safeDb(async (tx) => {
        // The matter before the document, as a deletion takes them: settling
        // the automatic name below refers to both.
        await lockForWrite(tx, {
          organizationIds: [],
          workspaceIds: [workspaceId],
        });
        const entityLock = await withAggregateRowQuery({
          tx,
          aggregate: "entity",
          id: { id: body.entityId, workspaceId },
          mode: "update",
          select: (lockTx) =>
            lockTx
              .select({
                id: entities.id,
                workspaceId: entities.workspaceId,
                currentVersionId: entities.currentVersionId,
                kind: entities.kind,
                name: entities.name,
                readOnly: entities.readOnly,
              })
              .from(entities),
        });
        const entity = entityLock.rows.at(0);

        if (
          !entity ||
          (requiredKind !== undefined && entity.kind !== requiredKind)
        ) {
          return {
            ok: false as const,
            status: 404 as const,
            message: "Entity not found",
          };
        }
        if (entity.readOnly) {
          return {
            ok: false as const,
            status: 409 as const,
            message: "Entity is read-only",
          };
        }
        if (
          body.expectedName !== undefined &&
          entity.name !== body.expectedName
        ) {
          return {
            ok: false as const,
            status: 409 as const,
            message: "Entity was renamed",
          };
        }

        const allowEmpty = entity.kind === "task";
        if (!allowEmpty && body.name === "") {
          return {
            ok: false as const,
            status: 400 as const,
            message: "Entity name is required",
          };
        }
        // Plain string: the brand proves the write, and stays out of the response.
        const name: string = normalizeEntityName(body.name, { allowEmpty });
        await tx
          .update(entities)
          .set({ name, updatedAt: new Date() })
          .where(eq(entities.id, body.entityId));

        if (body.expectedName === undefined && entity.kind === "document") {
          // A person's rename of a new upload in a matter that names uploads
          // overrules the automatic name, even while the upload's text is
          // still being extracted: the settled run makes a later dispatch for
          // this version a no-op.
          // audit: skip - naming bookkeeping; the rename itself is audited below.
          await tx.execute(sql`
            INSERT INTO document_naming_runs (
              id, organization_id, workspace_id, entity_id,
              entity_version_id, source_name, status, error_code
            )
            SELECT ${Bun.randomUUIDv7()}, w.organization_id, e.workspace_id,
              e.id, ev.id, ${name}, 'cancelled', ${DOCUMENT_NAMING_RENAMED_ERROR_CODE}
            FROM entities e
            INNER JOIN entity_versions ev
              ON ev.id = e.current_version_id
              AND ev.entity_id = e.id
              AND ev.workspace_id = e.workspace_id
              AND ev.version_number = 1
            INNER JOIN workspaces w
              ON w.id = e.workspace_id
              AND w.document_naming_enabled
            WHERE e.id = ${body.entityId}
              AND e.workspace_id = ${workspaceId}
            ON CONFLICT DO NOTHING
          `);
        }

        // The table column reads the file's own name, so it follows.
        const file =
          name === ""
            ? null
            : await nameDocumentFile(tx, {
                workspaceId,
                entityVersionId:
                  entity.currentVersionId ??
                  panic("Entity has no currentVersion"),
                name,
                previousName: entity.name,
              });

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: body.entityId,
          metadata: { kind: entity.kind },
          changes: {
            name: {
              old: entity.name,
              new: name,
            },
          },
        });

        await enqueueRepairs(tx, [body.entityId]);

        return { ok: true as const, name, file };
      }),
    );

    if (!txResult.ok) {
      return Result.err(
        new HandlerError({
          status: txResult.status,
          message: txResult.message,
        }),
      );
    }

    flushSearchRepairsAfterCommit({
      flush: flushRenamedSearchRepairs,
      ids: [body.entityId],
      context: handlerErrorContext("createRenameEntityHandler.flushRepairs"),
    });

    return Result.ok({
      entityId: body.entityId,
      name: txResult.name,
      file: txResult.file,
    });
  };

export const renameEntityHandler = createRenameEntityHandler({
  enqueueEntitySearchRepairs,
  flushEntitySearchRepairs,
});
