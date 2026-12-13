import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { socialProviderSchema } from "@/components/auth/access-reset.logic";
import { redirectToSchema } from "@/lib/redirect";
import {
  optionalFlagSearchSchema,
  routeSearchSchema,
} from "@/route-search-params";
import { getOauthPostLoginRedirectTo } from "@/routes/auth/-index.logic";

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
      if (search.linkProvider) {
        throw redirect({
          to: "/auth/error",
          search: {
            error: "account_not_linked",
            linkProvider: search.linkProvider,
            redirectTo: search.redirectTo,
          },
          replace: true,
        });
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
        search: {
          devQuickStart: search.devQuickStart,
          redirectTo: search.redirectTo,
        },
        replace: true,
      });
    }
  },
  component: TwoFactorPage,
  pendingComponent: TwoFactorPending,
});
