import { describe, expect, test } from "bun:test";

import {
  isSubjectGatedDefinition,
  subjectGatedDefinitions,
} from "@/api/handlers/case-law/decisions/public-subject";
import { publicCaseLawRoute } from "@/api/handlers/case-law/public-routes";

/**
 * Routes that answer without naming one decision, declared rather than
 * inferred.
 *
 * The census reads this list as the exception and treats the gate as the
 * rule, because the other way round cannot be safe: a heuristic over the
 * path ("does it contain `:decisionId`?") silently excludes a route spelled
 * `/decisions/:id/history` or `/decisions/lookup/:slug`, and an ungated
 * handler mounted there would pass every check. Adding a route therefore
 * either goes through the gate factory or is written down here, where it is
 * reviewed as the deliberate act it is.
 */
const SUBJECT_FREE_ROUTES = [
  // Corpus-wide counts and per-source bookkeeping. It names no decision, and
  // the redistribution gate the subject factory would apply per row is
  // applied once, to the source catalogue, so a withheld feed reaches none
  // of the figures.
  // The browse tree names courts and periods, never a decision: its court
  // list reads the policy-filtered folded counts, and its calendar counts
  // rows of a court the court list admitted.
  "GET /case/browse/calendar",
  "GET /case/browse/courts",
  "GET /case/coverage",
  "GET /case/decisions",
  "GET /case/decisions/facets",
  "GET /case/decisions/filter-validation",
  "GET /case/decisions/latest",
  "GET /case/decisions/status",
  // A judge's portrait belongs to the roster, not to any one decision: the
  // gate has no decision to admit, and redistribution is not a judge's.
  "GET /case/judges/:judgeId/portrait",
  "GET /case/provisions/citation-counts",
  "POST /case/provisions/citing-decisions",
  "GET /case/sitemap/decisions/shard",
  "GET /case/sitemap/shards",
  "POST /case/decisions/search",
  // Counts over the same result set the search admits, never a decision.
  "POST /case/decisions/search/facets",
] as const;

const routeId = (route: { method: string; path: string }) =>
  `${route.method} ${route.path}`;

describe("public decision routes are gated by construction", () => {
  const routes = publicCaseLawRoute;

  const subjectFree = new Set<string>(SUBJECT_FREE_ROUTES);

  test("every route that is not declared subject-free is gated", () => {
    const ungated = routes
      .filter((route) => !subjectFree.has(routeId(route)))
      .filter((route) => !isSubjectGatedDefinition(route.definition))
      .map(routeId);
    expect(ungated).toEqual([]);
  });

  test("every factory-made handler is mounted", () => {
    const mounted = new Set<unknown>(routes.map((route) => route.definition));
    const orphaned = [...subjectGatedDefinitions()].filter(
      (definition) => !mounted.has(definition),
    );
    expect(orphaned).toEqual([]);
  });

  test("no route declared subject-free carries the gate", () => {
    const misapplied = routes
      .filter((route) => subjectFree.has(routeId(route)))
      .filter((route) => isSubjectGatedDefinition(route.definition))
      .map(routeId);
    expect(misapplied).toEqual([]);
  });

  test("every declared subject-free route is mounted", () => {
    // Keeps the exception list from outliving its routes: a stale entry
    // would silently excuse a future route that reuses the same path.
    const mounted = new Set(routes.map(routeId));
    const stale = [...SUBJECT_FREE_ROUTES].filter((id) => !mounted.has(id));
    expect(stale).toEqual([]);
  });

  test("the census covers the routes this slice is known to expose", () => {
    const gated = routes
      .filter((route) => isSubjectGatedDefinition(route.definition))
      .map(routeId)
      .toSorted();
    expect(gated).toEqual([
      "GET /case/decisions/:decisionId",
      "GET /case/decisions/:decisionId/citations",
      "GET /case/decisions/:decisionId/citations/leading",
      "GET /case/decisions/:decisionId/citations/summary",
      "GET /case/decisions/:decisionId/provisions",
      "GET /case/decisions/:decisionId/summary",
      "GET /case/decisions/by-slug/:slug",
      "POST /case/decisions/:decisionId/anchor-redirects",
      "POST /case/decisions/quotes/verify",
    ]);
  });
});
