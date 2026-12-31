import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { playbookRunFailureDetails } from "@/api/lib/document-review/playbook-run-refusal";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { requestExtractionRunStore } from "@/api/lib/extraction-runs/request-run-store";
import { LIMITS } from "@/api/lib/limits";
import { startWorkflow } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import { columnRunRefusal } from "@/api/lib/workflow/materialize-playbook-run";
import {
  isReportedWorkflowStartStatus,
  waitingListFullError,
} from "@/api/lib/workflow/workflow-start-disposition";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Start an extraction workflow in a matter, filling the AI columns of the " +
    "documents that need it. Narrow it with entityIds and propertyIds: a " +
    "named playbook column whose document type name the matter would no " +
    "longer give its documents is refused, and without propertyIds such " +
    "columns are left as they are while the rest run. Set " +
    "the processing order with entityIdsOrder, and choose serviceTier " +
    "standard or flex, where flex is the cheaper deferred tier and is " +
    "refused when the configured provider does not offer it. Returns the " +
    "run's status, including already-running when one is in flight.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: true,
  },
  body: v.object({
    entityIds: v.optional(
      v.pipe(
        v.array(resourceIdSchema("entity")),
        v.maxLength(LIMITS.entitiesCount),
      ),
    ),
    entityIdsOrder: v.optional(
      v.pipe(
        v.array(resourceIdSchema("entity")),
        v.maxLength(LIMITS.entitiesCount),
      ),
    ),
    propertyIds: v.optional(
      v.pipe(
        v.array(resourceIdSchema("property")),
        v.maxLength(LIMITS.propertiesCount),
      ),
    ),
    serviceTier: v.optional(v.picklist(["standard", "flex"])),
  }),
} satisfies WorkspaceHandlerConfig;

export type WorkflowStartDependencies = {
  authorizeExtractionStart: typeof authorizeExtractionStart;
  columnRunRefusal: typeof columnRunRefusal;
  startWorkflow: typeof startWorkflow;
};

const defaultWorkflowStartDependencies = {
  authorizeExtractionStart,
  columnRunRefusal,
  startWorkflow,
} satisfies WorkflowStartDependencies;

export const createWorkflowStart = (
  dependencies: WorkflowStartDependencies = defaultWorkflowStartDependencies,
) =>
  createSafeHandler(
    config,
    async function* ({
      workspaceId,
      session,
      user,
      safeDb,
      scopedDb,
      body,
      getOrgAISettings,
      recordAuditEvent,
    }) {
      const authorized = await dependencies.authorizeExtractionStart({
        db: scopedDb,
        getOrgAISettings,
        organizationId: session.activeOrganizationId,
        serviceTier: body.serviceTier ?? "standard",
        userId: user.id,
        workspaceId,
      });
      if (Result.isError(authorized)) {
        return Result.err(authorized.error.answer);
      }

      // A start that names no column is no request for a held one: the planner
      // leaves those out and runs the rest.
      const { propertyIds } = body;
      if (propertyIds !== undefined && propertyIds.length > 0) {
        const refusal = yield* Result.await(
          safeDb(
            async (tx) =>
              await dependencies.columnRunRefusal({
                tx,
                workspaceId,
                organizationId: session.activeOrganizationId,
                propertyIds,
              }),
          ),
        );
        if (refusal !== null) {
          return Result.err(
            new HandlerError(playbookRunFailureDetails(refusal)),
          );
        }
      }

      const { status } = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await dependencies.startWorkflow({
              authority: authorized.value,
              scopedDb,
              ...(body.entityIds && { entityIds: body.entityIds }),
              ...(body.entityIdsOrder && {
                entityIdsOrder: body.entityIdsOrder,
              }),
              ...(body.propertyIds && { propertyIds: body.propertyIds }),
              extractionRunStore: requestExtractionRunStore,
              recordAuditEvent,
            }),
          catch: (cause) =>
            new HandlerError({
              status: 500,
              message: "Internal server error",
              cause,
            }),
        }),
      );

      if (status === "waiting-list-full") {
        return Result.err(waitingListFullError());
      }

      // The queue answers a failed enqueue as a status, so returning it verbatim
      // would report a workflow that will never run as a 200.
      if (!isReportedWorkflowStartStatus(status)) {
        return Result.err(
          new HandlerError({
            status: 500,
            message: "Failed to start the workflow",
          }),
        );
      }

      return Result.ok({ status });
    },
  );

const workflowStart = createWorkflowStart();

export default workflowStart;
