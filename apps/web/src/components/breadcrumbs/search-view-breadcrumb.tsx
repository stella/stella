import { getRouteApi } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BreadcrumbItem, BreadcrumbPage } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { RouteSearchView } from "@/routes/-route-presentation";
import { ssoSetupName } from "@/routes/_protected.settings/organization/-components/sso/sso-providers";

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
        <TruncatedText className="max-w-64">
          {name.type === "name" ? name.name : t(name.labelKey)}
        </TruncatedText>
      </BreadcrumbPage>
    </BreadcrumbItem>
  );
};

/** The last crumb while a route's search params hold one of its views open. */
export const SearchViewBreadcrumb = ({
  view,
}: {
  view: RouteSearchView["view"];
}) => {
  switch (view) {
    case "sso-setup":
      return <SsoSetupBreadcrumb />;
    default:
      view satisfies never;
      return panic(`Unhandled search view crumb ${String(view)}`);
  }
};
