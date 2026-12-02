import { toolDefinition } from "@tanstack/ai";

import { withModelPlaceholdersOmitted } from "@stll/agent-input";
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

const standard = toTanStackToolSchema(courtProceedingInput)["~standard"];
const declaredInput = standard.jsonSchema.input({ target: "draft-07" });
const chatInputSchema = {
  "~standard": {
    ...standard,
    validate: (input: unknown) =>
      standard.validate(withModelPlaceholdersOmitted(declaredInput, input)),
  },
};

type CourtProceedingToolOptions = {
  sourceScope?: "unscoped" | "case-law";
  dependencies?: Parameters<typeof lookupCourtProceeding>[1];
};

export const createCourtProceedingTools = (
  observer: RegistryRequestObservation,
  { sourceScope = "unscoped", dependencies }: CourtProceedingToolOptions = {},
) => ({
  [COURT_PROCEEDING_TOOL]: toolDefinition({
    name: COURT_PROCEEDING_TOOL,
    description:
      sourceScope === "case-law"
        ? `${COURT_PROCEEDING_DESCRIPTION} The selected case-law source allows cz-infosoud only.`
        : COURT_PROCEEDING_DESCRIPTION,
    inputSchema: chatInputSchema,
  }).server(async ({ source }) => {
    if (sourceScope === "case-law" && source.type === "cz-isir") {
      return raiseChatToolError(
        toRegistryChatToolError({
          type: "structured",
          code: "permission_denied",
          message:
            "The selected case-law source does not include the insolvency register",
          hint: "Clear the source selection to use cz-isir.",
        }),
      );
    }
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
