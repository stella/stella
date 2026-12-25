import { clauseCategoryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

import { createCategoryBodySchema, createCategoryHandler } from "../categories";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Create a category in the organization's clause library taxonomy, " +
    "optionally under a parent category. Refused once the organization holds " +
    "its maximum number of categories, or when the named parent does not " +
    "exist.",
  permissions: { clause: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: clauseCategoryRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  body: createCategoryBodySchema,
} satisfies HandlerConfig;

const createClauseCategory = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    return yield* createCategoryHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      body,
      recordAuditEvent,
    });
  },
  { authorize: authorizeOrganizationReplay },
);

export default createClauseCategory;
