import { Result } from "better-result";
import { desc, eq, sql } from "drizzle-orm";

import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import { flowDefinitions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedFlowDefinitionId } from "@/api/lib/safe-id-boundaries";

// ── List ────────────────────────────────────────────────

const decodeFlowDefinitionCursor = (
  cursor: string,
): SafeId<"flowDefinition"> | null => {
  const parts = decodePaginationCursor(cursor);
  if (!parts || parts.length !== 1) {
    return null;
  }
  const [rawId] = parts;
  if (!isUuidPaginationCursorPart(rawId)) {
    return null;
  }
  return brandPersistedFlowDefinitionId(rawId);
};

type ListFlowDefinitionsProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  query: { limit?: number; cursor?: string };
};

export const listFlowDefinitionsHandler = async function* ({
  safeDb,
  organizationId,
  query,
}: ListFlowDefinitionsProps) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.flowDefinitionsPageSizeDefault,
  );
  const conditions = [eq(flowDefinitions.organizationId, organizationId)];

  let cursor: SafeId<"flowDefinition"> | undefined;
  if (query.cursor) {
    const decoded = decodeFlowDefinitionCursor(query.cursor);
    if (!decoded) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }
    cursor = decoded;
  }

  const rows = yield* Result.await(
    safeDb(async (tx) => {
      if (cursor) {
        const boundary = await tx.query.flowDefinitions.findFirst({
          where: {
            id: { eq: cursor },
            organizationId: { eq: organizationId },
          },
          columns: { id: true },
        });
        if (!boundary) {
          return null;
        }
        conditions.push(
          sql`(${flowDefinitions.createdAt}, ${flowDefinitions.id}) < (select b.created_at, b.id from flow_definitions b where b.id = ${cursor} and b.organization_id = ${organizationId})`,
        );
      }
      return await tx
        .select({
          id: flowDefinitions.id,
          name: flowDefinitions.name,
          description: flowDefinitions.description,
          stepCount: sql<number>`jsonb_array_length(${flowDefinitions.steps})::integer`,
          triggerType: sql<
            (typeof flowDefinitions.$inferSelect)["trigger"]["type"]
          >`${flowDefinitions.trigger} ->> 'type'`,
          enabled: flowDefinitions.enabled,
          createdAt: flowDefinitions.createdAt,
          updatedAt: flowDefinitions.updatedAt,
        })
        .from(flowDefinitions)
        .where(allOf(conditions))
        .orderBy(desc(flowDefinitions.createdAt), desc(flowDefinitions.id))
        .limit(limit + 1);
    }),
  );

  if (rows === null) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid cursor" }),
    );
  }

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => encodePaginationCursor([item.id]),
  });

  return Result.ok({
    ...page,
    items: page.items.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      triggerType: row.triggerType,
      stepCount: row.stepCount,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
  });
};

// ── Get ─────────────────────────────────────────────────

type GetFlowDefinitionProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  flowId: SafeId<"flowDefinition">;
};

export const getFlowDefinitionHandler = async function* ({
  safeDb,
  organizationId,
  flowId,
}: GetFlowDefinitionProps) {
  const definition = yield* Result.await(
    safeDb((tx) =>
      tx.query.flowDefinitions.findFirst({
        where: {
          id: { eq: flowId },
          organizationId: { eq: organizationId },
        },
        columns: {
          id: true,
          name: true,
          description: true,
          steps: true,
          trigger: true,
          enabled: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ),
  );

  if (!definition) {
    return Result.err(
      new HandlerError({ status: 404, message: "Flow not found" }),
    );
  }

  return Result.ok({
    id: definition.id,
    name: definition.name,
    description: definition.description,
    steps: definition.steps,
    trigger: definition.trigger,
    enabled: definition.enabled,
    createdAt: definition.createdAt.toISOString(),
    updatedAt: definition.updatedAt.toISOString(),
  });
};
