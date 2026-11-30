import type { OrganizationSsoSettingsResponse } from "@stll/api-contract/sso";

import { SsoActive } from "@/routes/_protected.settings/organization/-components/sso/sso-active";

/** Long enough that the sign-in link alone is 90 characters. */
const PROVIDER_ID = "sso_saml_0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3";
const API_AUTH = "https://api.example.test/api/auth";

const settings = {
  requirement: "optional",
  provisioningMode: "admin_approval",
  seatLimit: null,
  activeSeatCount: 4,
  providers: [
    {
      id: "00000000-0000-4000-8000-000000000901",
      providerId: PROVIDER_ID,
      displayName: "Microsoft Entra ID",
      protocol: "saml",
      issuer: "https://sts.windows.net/00000000-0000-4000-8000-000000000902/",
      domains: ["example.test", "branch.example.test"],
      clientId: null,
      hasClientSecret: false,
      discoveryEndpoint: null,
      scopes: [],
      callbackUrl: `${API_AUTH}/sso/callback/${PROVIDER_ID}`,
      acsUrl: `${API_AUTH}/sso/saml2/sp/acs/${PROVIDER_ID}`,
      spMetadataUrl: `${API_AUTH}/sso/saml2/sp/metadata?providerId=${PROVIDER_ID}`,
      launchUrl: `https://app.example.test/auth?sso=${PROVIDER_ID}`,
      createdAt: "2026-11-30T08:00:00.000Z",
      updatedAt: "2026-11-30T08:00:00.000Z",
    },
  ],
  domains: [],
  pendingMembers: [],
  scimTokens: [],
} as const satisfies OrganizationSsoSettingsResponse;

/** Nothing to refetch: the fixture is the whole response. */
const refresh = async () => await Promise.resolve();

/** A connected SAML provider whose URLs are longer than the card. */
export const SsoProviderCardPlayground = () => (
  <section
    className="w-full max-w-3xl space-y-8 p-4"
    data-playground-section="sso-provider-card"
  >
    <SsoActive onChanged={refresh} settings={settings} />
  </section>
);
