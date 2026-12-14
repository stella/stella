import { Result } from "better-result";

import { desktopDictationCleanupModelsSchema } from "@stll/api-contract/desktop-dictation-cleanup";

import { listDictationCleanupModels } from "@/api/handlers/dictation/cleanup-models";
import { orgAIConfigStatusError } from "@/api/lib/ai-config-response";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "native_tool_ui" },
  response: safeHandlerResponseSchemas(desktopDictationCleanupModelsSchema),
} as const satisfies HandlerConfig;

/** Lists the cleanup models a signed-in member may choose for dictation cleanup. */
const readMemberDictationCleanupModels = createSafeRootHandler(
  config,
  async function* (ctx) {
    const settings = await ctx.getOrgAISettings();
    const configurationError = orgAIConfigStatusError(
      settings.orgAIConfigStatus,
    );
    if (configurationError !== null) {
      return yield* Result.err(configurationError);
    }
    return Result.ok(listDictationCleanupModels(settings.orgAIConfig));
  },
);

export default readMemberDictationCleanupModels;
