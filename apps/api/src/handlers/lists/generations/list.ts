import { Result } from "better-result";
import { desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { allOf } from "@/api/db/predicates";
import { legalListGenerationRuns } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedLegalListGenerationRunId } from "@/api/lib/safe-id-boundaries";

const paramsSchema = workspaceParams({ listId: resourceIdSchema("legalList") });
const querySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.legalListGenerationRunsPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
});
const config = {
  effect: "unverified",
  contract: "patch",
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "List one list's generation runs, newest first, with cursor pagination: " +
    "each run's status, who produces its candidates (an external client or " +
    "stella), the item type a stella run proposes, why a failed run " +
    "failed, its instruction, and its created, updated, started, and " +
    "completed timestamps.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  params: paramsSchema,
  query: querySchema,
} satisfies WorkspaceHandlerConfig;

const generationCursor = createTimestampIdCursorCodec({
  column: legalListGenerationRuns.createdAt,
  brandId: brandPersistedLegalListGenerationRunId,
});

const readGenerations = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, query }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.legalListGenerationRunsPageSizeDefault,
    );
    const cursor = query.cursor ? generationCursor.decode(query.cursor) : null;
    if (query.cursor && !cursor) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }
    const conditions = [
      eq(legalListGenerationRuns.workspaceId, workspaceId),
      eq(legalListGenerationRuns.listId, params.listId),
    ];
    const cursorCondition = cursor
      ? generationCursor.keysetAfter({
          cursor,
          idColumn: legalListGenerationRuns.id,
          direction: "descending",
        })
      : undefined;
    if (cursorCondition) {
      conditions.push(cursorCondition);
    }
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: legalListGenerationRuns.id,
            status: legalListGenerationRuns.status,
            producer: legalListGenerationRuns.producer,
            itemType: legalListGenerationRuns.itemType,
            errorCode: legalListGenerationRuns.errorCode,
            instruction: legalListGenerationRuns.instruction,
            createdAt: legalListGenerationRuns.createdAt,
            updatedAt: legalListGenerationRuns.updatedAt,
            startedAt: legalListGenerationRuns.startedAt,
            completedAt: legalListGenerationRuns.completedAt,
            createdAtCursor:
              generationCursor.cursorValue.as("created_at_cursor"),
          })
          .from(legalListGenerationRuns)
          .where(allOf(conditions))
          .orderBy(
            desc(legalListGenerationRuns.createdAt),
            desc(legalListGenerationRuns.id),
          )
          .limit(limit + 1),
      ),
    );
    const page = createCursorPage({
      rows,
      limit,
      cursorForItem: (run) =>
        generationCursor.encode(run.createdAtCursor, run.id),
    });
    return Result.ok({
      ...page,
      items: page.items.map(({ createdAtCursor: _cursor, ...run }) => run),
    });
  },
);

export default readGenerations;
