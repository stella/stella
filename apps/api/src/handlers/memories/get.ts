import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { aiMemories } from "@/api/db/schema";
import { toMemoryResponse } from "@/api/handlers/memories/response";
import type { UNPROJECTED_AI_MEMORY_COLUMNS } from "@/api/handlers/memories/response";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type AiMemoryRow = typeof aiMemories.$inferSelect;
type MemoryDetailResponse = ReturnType<typeof toMemoryResponse>;
true satisfies UnprojectedColumns<
  AiMemoryRow,
  MemoryDetailResponse,
  (typeof UNPROJECTED_AI_MEMORY_COLUMNS)[number]
> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<
  AiMemoryRow,
  MemoryDetailResponse,
  (typeof UNPROJECTED_AI_MEMORY_COLUMNS)[number]
> extends never
  ? true
  : never;

const config = {
  effect: "unverified",
  featureAccess: { type: "required", featureId: AI_MEMORY_FEATURE_ID },
  contract: "patch",
  description:
    "Read a single assistant memory by id within the caller's authorized scope.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "internal",
    reason: "assistant_chat",
  },
  params: v.object({ memoryId: resourceIdSchema("aiMemory") }),
} satisfies HandlerConfig;

const getMemory = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, user }) {
    const row = (yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: aiMemories.id,
            scope: aiMemories.scope,
            kind: aiMemories.kind,
            content: aiMemories.content,
            language: aiMemories.language,
            status: aiMemories.status,
            pinned: aiMemories.pinned,
            source: aiMemories.source,
            workspaceId: aiMemories.workspaceId,
            sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
            createdBy: aiMemories.createdBy,
            createdAt: aiMemories.createdAt,
            updatedAt: aiMemories.updatedAt,
          })
          .from(aiMemories)
          .where(
            and(
              eq(aiMemories.id, params.memoryId),
              eq(aiMemories.organizationId, session.activeOrganizationId),
            ),
          )
          .limit(1),
      ),
    )).at(0);

    if (
      row === undefined ||
      (row.status === "suggested" && row.createdBy !== user.id)
    ) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Memory not found",
        }),
      );
    }

    return Result.ok(toMemoryResponse(row));
  },
);

export default getMemory;
