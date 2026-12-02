import { toolDefinition } from "@tanstack/ai";

import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import { toRegistryChatToolError } from "@/api/handlers/chat/tools/registry-adapter/registry-tool-error";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import {
  COURT_PROCEEDING_DESCRIPTION,
  COURT_PROCEEDING_TOOL,
  courtProceedingInput,
  lookupCourtProceeding,
} from "@/api/lib/court-proceedings/lookup";

export const createCourtProceedingTools = (
  observer: RegistryRequestObservation,
  dependencies?: Parameters<typeof lookupCourtProceeding>[1],
) => ({
  [COURT_PROCEEDING_TOOL]: toolDefinition({
    name: COURT_PROCEEDING_TOOL,
    description: COURT_PROCEEDING_DESCRIPTION,
    inputSchema: toTanStackToolSchema(courtProceedingInput),
  }).server(async ({ source }) => {
    const result = await lookupCourtProceeding(
      { source, observer },
      dependencies,
    );
    return result.isOk()
      ? result.value
      : raiseChatToolError(
          toRegistryChatToolError({ type: "structured", ...result.error }),
        );
  }),
});
