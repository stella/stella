import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { ssoSignInReturnUrls } from "@stll/api-contract/sso";
import type { PublicSsoProviderOption } from "@stll/api-contract/sso";

import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  fetchMemberOrgSsoProviders,
  lookupSsoProviders,
  startSsoSignInRedirect,
} from "./sso-api";
import type { SsoProviderSource } from "./sso-sign-in.logic";

const SSO_LOOKUP_STALE_MS = 5 * 60_000;

export const ssoProvidersQueryOptions = (source: SsoProviderSource) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["sso-providers", source],
      staleTime: SSO_LOOKUP_STALE_MS,
      queryFn: async ({ signal }) => {
        switch (source.by) {
          case "providerId":
            return (
              await lookupSsoProviders(
                { by: "providerId", providerId: source.providerId },
                signal,
              )
            ).providers;
          case "member":
            return (await fetchMemberOrgSsoProviders(signal)).providers;
          default:
            source satisfies never;
            return panic("Unknown SSO provider source");
        }
      },
    }),
    { type: "independent" },
  );

/** The providers that sign in a work email's domain; empty when none do. */
export const ssoEmailProvidersQueryOptions = (email: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["sso-providers", "email", email],
      staleTime: SSO_LOOKUP_STALE_MS,
      retry: false,
      queryFn: async ({ signal }) =>
        (await lookupSsoProviders({ by: "email", email }, signal)).providers,
    }),
    { type: "independent" },
  );

type StartSsoSignInOptions = {
  provider: Pick<PublicSsoProviderOption, "providerId" | "protocol">;
  redirectTo: string;
  loginHint?: string | undefined;
  /** The page starts this sign-in on its own, after the provider started it. */
  providerStart?: boolean | undefined;
};

/** Asks the API for the provider's sign-in URL; the caller navigates to it. */
export const startSsoSignIn = async ({
  provider,
  redirectTo,
  loginHint,
  providerStart,
}: StartSsoSignInOptions) =>
  await startSsoSignInRedirect({
    providerId: provider.providerId,
    protocol: provider.protocol,
    ...ssoSignInReturnUrls({
      origin: window.location.origin,
      providerId: provider.providerId,
      redirectTo,
    }),
    ...(loginHint === undefined ? {} : { loginHint }),
    ...(providerStart === true ? { providerStart } : {}),
  });
