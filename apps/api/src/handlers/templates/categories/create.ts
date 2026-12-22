import { templateCategoryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

import {
  createTemplateCategoryBodySchema,
  createTemplateCategoryHandler,
} from "../categories";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Create a category in the organization's template category tree, " +
    "optionally under a parent category.",
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateCategoryRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  body: createTemplateCategoryBodySchema,
} satisfies HandlerConfig;

const createTemplateCategory = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    return yield* createTemplateCategoryHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      body,
      recordAuditEvent,
    });
  },
);

export default createTemplateCategory;
