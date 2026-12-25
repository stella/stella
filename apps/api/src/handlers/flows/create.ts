import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { flowDefinitions } from "@/api/db/schema";
import { flowDefinitionBodySchema } from "@/api/handlers/flows/schema";
import {
  collectTriggerWorkspaceIds,
  parseAndValidateFlowDefinition,
  validateFlowTriggerAccess,
} from "@/api/handlers/flows/validate-definition";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { syncFlowScheduleTrigger } from "@/api/lib/flows/sync-flow-schedule-trigger";
import {
  afterCommit,
  hasUncommittedWrites,
} from "@/api/lib/idempotency/commit-effects";
import { authorizeOrganizationPermissionReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { LIMITS } from "@/api/lib/limits";

const createdFlow = v.object({ id: resourceIdSchema("flowDefinition") });

const readStoredFlow = (stored: unknown) => {
  const parsed = v.safeParse(createdFlow, stored);
  if (!parsed.success) {
    panic("Stored workflow receipt must contain its definition id");
  }
  return parsed.output;
};

const config = {
  effect: "write",
  idempotency: { type: "replay" },
  contract: "patch",
  aggregateMutation: { type: "aggregate", aggregates: ["orgFeatureAdmission"] },
  description:
    "Create an automation flow definition in the organization: name, " +
    "description, ordered steps, a trigger, and whether it is enabled. The " +
    "definition is validated before it is stored, and a schedule trigger is " +
    "registered with the scheduler afterwards. Refused once the organization " +
    "holds its maximum number of flows.",
  permissions: { flow: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  body: flowDefinitionBodySchema,
} satisfies HandlerConfig;

const createFlowDefinition = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent, user }) {
    const organizationId = session.activeOrganizationId;

    const input = yield* Result.await(
      parseAndValidateFlowDefinition({ safeDb, organizationId, body }),
    );

    const inserted = yield* Result.await(
      safeDb(async (tx) => {
        // Distinct requests compete for the same organization-wide capacity.
        await withAggregateLock({
          aggregate: "orgFeatureAdmission",
          id: { organizationId, featureId: "flows" },
          tx,
        });
        const existingCount = await tx.$count(
          flowDefinitions,
          eq(flowDefinitions.organizationId, organizationId),
        );
        if (existingCount >= LIMITS.flowDefinitionsCount) {
          return null;
        }
        const [row] = await tx
          .insert(flowDefinitions)
          .values({
            id: createSafeId<"flowDefinition">(),
            organizationId,
            name: input.name,
            description: input.description,
            steps: input.steps,
            trigger: input.trigger,
            enabled: input.enabled,
            createdByUserId: user.id,
          })
          .returning({ id: flowDefinitions.id });

        if (!row) {
          return panic("Failed to create flow definition");
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.FLOW_DEFINITION,
          resourceId: row.id,
          changes: {
            created: {
              old: null,
              new: {
                name: input.name,
                stepCount: input.steps.length,
                triggerType: input.trigger.type,
                enabled: input.enabled,
              },
            },
          },
        });

        return row;
      }),
    );

    if (inserted === null) {
      return Result.err(
        new HandlerError({ status: 400, message: "Flow limit reached" }),
      );
    }

    return Result.ok({ id: inserted.id });
  },
  {
    authorize: async (context) =>
      await authorizeOrganizationPermissionReplay(context, config.permissions),
    authorizeReplay: async ({ scopedDb, session, body }, stored) => {
      const { id } = readStoredFlow(stored);
      const organizationId = session.activeOrganizationId;
      return await scopedDb(async (tx) => {
        const current = await tx.query.flowDefinitions.findFirst({
          where: { id: { eq: id }, organizationId: { eq: organizationId } },
          columns: { trigger: true },
        });
        if (!current) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "not_found",
              message: "Flow not found",
            }),
          );
        }
        return await validateFlowTriggerAccess({
          tx,
          organizationId,
          workspaceIds: [body.trigger, current.trigger].flatMap(
            collectTriggerWorkspaceIds,
          ),
        });
      });
    },
    reconcileWrite: async ({ session }, stored) => {
      const { id } = readStoredFlow(stored);
      const organizationId = session.activeOrganizationId;
      const reconcile = async () =>
        await syncFlowScheduleTrigger({ id, organizationId });
      // A surrounding transaction can still roll back an unkeyed call.
      if (hasUncommittedWrites()) {
        afterCommit(() => {
          // recovered-by: flows.reconcileSchedules
          detached(reconcile, "flows.create-schedule");
        });
      } else {
        await reconcile();
      }
    },
  },
);

export default createFlowDefinition;
