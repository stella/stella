import { Result } from "better-result";

import { parseSamlMetadataBodySchema } from "@stll/api-contract/sso";

import { providerProbeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resolveSamlIdpMetadata } from "@/api/lib/auth/saml-metadata";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

import { mapSamlMetadataError } from "./sso-error-map";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: providerProbeRealtimeUpdates,
  mcp: { type: "internal", reason: "provider_secret" },
  body: parseSamlMetadataBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Read-only SAML metadata parser and fetch with no persisted mutation.",
  },
} satisfies HandlerConfig;

const parseOrganizationSamlMetadataHandler = createSafeRootHandler(
  config,
  async function* ({ body }) {
    const value = yield* Result.await(
      resolveSamlIdpMetadata({
        input: body,
        permit: grantThirdPartyOutboundPermit(),
      }).then((result) => result.mapError(mapSamlMetadataError)),
    );
    return Result.ok(value);
  },
);

export default parseOrganizationSamlMetadataHandler;
