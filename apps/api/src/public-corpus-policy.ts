import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { envPublicCorpus } from "@/api/env-public-corpus";
import { getPublicCorpusLimits } from "@/api/lib/limits";

export const getPublicCorpusClassPolicy = () =>
  getPublicCorpusLimits(envPublicCorpus);

export type PublicCorpusClass = keyof ReturnType<
  typeof getPublicCorpusClassPolicy
>["classes"];

export const PUBLIC_CORPUS_ROUTE_POLICY = {
  "GET /law/statutes": "browse",
  "POST /law/statutes/search": "search",
  "GET /law/statutes/shelf": "browse",
  "GET /law/statutes/facets": "aggregate",
  "GET /law/statutes/by-eli": "browse",
  "POST /law/statutes/resolve": "aggregate",
  "GET /law/statutes/by-slug/:slug": "browse",
  "GET /law/statutes/:documentId": "browse",
  "GET /law/statutes/:documentId/versions": "browse",
  "GET /law/statutes/:documentId/provisions/:anchor/preview": "browse",
  "GET /law/statutes/:documentId/provisions/:anchor/history": "browse",
  "GET /law/sitemap/shards": "sitemap",
  "GET /law/sitemap/statutes/shard": "sitemap",
  "GET /case/coverage": "browse",
  "GET /case/browse/courts": "browse",
  "GET /case/browse/calendar": "browse",
  // Adding facets to listing requires updating this classifier and its guard.
  "GET /case/decisions": "browse",
  "GET /case/decisions/facets": "aggregate",
  "GET /case/decisions/filter-validation": "search",
  "GET /case/decisions/status": "browse",
  "GET /case/decisions/latest": "browse",
  "GET /case/decisions/by-slug/:slug": "browse",
  "GET /case/decisions/:decisionId/summary": "browse",
  "GET /case/decisions/:decisionId": "browse",
  "POST /case/decisions/:decisionId/anchor-redirects": "browse",
  "GET /case/decisions/:decisionId/citations": "browse",
  "GET /case/decisions/:decisionId/citations/summary": "browse",
  "GET /case/decisions/:decisionId/citations/leading": "browse",
  "GET /case/decisions/:decisionId/provisions": "browse",
  "GET /case/judges/:judgeId/portrait": "browse",
  "POST /case/provisions/citing-decisions": "aggregate",
  "GET /case/provisions/citation-counts": "aggregate",
  "POST /case/decisions/search": "search",
  // A search's facets and total without its page: aggregations only.
  "POST /case/decisions/search/facets": "aggregate",
  // One decision, then a token comparison over its whole text on this process.
  "POST /case/decisions/quotes/verify": "search",
  "GET /case/sitemap/shards": "sitemap",
  "GET /case/sitemap/decisions/shard": "sitemap",
} as const satisfies Record<string, PublicCorpusClass>;

const ROUTE_POLICY: ReadonlyMap<string, PublicCorpusClass> = new Map(
  Object.entries(PUBLIC_CORPUS_ROUTE_POLICY),
);

/**
 * Listings whose class depends on the request: a non-empty value of the named
 * query parameter makes the listing do a search's work, so it is metered as
 * one.
 */
type QueryUpgrade = { parameter: string; class: PublicCorpusClass };
const QUERY_UPGRADE_ENTRIES = [
  ["GET /law/statutes", { parameter: "query", class: "search" }],
] as const satisfies readonly (readonly [
  keyof typeof PUBLIC_CORPUS_ROUTE_POLICY,
  QueryUpgrade,
])[];

const QUERY_UPGRADES: ReadonlyMap<string, QueryUpgrade> = new Map(
  QUERY_UPGRADE_ENTRIES,
);

type RouteOfClass<TClass extends PublicCorpusClass> = {
  [
    TRoute in keyof typeof PUBLIC_CORPUS_ROUTE_POLICY
  ]: (typeof PUBLIC_CORPUS_ROUTE_POLICY)[TRoute] extends TClass
    ? TRoute
    : never;
}[keyof typeof PUBLIC_CORPUS_ROUTE_POLICY];

/**
 * Routes that answer from a body rendered ahead of the request whenever a
 * current one is stored. That answer is one indexed read, so on arrival they
 * spend a budget of their own; the class above is what their live read costs,
 * and only the live read spends it
 * (`lib/rate-limit/public-corpus-live-read.ts`). Sitemap routes only: the
 * composition hands a live read the sitemap budgets.
 */
const STORED_BODY_ROUTES: ReadonlySet<string> = new Set([
  "GET /case/sitemap/decisions/shard",
  "GET /law/sitemap/statutes/shard",
] as const satisfies readonly RouteOfClass<"sitemap">[]);

/** A mounted route as the policy table names it: its method and full path pattern. */
type MountedRoute = { readonly method: string; readonly path: string };

/** The policy table's key of a mounted route, or `undefined` outside the API. */
const policyKeyOf = (route: MountedRoute | undefined): string | undefined => {
  if (
    route === undefined ||
    !route.path.startsWith(STELLA_API_VERSION_PREFIX)
  ) {
    return undefined;
  }
  const method = route.method === "HEAD" ? "GET" : route.method;
  return `${method} ${route.path.slice(STELLA_API_VERSION_PREFIX.length)}`;
};

/** Whether a mounted route may answer from a body rendered ahead of it. */
export const answersFromStoredBody = (
  route: MountedRoute | undefined,
): boolean => {
  const key = policyKeyOf(route);
  return key !== undefined && STORED_BODY_ROUTES.has(key);
};

/**
 * The public corpus class of a mounted route, or `undefined` for every other
 * route. The table names routes the way the router matched them (method and
 * pattern, without the version prefix), so a literal segment such as `facets`
 * can never fall into the class of `:decisionId`; a HEAD request is served by
 * its GET route. The census in `public-corpus-policy.test.ts` ties the table
 * to the mounted public corpus routes in both directions.
 */
export const publicCorpusClassOf = (
  route: MountedRoute | undefined,
  url: URL,
): PublicCorpusClass | undefined => {
  const key = policyKeyOf(route);
  if (key === undefined) {
    return undefined;
  }
  const upgrade = QUERY_UPGRADES.get(key);
  if (
    upgrade !== undefined &&
    url.searchParams
      .getAll(upgrade.parameter)
      .some((value) => value.trim() !== "")
  ) {
    return upgrade.class;
  }
  return ROUTE_POLICY.get(key);
};
