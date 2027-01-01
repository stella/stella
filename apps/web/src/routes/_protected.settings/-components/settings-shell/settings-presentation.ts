import { pageTitle } from "@/lib/page-title";
import { routePresentation } from "@/routes/-route-presentation";
import type { RouteBreadcrumb } from "@/routes/-route-presentation";
import type { SettingsPath } from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import { settingsPosition } from "@/routes/_protected.settings/-components/settings-shell/settings-pages.logic";

type LabelCrumb = Extract<RouteBreadcrumb, { type: "label" }>;

/** A settings page's crumbs, from the settings map: the page, after the
 *  grouped page whose row opens it. */
export const settingsPresentation = (to: SettingsPath) => {
  const { page, parent } = settingsPosition(to);
  return routePresentation(
    { type: "label", ...page } satisfies LabelCrumb,
    parent === undefined
      ? undefined
      : ({ type: "label", ...parent } satisfies LabelCrumb),
  );
};

/** A settings page's document title, by the name the settings map gives it. */
export const settingsPageTitle = (to: SettingsPath) =>
  pageTitle(settingsPosition(to).page.labelKey);
