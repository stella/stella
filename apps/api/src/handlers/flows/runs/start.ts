import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { IDEMPOTENCY_KEY_REUSED_CODE } from "@stll/api-contract";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { entities } from "@/api/db/schema";
import {
  flowRunsWorkspaceParamsSchema,
  startFlowRunBodySchema,
} from "@/api/handlers/flows/schema";
import { flowRunRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  type ActionPlaceDeps,
  refusalBeforeStart,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerRunSize,
  createSafeHandler,
  ownedActionMetering,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { estimateFlowRunUnits } from "@/api/lib/flows/flow-run-estimate";
import {
  FlowRunStartError,
  resumeStartedFlowRun,
  startFlowRun,
} from "@/api/lib/flows/start-flow-run";
import { ActionAdmissionError } from "@/api/lib/rate-limit/action-admission";
import { getTanStackTextModelInfoForTask } from "@/api/lib/tanstack-ai-models";
import { readManagedModelTier } from "@/api/lib/usage/organization-access-state";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Start a manual flow run in a matter using a flow definition and optional input documents. Returns the run ID and initial status. Send your own runId to repeat a start safely: a repeat returns the run it already started.",
  permissions: { flow: ["run"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: flowRunRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: true,
  },
  params: flowRunsWorkspaceParamsSchema,
  body: startFlowRunBodySchema,
} satisfies WorkspaceHandlerConfig;

/**
 * The handler, with what can run its AI steps supplied: the running service
 * passes `actionPlaceDeps`; a proof passes a fake computer.
 */
export const createStartFlowRun = (
  placeDeps: (safeDb: SafeDb) => ActionPlaceDeps = actionPlaceDeps,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      scopedDb,
      workspaceId,
      session,
      body,
      user,
      recordAuditEvent,
      getOrgAISettings,
    }) {
      const organizationId = session.activeOrganizationId;
      const triggerSource = { type: "manual", userId: user.id } as const;

      // Before the checks for a new run: the workflow may have been switched off
      // since the first start.
      if (body.runId !== undefined) {
        const earlier = yield* Result.await(
          resumeStartedFlowRun({
            safeDb,
            workspaceId,
            definitionId: body.definitionId,
            inputEntityIds: body.inputEntityIds,
            runId: body.runId,
            triggerSource,
          }).then((result) => Result.mapError(result, toHandlerError)),
        );
        if (earlier !== null) {
          return Result.ok(earlier);
        }
      }

      // The input documents must belong to this workspace (ownership comes from
      // the validated path, not the body).
      if (body.inputEntityIds.length > 0) {
        const owned = yield* Result.await(
          safeDb((tx) =>
            tx
              .select({ id: entities.id })
              .from(entities)
              .where(
                and(
                  eq(entities.workspaceId, workspaceId),
                  inArray(entities.id, body.inputEntityIds),
                ),
              ),
          ),
        );
        const ownedIds = new Set(owned.map((row) => row.id));
        const foreign = body.inputEntityIds.filter((id) => !ownedIds.has(id));
        if (foreign.length > 0) {
          return Result.err(
            new HandlerError({
              status: 400,
              code: "entity_not_found",
              message: "An input document does not belong to this workspace.",
            }),
          );
        }
      }

      const started = yield* Result.await(
        startFlowRun({
          safeDb,
          organizationId,
          workspaceId,
          definitionId: body.definitionId,
          triggerSource,
          inputEntityIds: body.inputEntityIds,
          runId: body.runId,
          recordStart: async (tx, runId) =>
            await recordAuditEvent(tx, {
              action: AUDIT_ACTION.EXECUTE,
              resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
              resourceId: runId,
              metadata: { definitionId: body.definitionId },
            }),
          // Size the whole run before any row is written: every AI step's
          // prompt is bounded by the executor's caps, so the estimate is an
          // upper bound. Large runs need the client to restate it.
          admit: async ({ steps }) => {
            const { orgAIConfig, orgAIConfigStatus } = await getOrgAISettings();
            // A run whose AI steps nothing can run is refused here, not at its
            // first AI step.
            if (steps.some(({ kind }) => kind === "ai")) {
              const refusal = await refusalBeforeStart(
                { ...placeDeps(safeDb), session: null },
                {
                  actionKind: "flow.background",
                  userId: user.id,
                  organizationId,
                  orgAIConfig,
                  orgAIConfigStatus,
                  storedChat: null,
                  dataClass: "customer",
                  task: "chat",
                },
              );
              if (refusal !== null) {
                return Result.err(refusal);
              }
            }
            const metering = ownedActionMetering({
              metering: { actionType: "background", modelTask: "chat" },
              orgAIConfig,
              orgAIConfigStatus,
              storedChat: null,
            });
            const estimate = async () =>
              estimateFlowRunUnits({
                modelId: getTanStackTextModelInfoForTask("chat", orgAIConfig, {
                  dataClass: "customer",
                  organizationId,
                  modelTier: await readManagedModelTier(
                    scopedDb,
                    organizationId,
                  ),
                }).modelId,
                steps,
                inputEntityCount: body.inputEntityIds.length,
              });
            return await authorizeHandlerRunSize({
              metering,
              // Only a cloud model spends usage units.
              estimatedUnits: metering === null ? 0 : await estimate(),
              confirmedUnits: body.confirmedUnits,
              steps,
              definitionId: body.definitionId,
              organizationId,
              orgAIConfig,
              workspaceId,
              userId: user.id,
              safeDb,
            });
          },
        }).then((result) => Result.mapError(result, toHandlerError)),
      );

      return Result.ok({ runId: started.runId, status: started.status });
    },
  );

const toHandlerError = (
  error: FlowRunStartError | SafeDbError | ActionAdmissionError,
): HandlerError | ActionAdmissionError => {
  if (ActionAdmissionError.is(error)) {
    return error;
  }
  if (FlowRunStartError.is(error)) {
    switch (error.reason) {
      case "definition-not-found":
        return new HandlerError({ status: 404, message: error.message });
      case "definition-disabled":
        return new HandlerError({ status: 409, message: error.message });
      case "admission-refused":
        // The pre-flight's own 402/428 (with its structured detail) is the
        // response; the wrapper only carried it out of startFlowRun.
        if (HandlerError.is(error.cause)) {
          return error.cause;
        }
        return new HandlerError({ status: 500, message: error.message });
      case "run-id-reused":
        return new HandlerError({
          status: 422,
          code: IDEMPOTENCY_KEY_REUSED_CODE,
          message: error.message,
          hint: "Send a new runId, or omit it, to start another run.",
        });
      case "enqueue-failed":
        return new HandlerError({
          status: 500,
          message: error.message,
          cause: error,
        });
    }
  }
  return new HandlerError({
    status: 500,
    message: "Failed to start the flow run",
    cause: error,
  });
};

const startFlowRunHandler = createStartFlowRun();

export default startFlowRunHandler;
