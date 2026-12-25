import { Result } from "better-result";

import { createSamlSsoProviderBodySchema } from "@stll/api-contract/sso";

import { createOrgSamlProvider } from "@/api/db/root";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

import { mapSsoManagementError } from "./sso-error-map";
import { ssoProviderUrls } from "./sso-urls";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  mcp: { type: "internal", reason: "provider_secret" },
  body: createSamlSsoProviderBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Provider uniqueness is enforced by unique indexes on sso_provider.",
  },
} satisfies HandlerConfig;

const createOrganizationSamlSsoProvider = createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const created = yield* Result.await(
      createOrgSamlProvider({
        organizationId: session.activeOrganizationId,
        userId: user.id,
        ...(body.providerId !== undefined
          ? { providerId: body.providerId }
          : {}),
        displayName: body.displayName,
        issuer: body.issuer,
        entryPoint: body.entryPoint,
        cert: body.cert,
        domains: body.domains,
        urls: ssoProviderUrls,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoManagementError)),
    );
    return Result.ok(created);
  },
);

export default createOrganizationSamlSsoProvider;
