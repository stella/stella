import { Result } from "better-result";
import { asc, desc, eq, sql } from "drizzle-orm";

import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import { flowRuns, flowRunSteps } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { MAX_FLOW_STEPS } from "@/api/lib/flows/flow-types";
import type { FlowRunStatus } from "@/api/lib/flows/flow-types";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedFlowRunId } from "@/api/lib/safe-id-boundaries";

// ── List (newest first, optional status filter) ─────────

const decodeFlowRunCursor = (cursor: string): SafeId<"flowRun"> | null => {
  const parts = decodePaginationCursor(cursor);
  if (!parts || parts.length !== 1) {
    return null;
  }
  const [rawId] = parts;
  if (!isUuidPaginationCursorPart(rawId)) {
    return null;
  }
  return brandPersistedFlowRunId(rawId);
};

type ListFlowRunsProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  query: { limit?: number; cursor?: string; status?: FlowRunStatus };
};

export const listFlowRunsHandler = async function* ({
  safeDb,
  workspaceId,
  query,
}: ListFlowRunsProps) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.flowRunsPageSizeDefault,
  );
  const conditions = [eq(flowRuns.workspaceId, workspaceId)];
  if (query.status) {
    conditions.push(eq(flowRuns.status, query.status));
  }

  let cursor: SafeId<"flowRun"> | undefined;
  if (query.cursor) {
    const decoded = decodeFlowRunCursor(query.cursor);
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
        const boundary = await tx.query.flowRuns.findFirst({
          where: { id: { eq: cursor }, workspaceId: { eq: workspaceId } },
          columns: { id: true },
        });
        if (!boundary) {
          return null;
        }
        conditions.push(
          sql`(${flowRuns.createdAt}, ${flowRuns.id}) < (select b.created_at, b.id from flow_runs b where b.id = ${cursor} and b.workspace_id = ${workspaceId})`,
        );
      }
      return await tx
        .select({
          id: flowRuns.id,
          definitionId: flowRuns.definitionId,
          name: sql<string>`${flowRuns.definitionSnapshot} ->> 'name'`,
          stepCount: sql<number>`jsonb_array_length(${flowRuns.definitionSnapshot} -> 'steps')::integer`,
          status: flowRuns.status,
          currentStepIndex: flowRuns.currentStepIndex,
          triggerType: sql<
            (typeof flowRuns.$inferSelect)["triggerSource"]["type"]
          >`${flowRuns.triggerSource} ->> 'type'`,
          startedAt: flowRuns.startedAt,
          finishedAt: flowRuns.finishedAt,
          createdAt: flowRuns.createdAt,
        })
        .from(flowRuns)
        .where(allOf(conditions))
        .orderBy(desc(flowRuns.createdAt), desc(flowRuns.id))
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
      definitionId: row.definitionId,
      name: row.name,
      status: row.status,
      currentStepIndex: row.currentStepIndex,
      stepCount: row.stepCount,
      triggerType: row.triggerType,
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
  });
};

// ── Detail (run + ordered steps) ────────────────────────

type GetFlowRunProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  runId: SafeId<"flowRun">;
};

export const getFlowRunHandler = async function* ({
  safeDb,
  workspaceId,
  runId,
}: GetFlowRunProps) {
  const run = yield* Result.await(
    safeDb((tx) =>
      tx.query.flowRuns.findFirst({
        where: { id: { eq: runId }, workspaceId: { eq: workspaceId } },
        columns: {
          id: true,
          definitionId: true,
          definitionSnapshot: true,
          status: true,
          currentStepIndex: true,
          triggerSource: true,
          inputEntityIds: true,
          error: true,
          startedAt: true,
          finishedAt: true,
          createdAt: true,
        },
      }),
    ),
  );

  if (!run) {
    return Result.err(
      new HandlerError({ status: 404, message: "Flow run not found" }),
    );
  }

  const steps = yield* Result.await(
    safeDb((tx) =>
      tx
        .select({
          index: flowRunSteps.index,
          kind: flowRunSteps.kind,
          status: flowRunSteps.status,
          output: flowRunSteps.output,
          error: flowRunSteps.error,
          reviewTaskEntityId: flowRunSteps.reviewTaskEntityId,
          startedAt: flowRunSteps.startedAt,
          finishedAt: flowRunSteps.finishedAt,
        })
        .from(flowRunSteps)
        .where(eq(flowRunSteps.runId, runId))
        .orderBy(asc(flowRunSteps.index))
        // A run has at most MAX_FLOW_STEPS step rows (unique (runId, index),
        // snapshot length bounded at start), so this ordered read is bounded.
        .limit(MAX_FLOW_STEPS),
    ),
  );

  return Result.ok({
    id: run.id,
    definitionId: run.definitionId,
    name: run.definitionSnapshot.name,
    steps: run.definitionSnapshot.steps,
    status: run.status,
    currentStepIndex: run.currentStepIndex,
    triggerSource: run.triggerSource,
    inputEntityIds: run.inputEntityIds,
    error: run.error,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    createdAt: run.createdAt.toISOString(),
    stepRuns: steps.map((step) => ({
      index: step.index,
      kind: step.kind,
      status: step.status,
      output: step.output,
      error: step.error,
      reviewTaskEntityId: step.reviewTaskEntityId,
      startedAt: step.startedAt?.toISOString() ?? null,
      finishedAt: step.finishedAt?.toISOString() ?? null,
    })),
  });
};
