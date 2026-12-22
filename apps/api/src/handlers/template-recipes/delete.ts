import { Result } from "better-result";
import * as v from "valibot";

import { templateRecipeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { deleteTemplateRecipeHandler } from "./recipes";

const deleteTemplateRecipeParamsSchema = v.object({
  recipeId: resourceIdSchema("templateRecipe"),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete one template recipe (a reusable, pre-configured block " +
    "of template fields) from the organization. Templates already built with " +
    "it keep the fields that were inserted, and there is no in-use check.",
  permissions: { template: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateRecipeRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: deleteTemplateRecipeParamsSchema,
} satisfies HandlerConfig;

const deleteTemplateRecipe = createSafeRootHandler(
  config,
  async function* ({ scopedDb, session, params, recordAuditEvent }) {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await deleteTemplateRecipeHandler({
            scopedDb,
            organizationId: session.activeOrganizationId,
            recipeId: params.recipeId,
            recordAuditEvent,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Internal server error",
            cause,
          }),
      }),
    );
    return Result.ok(result);
  },
);

export default deleteTemplateRecipe;
