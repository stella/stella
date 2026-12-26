import { Result } from "better-result";

import { templateRecipeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";

import {
  createTemplateRecipeBodySchema,
  createTemplateRecipeHandler,
  readRecipeDefinition,
} from "./recipes";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Create a template recipe, a named reusable block of pre-configured " +
    "template fields, from a name, an optional description, and a definition " +
    "object that is structurally validated before it is stored. Refused once " +
    "the organization holds its maximum number of recipes.",
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateRecipeRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  body: createTemplateRecipeBodySchema,
} satisfies HandlerConfig;

const createTemplateRecipe = createSafeRootHandler(
  config,
  async function* ({ scopedDb, session, user, body, recordAuditEvent }) {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await createTemplateRecipeHandler({
            scopedDb,
            organizationId: session.activeOrganizationId,
            userId: user.id,
            body,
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
  {
    authorize: authorizeOrganizationReplayWith(
      async ({ body }) =>
        await Promise.resolve(readRecipeDefinition(body.definition)),
    ),
  },
);

export default createTemplateRecipe;
