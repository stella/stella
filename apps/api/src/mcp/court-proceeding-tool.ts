import * as v from "valibot";

import {
  COURT_PROCEEDING_DESCRIPTION,
  COURT_PROCEEDING_TOOL,
  courtProceedingInput,
  lookupCourtProceeding,
} from "@/api/lib/business-registries/court-proceedings";
import type { COURT_PROCEEDING_OUTPUT } from "@/api/lib/business-registries/court-proceedings";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import { nullAsAbsent } from "@/api/mcp/input-schemas";
import { withThirdPartyOutbound } from "@/api/mcp/third-party-outbound";
import {
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import { defineValibotMcpTool } from "@/api/mcp/valibot-tool-definition";

const lookupArgsSchema = nullAsAbsent(courtProceedingInput);

export const COURT_PROCEEDING_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  annotations: {
    title: "Look up a Czech court proceeding",
    destructiveHint: false,
    readOnlyHint: true,
    openWorldHint: true,
  },
  description: COURT_PROCEEDING_DESCRIPTION,
  inputSchema: lookupArgsSchema,
  access: "read",
  permissions: { type: "all", permissions: { workspace: ["read"] } },
  readClass: "tenant",
  anonymized: { exposure: "excluded", reason: "personal_register_data" },
  name: COURT_PROCEEDING_TOOL,
  scope: "stella:read",
});

export const handleCourtProceedingTool = withThirdPartyOutbound<
  v.InferInput<typeof COURT_PROCEEDING_OUTPUT>,
  [dependencies?: Parameters<typeof lookupCourtProceeding>[1]]
>(async ({ args, context, permit }, dependencies) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return structuredErrorResult({
      code: "permission_denied",
      message: "Court lookup requires matter read permission",
      hint: "Ask an organization administrator for matter read access.",
    });
  }
  const parsed = v.safeParse(lookupArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const result = await lookupCourtProceeding(
    {
      source: parsed.output.source,
      permit,
      observer: actionRequestObserver(
        context.organizationId,
        ACTION_COST_CALL_KIND.registryRequest,
      ),
      signal: context.request?.signal,
    },
    {
      infoSoudClient:
        dependencies?.infoSoudClient ??
        context.testDependencies?.infoSoudClient,
      lookupIsir: dependencies?.lookupIsir,
    },
  );
  return result.status === "ok"
    ? toolDataResult(result.value)
    : structuredErrorResult(result.error);
});
