import { Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  refineSearchBodySchema,
  refineSearchQuery,
} from "@/api/handlers/search/ai";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerObjectDeps,
} from "@/api/lib/ai-execution/customer-completion";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

type SearchCompletionDeps = (
  safeDb: SafeDb,
) => CustomerCompletionDeps &
  Partial<Pick<CustomerObjectDeps, "generateObject">>;

export const createRefineSearchEndpoint = (
  completionDeps: SearchCompletionDeps = customerCompletionDeps,
) =>
  createSafeRootHandler(
    {
      effect: "write",
      contract: "patch",
      permissions: { chat: ["create"], workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      actionAdmission: { type: "handler", actionKind: "search.refine" },
      mcp: { type: "internal", reason: "search_ui" },
      body: refineSearchBodySchema,
      requiresUsage: { actionType: "chat", modelTask: "short-text" },
    } satisfies HandlerConfig,
    async function* ({
      body,
      modelAdmission,
      getOrgAISettings,
      safeDb,
      scopedDb,
      session,
      user,
    }) {
      const {
        orgAIConfig,
        managedAIResidency,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = await getOrgAISettings();
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }

      const response = yield* Result.await(
        Result.tryPromise(
          async () =>
            await refineSearchQuery({
              admission: configuredModelAdmission({ modelAdmission }),
              organizationId: session.activeOrganizationId,
              body,
              orgAIConfig,
              managedAIResidency,
              orgAIConfigStatus,
              promptCachingEnabled,
              safeDb,
              scopedDb,
              userId: user.id,
              completionDeps,
            }),
        ),
      );

      return Result.ok(response);
    },
  );

export default createRefineSearchEndpoint();
