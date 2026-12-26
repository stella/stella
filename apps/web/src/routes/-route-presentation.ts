import type { TranslationKey } from "@/i18n/types";
import type { RouterToPath } from "@/lib/types";

export type RouteBreadcrumb =
  | {
      type: "label";
      labelKey: TranslationKey;
      to: RouterToPath;
    }
  | { type: "entity"; entity: "chat" | "contact" | "matter" | "pdf" }
  | {
      type: "knowledge-detail";
      detail:
        | "clauses"
        | "company"
        | "library"
        | "playbooks"
        | "skill"
        | "templates"
        | "tool";
    }
  | { type: "inherit" }
  | { type: "none" };

/**
 * A view inside a route that one of its search params opens (a setup guide, a
 * picker). While the param is set, the view is the trail's last crumb and the
 * route's own crumb links back to the route without it.
 */
export type RouteSearchView = {
  /** Which crumb draws the open view's name. */
  view: "sso-setup";
  /** The search param whose presence opens the view. */
  param: string;
};

/**
 * Where a page was opened from, held in one of its search params. While the
 * param is set, the trail leads back there instead of through the page's own
 * section.
 */
export type RouteSearchOrigin = {
  /** Which record the page was opened from. */
  origin: "contact";
  /** The search param that holds the record's id. */
  param: string;
};

export type RoutePresentation = {
  breadcrumb: RouteBreadcrumb;
  parent?: Extract<RouteBreadcrumb, { type: "label" }>;
  searchView?: RouteSearchView;
  searchOrigin?: RouteSearchOrigin;
};

export const routePresentation = (
  breadcrumb: RouteBreadcrumb,
  parent?: Extract<RouteBreadcrumb, { type: "label" }>,
): RoutePresentation =>
  parent === undefined ? { breadcrumb } : { breadcrumb, parent };

/** A route whose search params open a view inside it, named in the trail. */
export const routePresentationWithSearchView = (
  breadcrumb: Extract<RouteBreadcrumb, { type: "label" }>,
  searchView: RouteSearchView,
): RoutePresentation => ({ breadcrumb, searchView });

/** A page that records link to, whose trail leads back to the one it was
 *  opened from. */
export const routePresentationWithSearchOrigin = (
  breadcrumb: RouteBreadcrumb,
  searchOrigin: RouteSearchOrigin,
): RoutePresentation => ({ breadcrumb, searchOrigin });
