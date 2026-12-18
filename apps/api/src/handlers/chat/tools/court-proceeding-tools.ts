import { toolDefinition } from "@tanstack/ai";

import { withModelPlaceholdersOmitted } from "@stll/agent-input";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import { toRegistryChatToolError } from "@/api/handlers/chat/tools/registry-adapter/registry-tool-error";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  CASE_LAW_COURT_PROCEEDING_DESCRIPTION,
  caseLawCourtProceedingInput,
  COURT_PROCEEDING_DESCRIPTION,
  COURT_PROCEEDING_TOOL,
  courtProceedingInput,
  lookupCourtProceeding,
} from "@/api/lib/business-registries/court-proceedings";

const fullSchema = toTanStackToolSchema(courtProceedingInput);
const standard = fullSchema["~standard"];
const caseLaw = toTanStackToolSchema(caseLawCourtProceedingInput)["~standard"];
const declaredInput = standard.jsonSchema.input({ target: "draft-07" });
const chatInputSchema: typeof fullSchema = {
  "~standard": {
    ...standard,
    validate: async (input: unknown) =>
      await standard.validate(
        withModelPlaceholdersOmitted(declaredInput, input),
      ),
  },
};
const caseLawSchema: typeof fullSchema = {
  "~standard": {
    ...standard,
    jsonSchema: caseLaw.jsonSchema,
    validate: caseLaw.validate,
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
      sourceScope === "unscoped"
        ? COURT_PROCEEDING_DESCRIPTION
        : CASE_LAW_COURT_PROCEEDING_DESCRIPTION,
    inputSchema: sourceScope === "unscoped" ? chatInputSchema : caseLawSchema,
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
      { source, permit: grantThirdPartyOutboundPermit(), observer },
      dependencies,
    );
    return result.status === "ok"
      ? result.value
      : raiseChatToolError(
          toRegistryChatToolError({ type: "structured", ...result.error }),
        );
  }),
});
