import { toolDefinition } from "@tanstack/ai";

import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import {
  COURT_PROCEEDING_DESCRIPTION,
  COURT_PROCEEDING_TOOL,
  courtProceedingInput,
  lookupCourtProceeding,
} from "@/api/lib/court-proceedings/lookup";

export const createCourtProceedingTools = (
  observer: RegistryRequestObservation,
) => ({
  [COURT_PROCEEDING_TOOL]: toolDefinition({
    name: COURT_PROCEEDING_TOOL,
    description: COURT_PROCEEDING_DESCRIPTION,
    inputSchema: toTanStackToolSchema(courtProceedingInput),
  }).server(async ({ source }) => {
    const result = await lookupCourtProceeding({ source, observer });
    return result.isOk() ? result.value : { error: result.error };
  }),
});
