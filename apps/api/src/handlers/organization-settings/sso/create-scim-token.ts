import { Result } from "better-result";

import { createOrganizationScimTokenBodySchema } from "@stll/api-contract/sso";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { createOrganizationScimToken } from "@/api/lib/auth/scim-management";

import { mapScimManagementError } from "./sso-error-map";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  body: createOrganizationScimTokenBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized by withAggregateLock on organization inside the Better Auth transaction the plugin joins.",
  },
} satisfies HandlerConfig;

const createOrganizationScimTokenHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const created = yield* Result.await(
      createOrganizationScimToken({
        organizationId: session.activeOrganizationId,
        actorId: user.id,
        expiresInDays: body.expiresInDays,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapScimManagementError)),
    );

    return Result.ok(created);
  },
);

export default createOrganizationScimTokenHandler;
