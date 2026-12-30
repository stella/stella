import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { SIGN_IN_OPTIONS } from "@stll/api-contract/sign-in-options";
import { SSO_PROVIDER_START_VALUE } from "@stll/api-contract/sso-entry";

import { SIGN_IN_ENTRY_METHOD } from "@/components/auth/sign-in-panel.logic";
import { getAnalytics } from "@/lib/analytics/provider";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { detached } from "@/lib/detached";
import { getSignedOauthQuery, hasOauthPrompt } from "@/lib/oauth-provider";
import { pageTitle } from "@/lib/page-title";
import { prefetchRouteQuery } from "@/lib/react-query";
import { normalizeRedirectTo } from "@/lib/redirect";
import { routeSearchSchema } from "@/route-search-params";
import { routePresentation } from "@/routes/-route-presentation";
import { getOauthPostLoginRedirectTo } from "@/routes/auth/-index.logic";

import { SignInPage } from "./-index.page";
import { SignInPending } from "./-index.pending";

const searchSchema = routeSearchSchema({
  reauth: v.optional(v.literal("1")),
  redirectTo: v.optional(v.pipe(v.string(), v.transform(normalizeRedirectTo))),
  // A link can open the page on the password form (`?method=password`).
  method: v.optional(v.literal(SIGN_IN_ENTRY_METHOD.password)),
  // An organization's own sign-in link (`?sso=<providerId>`), or
  // `?sso=required` for the signed-in member's organization.
  sso: v.optional(v.string()),
  // Set by the assertion consumer when the identity provider started the
  // sign-in: the page starts that provider's sign-in without a click.
  ssoStart: v.optional(v.literal(SSO_PROVIDER_START_VALUE)),
  // What was chosen on a native client's own sign-in screen.
  provider: v.optional(v.picklist(SIGN_IN_OPTIONS)),
  // Error code returned by the SSO callback redirect.
  error: v.optional(v.string()),
});

export const Route = createFileRoute("/auth/")({
  staticData: {
    presentation: routePresentation({ type: "none" }),
    authFrameNote: "professionalUse",
  },
  validateSearch: searchSchema,
  beforeLoad: ({ context, location, search }) => {
    if (context.session && !search.sso && !search.error && !search.reauth) {
      // A client that asks for a fresh sign-in gets the form even with a
      // session; the provider resumes the request for whoever signs in.
      if (
        hasOauthPrompt(
          getSignedOauthQuery({
            hash: location.hash,
            searchStr: location.searchStr,
          }),
          "login",
        )
      ) {
        return;
      }

      const oauthRedirectTo = getOauthPostLoginRedirectTo({
        hash: location.hash,
        searchStr: location.searchStr,
      });
      if (oauthRedirectTo) {
        throw redirect({
          href: oauthRedirectTo,
          replace: true,
        });
      }

      throw redirect({
        to: "/auth/organization",
        search: { redirectTo: search.redirectTo ?? "/" },
        replace: true,
      });
    }
  },
  loader: ({ context: { queryClient } }) => {
    // Started, not awaited, beside the page's chunks: the sign-in panel
    // shows its methods only once it knows them, and would otherwise ask
    // only after its chunks have loaded and rendered.
    detached(
      prefetchRouteQuery(queryClient, authCapabilitiesOptions, (error) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "auth.index.loader.onPrefetchError:failure",
          scope: { type: "request", method: "GET", routeTemplate: "/auth/" },
        });
      }),
      "auth.capabilities-prefetch",
    );
  },
  head: () => ({
    meta: [{ title: pageTitle("session.signIn") }],
  }),
  component: SignInPage,
  pendingComponent: SignInPending,
});
