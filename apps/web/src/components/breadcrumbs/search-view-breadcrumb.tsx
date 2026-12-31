import type { ReactNode } from "react";

import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BreadcrumbItem, BreadcrumbPage } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";

import { ssoSetupName } from "@/features/sso/sso-providers";
import type { RouteSearchView } from "@/routes/-route-presentation";

const ssoRoute = getRouteApi("/_protected/settings/organization/sso");

/** The SSO setup the URL opened: the picker, or a provider's guide. */
const SsoSetupBreadcrumb = () => {
  const t = useTranslations();
  const setup = ssoRoute.useSearch({ select: (search) => search.setup });
  if (setup === undefined) {
    return null;
  }
  const name = ssoSetupName(setup);
  return (
    <BreadcrumbItem>
      <BreadcrumbPage>
        <TruncatedText className="max-w-64 font-medium">
          {name.type === "name" ? name.name : t(name.labelKey)}
        </TruncatedText>
      </BreadcrumbPage>
    </BreadcrumbItem>
  );
};

/** Each search view's crumb, one per view a route can declare. */
const SEARCH_VIEW_CRUMBS = {
  "sso-setup": SsoSetupBreadcrumb,
} as const satisfies Record<RouteSearchView["view"], () => ReactNode>;

/** The last crumb while a route's search params hold one of its views open. */
export const SearchViewBreadcrumb = ({
  view,
}: {
  view: RouteSearchView["view"];
}) => {
  const Crumb = SEARCH_VIEW_CRUMBS[view];
  return <Crumb />;
};
