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

const resolveSignedInRedirect = ({
  location,
  search,
}: {
  location: { hash: string; searchStr: string };
  search: v.InferOutput<typeof searchSchema>;
}) => {
  if (search.linkProvider) {
    return redirect({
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
    return redirect({
      href: oauthRedirectTo,
      replace: true,
    });
  }
  return redirect({
    to: "/auth/organization",
    search: {
      devQuickStart: search.devQuickStart,
      redirectTo: search.redirectTo,
    },
    replace: true,
  });
};

export const Route = createFileRoute("/auth/two-factor")({
  validateSearch: searchSchema,
  beforeLoad: ({ context, location, search }) => {
    if (context.session) {
      throw resolveSignedInRedirect({ location, search });
    }
  },
  component: TwoFactorPage,
  pendingComponent: TwoFactorPending,
});
