import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { entities, workspaces } from "@/api/db/schema";
import { entityKindSchema } from "@/api/db/schema-validators";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, withDescription } from "@/api/lib/custom-schema";
import { allocateEntityStamp } from "@/api/lib/document-counter";
import { normalizeEntityName } from "@/api/lib/entities/entity-name";
import { validateParentId } from "@/api/lib/entities/validate-parent-id";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { flushSearchAfterCommit } from "@/api/lib/search/search-after-commit";
import { checkEntityCreateCapacityForInsert } from "@/api/lib/uploads/entity-create";

const createEntityBodySchema = v.object({
  kind: v.optional(
    withDescription(
      entityKindSchema,
      "Entity kind to create; defaults to 'document'. Only valid when creating.",
    ),
  ),
  parentId: v.optional(v.nullable(resourceIdSchema("entity"))),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
});

type CreateEntityBodySchema = v.InferOutput<typeof createEntityBodySchema>;

export type CreateEntitiesHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  body: CreateEntityBodySchema;
};

export const createEntitiesHandler = async function* ({
  safeDb,
  workspaceId,
  userId,
  recordAuditEvent,
  body,
}: CreateEntitiesHandlerProps) {
  const parentId = body.parentId ?? null;
  const kind = body.kind;
  const trimmedName = body.name.trim();

  // `entities.name` is the canonical display label and is non-null
  // for every kind. Reject empty names here so the row never
  // reaches the DB without one.
  if (trimmedName.length === 0) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Entity name is required",
      }),
    );
  }

  const name = normalizeEntityName(trimmedName);

  const txResult = yield* Result.await(
    safeDb(async (tx) => {
      const capacityResult = await checkEntityCreateCapacityForInsert({
        tx,
        workspaceId,
        entityCount: 1,
      });
      if (Result.isError(capacityResult)) {
        return {
          ok: false as const,
          status: 400 as const,
          message: "Entities limit reached",
        };
      }

      if (parentId) {
        const error = await validateParentId({ tx, parentId, workspaceId });
        if (error) {
          return { ok: false as const, status: 400 as const, message: error };
        }
      }

      const entityId = createSafeId<"entity">();
      const effectiveKind = kind ?? "document";

      const entityStamp =
        effectiveKind === "document"
          ? await allocateEntityStamp(tx, workspaceId)
          : null;

      await tx.insert(entities).values({
        id: entityId,
        workspaceId,
        kind: effectiveKind,
        parentId,
        name,
        createdBy: userId,
        docSequence: entityStamp?.docSequence ?? null,
      });

      const entityVersionId = createSafeId<"entityVersion">();

      await insertEntityVersion(tx, {
        id: entityVersionId,
        workspaceId,
        entityId,
        versionNumber: 1,
        stamp: entityStamp?.stamp ?? null,
      });

      await tx
        .update(entities)
        .set({ currentVersionId: entityVersionId })
        .where(eq(entities.id, entityId));

      await tx
        .update(workspaces)
        .set({ lastActivityAt: new Date() })
        .where(eq(workspaces.id, workspaceId));

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: entityId,
        changes: {
          created: {
            old: null,
            new: { kind: effectiveKind, name, parentId },
          },
        },
      });

      await enqueueEntitySearchRepairs(tx, [entityId]);

      return { ok: true as const, entityId };
    }),
  );

  if (!txResult.ok) {
    return Result.err(
      new HandlerError({ status: txResult.status, message: txResult.message }),
    );
  }

  flushSearchAfterCommit(() => {
    detached(
      async () =>
        flushEntitySearchRepairs([txResult.entityId]).catch(
          createErrorCapture(
            handlerErrorContext(
              "createEntitiesHandler.flushEntitySearchRepairs",
            ),
          ),
        ),
      "entities-create.flush-entity-search-repairs",
    );
  });

  return Result.ok({ entityId: txResult.entityId });
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Create an empty document, folder, or task in a matter (kind defaults to " +
    "document) with a name and an optional parent folder. Nothing is " +
    "attached: use entities.upload or the uploads flow to bring in a file, " +
    "and entities.blank-document.create for a document that starts from an " +
    "empty DOCX. Refused when the matter is at its entity limit or the " +
    "parent is not a usable folder in this matter.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityRealtimeUpdates,
  mcp: { type: "tool", name: "save_document" },
  body: createEntityBodySchema,
} satisfies WorkspaceHandlerConfig;

const createEntities = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, user, body, recordAuditEvent }) {
    return yield* createEntitiesHandler({
      safeDb,
      workspaceId,
      userId: user.id,
      recordAuditEvent,
      body,
    });
  },
);

export default createEntities;
