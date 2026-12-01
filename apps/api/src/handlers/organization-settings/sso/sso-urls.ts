import { env } from "@/api/env";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";

type SsoProviderUrlSources = {
  /** Web app origin (`FRONTEND_URL`): where members open the sign-in page. */
  frontendUrl: string;
  /** Builds an absolute URL for a Better Auth endpoint on the API. */
  authEndpointUrl: (path: string) => string;
};

/**
 * The URLs an identity provider and an admin need for one SSO connection.
 * Protocol endpoints (callback, ACS, SP metadata) live on the API; the
 * direct sign-in link opens the web app's `/auth` page, so it uses the web
 * origin even when the API is served from a different host.
 */
export const createSsoProviderUrls = ({
  frontendUrl,
  authEndpointUrl,
}: SsoProviderUrlSources) =>
  ({
    callbackUrlFor: (providerId: string): string =>
      authEndpointUrl(`sso/callback/${encodeURIComponent(providerId)}`),
    acsUrlFor: (providerId: string): string =>
      authEndpointUrl(`sso/saml2/sp/acs/${encodeURIComponent(providerId)}`),
    spMetadataUrlFor: (providerId: string): string =>
      authEndpointUrl(
        `sso/saml2/sp/metadata?providerId=${encodeURIComponent(providerId)}`,
      ),
    launchUrlFor: (providerId: string): string => {
      const launchUrl = new URL("/auth", frontendUrl);
      launchUrl.searchParams.set("sso", providerId);
      return launchUrl.toString();
    },
  }) as const;

export const ssoProviderUrls = createSsoProviderUrls({
  frontendUrl: env.FRONTEND_URL,
  authEndpointUrl: getAuthEndpointUrl,
});
