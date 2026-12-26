import type {
  RouteBreadcrumb,
  RouteSearchOrigin,
  RouteSearchView,
} from "@/routes/-route-presentation";

type BreadcrumbMatch = {
  routeId: string;
  /** The match's validated search; only a search view reads it. */
  search?: unknown;
  staticData: {
    presentation?: {
      breadcrumb: RouteBreadcrumb;
      parent?: Extract<RouteBreadcrumb, { type: "label" }>;
      searchView?: RouteSearchView;
      searchOrigin?: RouteSearchOrigin;
    };
  };
};

/** A crumb the trail draws: a route's declared crumb, or its open view. */
export type DeclaredBreadcrumb =
  | Exclude<RouteBreadcrumb, { type: "inherit" } | { type: "none" }>
  | { type: "search-view"; view: RouteSearchView["view"] }
  | { type: "search-origin"; origin: RouteSearchOrigin["origin"] };

/** The list each origin's records belong to. */
const ORIGIN_LISTS = {
  contact: {
    type: "label",
    labelKey: "navigation.contacts",
    to: "/contacts",
  },
} as const satisfies Record<RouteSearchOrigin["origin"], DeclaredBreadcrumb>;

/** Whether the match's search holds the param. */
const searchHolds = (search: unknown, param: string): boolean =>
  typeof search === "object" &&
  search !== null &&
  Reflect.get(search, param) !== undefined;

export const declaredBreadcrumbs = (
  matches: readonly BreadcrumbMatch[],
): { decision: DeclaredBreadcrumb; key: string }[] => {
  // A page opened from a record elsewhere stands under that record: the
  // crumbs of its own section give way to the record's.
  const page = matches.at(-1);
  const searchOrigin = page?.staticData.presentation?.searchOrigin;
  if (
    page !== undefined &&
    searchOrigin !== undefined &&
    searchHolds(page.search, searchOrigin.param)
  ) {
    const { origin } = searchOrigin;
    return [
      { decision: ORIGIN_LISTS[origin], key: `${page.routeId}:origin-list` },
      {
        decision: { type: "search-origin", origin },
        key: `${page.routeId}:origin`,
      },
      ...sectionBreadcrumbs([page]),
    ];
  }
  return sectionBreadcrumbs(matches);
};

const sectionBreadcrumbs = (
  matches: readonly BreadcrumbMatch[],
): { decision: DeclaredBreadcrumb; key: string }[] =>
  matches.flatMap((match) => {
    const presentation = match.staticData.presentation;
    if (presentation === undefined) {
      return [];
    }
    const decision = presentation.breadcrumb;
    if (decision.type === "inherit" || decision.type === "none") {
      return [];
    }
    const searchView = presentation.searchView;
    const openView: DeclaredBreadcrumb | null =
      searchView !== undefined && searchHolds(match.search, searchView.param)
        ? { type: "search-view", view: searchView.view }
        : null;
    return [
      ...(presentation.parent === undefined
        ? []
        : [{ decision: presentation.parent, key: `${match.routeId}:parent` }]),
      { decision, key: match.routeId },
      ...(openView === null
        ? []
        : [{ decision: openView, key: `${match.routeId}:search-view` }]),
    ];
  });

/**
 * Whether the header stands for the matter: the trail's deepest record is the
 * matter itself. A crumb that only names one of its pages (Timesheets,
 * Invoices) is no record of its own. A document opened inside the matter is
 * the deeper record, and the matter's own actions (pin, matter info, upload)
 * leave the header to that document's.
 */
export const trailEndsAtMatter = (matches: readonly BreadcrumbMatch[]) => {
  const deepest = declaredBreadcrumbs(matches).findLast(
    ({ decision }) => decision.type !== "label",
  )?.decision;
  return deepest?.type === "entity" && deepest.entity === "matter";
};
