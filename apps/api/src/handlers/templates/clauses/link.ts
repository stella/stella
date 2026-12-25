import { Result } from "better-result";
import * as v from "valibot";

import { templateClauseRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import {
  linkClauseBodySchema,
  linkClauseHandler,
} from "@/api/lib/template-clause-links";

const linkTemplateClauseParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Link a clause from the library into a template, optionally pinning one " +
    "of its variants and naming the clause slot it fills. The link records " +
    "the clause's version as it is now, so later edits to the clause do not " +
    "reach the template until it is synced. Refused once the template holds " +
    "its maximum number of clause links.",
  permissions: { template: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateClauseRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: linkTemplateClauseParamsSchema,
  body: linkClauseBodySchema,
} satisfies HandlerConfig;

const linkTemplateClause = createSafeRootHandler(
  config,
  async function* ({ scopedDb, session, params, body, recordAuditEvent }) {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await linkClauseHandler({
            scopedDb,
            organizationId: session.activeOrganizationId,
            templateId: params.templateId,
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
  { authorize: authorizeOrganizationReplay },
);

export default linkTemplateClause;
