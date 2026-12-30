import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { jsonObjectSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import {
  type MemberConditionPreviewSeams,
  previewMemberConditions,
} from "@/api/lib/templates/member-condition-preview";
import { templateDecideConditionsLogic } from "@/api/lib/templates/template-decide-conditions";

const decideConditionsBodySchema = v.object({ values: jsonObjectSchema });

const decideConditionsParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Decide every AI boolean condition of a stored template from current values, " +
    "using the decision model and its generative fallback. Returns the deciding " +
    "source or an undecided reason. Supplied boolean values win. Nothing is " +
    "filled or written. Uses stored clause links; per-fill clauseOverrides " +
    "are not included. Consumes AI usage.",
  // Same grant as the fill routes: the answers are what a fill of this
  // template would decide, and reaching them spends the org's decision model.
  permissions: { template: ["use"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "tool", name: "preview_template_conditions" },
  params: decideConditionsParamsSchema,
  body: decideConditionsBodySchema,
} satisfies HandlerConfig;

export const createConditionPreviewHandler = (
  seams: MemberConditionPreviewSeams,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      scopedDb,
      templateSkills,
      safeDb,
      user,
      session,
      params,
      body,
      request,
      getOrgAISettings,
    }) {
      const decided = yield* Result.await(
        templateDecideConditionsLogic({
          scopedDb,
          organizationId: session.activeOrganizationId,
          templateId: params.templateId,
          body,
          abortSignal: request.signal,
          runDecisions: async ({ fields, values, abortSignal }) =>
            await previewMemberConditions({
              templateSkills,
              ...seams,
              abortSignal,
              fields,
              getOrgAISettings,
              organizationId: session.activeOrganizationId,
              safeDb,
              scopedDb,
              templateId: params.templateId,
              userId: user.id,
              values,
            }),
        }),
      );
      return Result.ok(decided);
    },
  );

export default createConditionPreviewHandler({});
