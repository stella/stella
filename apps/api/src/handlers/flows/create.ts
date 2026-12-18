import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { flowDefinitions } from "@/api/db/schema";
import { flowDefinitionBodySchema } from "@/api/handlers/flows/schema";
import {
  parseAndValidateFlowDefinition,
  validateFlowTriggerAccess,
} from "@/api/handlers/flows/validate-definition";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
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

    const existingCount = yield* Result.await(
      safeDb((tx) =>
        tx.$count(
          flowDefinitions,
          eq(flowDefinitions.organizationId, organizationId),
        ),
      ),
    );
    if (existingCount >= LIMITS.flowDefinitionsCount) {
      return Result.err(
        new HandlerError({ status: 400, message: "Flow limit reached" }),
      );
    }

    const flowId = createSafeId<"flowDefinition">();

    const inserted = yield* Result.await(
      safeDb(async (tx) => {
        const [row] = await tx
          .insert(flowDefinitions)
          .values({
            id: flowId,
            organizationId,
            name: input.name,
            description: input.description,
            steps: input.steps,
            trigger: input.trigger,
            enabled: input.enabled,
            createdByUserId: user.id,
          })
          .returning({ id: flowDefinitions.id });

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.FLOW_DEFINITION,
          resourceId: flowId,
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

    if (!inserted) {
      panic("Failed to create flow definition");
    }

    return Result.ok({ id: inserted.id });
  },
  {
    authorize: async (context) =>
      await authorizeOrganizationPermissionReplay(context, config.permissions),
    authorizeReplay: async ({ scopedDb, safeDb, session, body }, stored) => {
      const { id } = readStoredFlow(stored);
      const organizationId = session.activeOrganizationId;
      const current = await scopedDb((tx) =>
        tx.query.flowDefinitions.findFirst({
          where: { id: { eq: id }, organizationId: { eq: organizationId } },
          columns: { trigger: true },
        }),
      );
      if (!current) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Flow not found",
          }),
        );
      }
      const access = await validateFlowTriggerAccess({
        safeDb,
        organizationId,
        triggers: [body.trigger, current.trigger],
      });
      if (access.isOk()) {
        return Result.ok(undefined);
      }
      return Result.err(
        HandlerError.is(access.error)
          ? access.error
          : new HandlerError({
              status: 500,
              message: "Failed to verify workflow access",
              cause: access.error,
            }),
      );
    },
    reconcileWrite: async ({ session }, stored) => {
      const { id } = readStoredFlow(stored);
      const organizationId = session.activeOrganizationId;
      const reconcile = async () =>
        await syncFlowScheduleTrigger({ id, organizationId });
      // A surrounding transaction can still roll back an unkeyed call.
      if (hasUncommittedWrites()) {
        afterCommit(() => detached(reconcile, "flows.create-schedule"));
      } else {
        await reconcile();
      }
    },
  },
);

export default createFlowDefinition;
