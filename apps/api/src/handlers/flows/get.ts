import { getFlowDefinitionHandler } from "@/api/handlers/flows/read";
import { flowDefinitionParamsSchema } from "@/api/handlers/flows/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one flow definition: its name, description, steps, trigger, and " +
    "enabled flag, plus updatedAt. Send that updatedAt value as expectedUpdatedAt " +
    "when replacing the definition with flows.update. Use flows.list to browse the organization's flows and " +
    "flows.runs.get to read a run of one.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  access: "read",
  params: flowDefinitionParamsSchema,
} satisfies HandlerConfig;

const getFlowDefinition = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params }) {
    return yield* getFlowDefinitionHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      flowId: params.flowId,
    });
  },
);

export default getFlowDefinition;
