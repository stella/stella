import { Result } from "better-result";
import { and, eq, inArray, isNull } from "drizzle-orm";
import * as v from "valibot";

import {
  entities,
  entityVersions,
  legalListGenerationRuns,
  legalListGenerationSources,
} from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";

const sourceSchema = v.object({
  entityId: resourceIdSchema("entity"),
  entityVersionId: resourceIdSchema("entityVersion"),
});
const bodySchema = v.object({
  listId: resourceIdSchema("legalList"),
  instruction: v.pipe(v.string(), v.minLength(1), v.maxLength(4000)),
  sources: v.pipe(
    v.array(sourceSchema),
    v.minLength(1),
    v.maxLength(LIMITS.legalListGenerationSourcesMax),
  ),
});
const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Start a generation run over a list: an instruction plus the document " +
    "versions to read, each named by its entity and version id and each " +
    "appearing once. Every source must be a live document version in this " +
    "matter. Returns the run id with status running; the candidates it " +
    "produces are submitted separately and leave the run in review.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: legalListRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: true,
  },
  body: bodySchema,
} satisfies WorkspaceHandlerConfig;

const createGeneration = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    user,
    session,
    body,
    recordAuditEvent,
  }) {
    const distinctVersionIds = [
      ...new Set(body.sources.map((source) => source.entityVersionId)),
    ];
    const distinctEntityIds = [
      ...new Set(body.sources.map((source) => source.entityId)),
    ];
    if (
      distinctVersionIds.length !== body.sources.length ||
      distinctEntityIds.length !== body.sources.length
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Duplicate generation source",
        }),
      );
    }

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const list = await tx.query.legalLists.findFirst({
          where: {
            id: { eq: body.listId },
            workspaceId: { eq: workspaceId },
            status: { eq: "active" },
          },
          columns: { id: true },
        });
        const versions = await tx
          .select({
            id: entityVersions.id,
            entityId: entityVersions.entityId,
          })
          .from(entityVersions)
          .innerJoin(
            entities,
            and(
              eq(entities.id, entityVersions.entityId),
              eq(entities.workspaceId, workspaceId),
              eq(entities.kind, "document"),
            ),
          )
          .where(
            and(
              inArray(entityVersions.id, distinctVersionIds),
              isNull(entityVersions.deletedAt),
            ),
          );
        const versionsById = new Map(
          versions.map((version) => [version.id, version.entityId]),
        );
        const sourcesAreValid = body.sources.every(
          (source) =>
            versionsById.get(source.entityVersionId) === source.entityId,
        );
        if (!list || !sourcesAreValid) {
          return null;
        }

        const runId = createSafeId<"legalListGenerationRun">();
        await tx.insert(legalListGenerationRuns).values({
          id: runId,
          workspaceId,
          listId: body.listId,
          status: "running",
          producer: "external",
          organizationId: session.activeOrganizationId,
          instruction: body.instruction,
          requestedBy: user.id,
          startedAt: new Date(),
        });
        await tx.insert(legalListGenerationSources).values(
          body.sources.map((source) => ({
            id: createSafeId<"legalListGenerationSource">(),
            workspaceId,
            listId: body.listId,
            runId,
            sourceEntityId: source.entityId,
            sourceEntityVersionId: source.entityVersionId,
          })),
        );
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.EXECUTE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION,
          resourceId: runId,
          metadata: {
            operation: "generation_started",
            listId: body.listId,
            sourceCount: body.sources.length,
          },
        });
        return runId;
      }),
    );
    if (!result) {
      return Result.err(
        new HandlerError({ status: 404, message: "List or source not found" }),
      );
    }
    return Result.ok({ id: result, status: "running" as const });
  },
);

export default createGeneration;
