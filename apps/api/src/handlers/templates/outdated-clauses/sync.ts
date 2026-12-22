import { Result } from "better-result";
import * as v from "valibot";

import { templateClauseRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { syncAllClausesHandler } from "@/api/lib/template-clause-links";

const syncAllTemplateClausesParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Re-pin every outdated clause link of one template to its clause's " +
    "current version in a single transaction, auditing each link as if it " +
    "had been synced on its own. Links already on the current version are " +
    "left untouched.",
  permissions: { template: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateClauseRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: syncAllTemplateClausesParamsSchema,
} satisfies HandlerConfig;

/** Re-pin every outdated clause link of a template to the latest
 *  clause version in one transaction; each link is audited like a
 *  single sync. */
const syncAllTemplateClauses = createSafeRootHandler(
  config,
  async function* ({ scopedDb, session, params, recordAuditEvent }) {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await syncAllClausesHandler({
            scopedDb,
            organizationId: session.activeOrganizationId,
            templateId: params.templateId,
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

export default syncAllTemplateClauses;
