import { Result } from "better-result";

import { createOidcSsoProviderBodySchema } from "@stll/api-contract/sso";

import { createOrgOidcProvider } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { probeOidcDiscovery } from "@/api/lib/auth/sso-discovery";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

import { mapOidcDiscoveryError, mapSsoManagementError } from "./sso-error-map";
import { ssoProviderUrls } from "./sso-urls";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  body: createOidcSsoProviderBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const createOrganizationSsoProviderHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const discovery = await probeOidcDiscovery({
      issuer: body.issuer,
      ...(body.discoveryEndpoint !== undefined
        ? { discoveryEndpoint: body.discoveryEndpoint }
        : {}),
      permit: grantThirdPartyOutboundPermit(),
    });
    if (discovery.isErr()) {
      return Result.err(mapOidcDiscoveryError(discovery.error));
    }

    const created = yield* Result.await(
      createOrgOidcProvider({
        organizationId: session.activeOrganizationId,
        userId: user.id,
        displayName: body.displayName,
        discovery: discovery.value,
        clientId: body.clientId,
        clientSecret: body.clientSecret,
        domains: body.domains,
        ...(body.scopes !== undefined ? { scopes: body.scopes } : {}),
        urls: ssoProviderUrls,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoManagementError)),
    );

    return Result.ok(created);
  },
);

export default createOrganizationSsoProviderHandler;
