import { Result } from "better-result";
import * as v from "valibot";

import { deleteOrgSsoProvider } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

import { mapSsoManagementError } from "./sso-error-map";
import { ssoProviderParam } from "./sso-params";

const paramsSchema = v.strictObject({
  providerId: ssoProviderParam,
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  params: paramsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const deleteOrganizationSsoProviderHandler = createSafeRootHandler(
  config,
  async function* ({ session, params, recordAuditEvent }) {
    const deleted = yield* Result.await(
      deleteOrgSsoProvider({
        organizationId: session.activeOrganizationId,
        providerId: params.providerId,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoManagementError)),
    );

    return Result.ok({ deleted: true as const, id: deleted.id });
  },
);

export default deleteOrganizationSsoProviderHandler;
