import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { socialProviderSchema } from "@/components/auth/access-reset.logic";
import {
  getOauthHashFragment,
  getSignedOauthQuery,
} from "@/lib/oauth-provider";
import { redirectToSchema } from "@/lib/redirect";
import {
  optionalFlagSearchSchema,
  routeSearchSchema,
} from "@/route-search-params";

import { TwoFactorPage } from "./-two-factor.page";
import { TwoFactorPending } from "./-two-factor.pending";

const searchSchema = routeSearchSchema({
  linkProvider: v.optional(socialProviderSchema),
  devQuickStart: optionalFlagSearchSchema,
  redirectTo: redirectToSchema,
});

export const Route = createFileRoute("/auth/two-factor")({
  validateSearch: searchSchema,
  beforeLoad: ({ context, location, search }) => {
    if (context.session) {
      const bridgedQuery = search.linkProvider
        ? null
        : getSignedOauthQuery({
            hash: location.hash,
            searchStr: location.searchStr,
          });
      const orgRedirect = bridgedQuery
        ? ({
            to: "/auth/organization",
            hash: getOauthHashFragment(bridgedQuery),
            replace: true,
          } as const)
        : ({
            to: "/auth/organization",
            search: {
              devQuickStart: search.devQuickStart,
              redirectTo: search.redirectTo,
            },
            replace: true,
          } as const);
      throw redirect(
        search.linkProvider
          ? {
              to: "/auth/error",
              search: {
                error: "account_not_linked",
                linkProvider: search.linkProvider,
                redirectTo: search.redirectTo,
              },
              replace: true,
            }
          : orgRedirect,
      );
    }
  },
  component: TwoFactorPage,
  pendingComponent: TwoFactorPending,
});
