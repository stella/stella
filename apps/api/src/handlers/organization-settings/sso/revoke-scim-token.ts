import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { revokeOrganizationScimToken } from "@/api/lib/auth/scim-management";

import { mapScimManagementError } from "./sso-error-map";
import { scimCredentialParam } from "./sso-params";

const paramsSchema = v.object({
  tokenId: scimCredentialParam,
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
      "Serialized by withAggregateLock on organization inside the Better Auth transaction the plugin joins.",
  },
} satisfies HandlerConfig;

const revokeOrganizationScimTokenHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, params, recordAuditEvent }) {
    const revoked = yield* Result.await(
      revokeOrganizationScimToken({
        organizationId: session.activeOrganizationId,
        credentialId: params.tokenId,
        actorId: user.id,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapScimManagementError)),
    );

    return Result.ok(revoked);
  },
);

export default revokeOrganizationScimTokenHandler;
