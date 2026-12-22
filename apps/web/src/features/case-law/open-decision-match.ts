import type { QueryClient } from "@tanstack/react-query";
import type { useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";

import { createCaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import { decisionDocketGrammarForJurisdiction } from "@stll/api-contract/decision-docket-grammar";
import {
  type DecisionIdentityResolution,
  type DecisionQueryIntent,
  parseDecisionQuery,
  resolveDecisionIdentity,
  searchTextOfDecisionQuery,
} from "@stll/api-contract/decision-query-intent";
import { SEARCH_PAGE_END, type SearchExcerpt } from "@stll/api-contract/search";

import {
  decisionDateRange,
  isStrictSearch,
} from "@/features/case-law/case-law-index-search.logic";
import type { CaseLawIndexSearch } from "@/features/case-law/case-law-index-search.logic";
import { caseLawCountryScope } from "@/features/case-law/case-law-jurisdiction";
import { preferredDecisionTarget } from "@/features/case-law/decision-cell-target.logic";
import {
  decisionListSortOf,
  searchSortOf,
} from "@/features/case-law/decision-order.logic";
import { PUBLIC_DECISION_MATCH } from "@/features/case-law/public-decision-match";
import {
  type DecisionListFilters,
  decisionsPageOptions,
} from "@/features/case-law/queries/decisions";
import { ensureRouteQueryData } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";

/** What a case-law URL says about the corpus slice the reader is looking at. */
export type CaseLawSearchScope = CaseLawIndexSearch;

type ReadDecisionIntentOptions = {
  readonly jurisdiction?: string | undefined;
};

const docketGrammarFor = (jurisdiction: string | undefined) =>
  jurisdiction === undefined
    ? undefined
    : decisionDocketGrammarForJurisdiction(jurisdiction);

export const readDecisionIntent = (
  q: string | undefined,
  { jurisdiction }: ReadDecisionIntentOptions = {},
): DecisionQueryIntent => {
  if (q === undefined) {
    return { type: "empty" };
  }
  return parseDecisionQuery(q, { grammar: docketGrammarFor(jurisdiction) });
};

type DecisionFiltersOptions = {
  /**
   * How much of the matched passage the results carry. A stored view
   * preference rather than URL state, so it arrives from the reader's browser
   * instead of from the search the URL spells.
   */
  readonly excerpt: SearchExcerpt;
};

export const createDecisionFiltersFromSearch = (
  {
    country,
    court,
    from,
    lang,
    q,
    sort,
    sourceId,
    strict,
    to,
    type,
    year,
  }: CaseLawSearchScope,
  { excerpt }: DecisionFiltersOptions,
): DecisionListFilters => {
  const scope = caseLawCountryScope(country);
  if (scope === undefined) {
    return panic("Case-law search requires a country.");
  }
  const range = decisionDateRange({ from, to, year });
  const search = searchTextOfDecisionQuery(
    readDecisionIntent(q, { jurisdiction: scope }),
  );

  const scoped = {
    country: scope,
    excerpt,
    ...(court ? { court } : {}),
    ...(sourceId ? { sourceId: toSafeId<"caseLawSource">(sourceId) } : {}),
    ...(range.from === undefined ? {} : { dateFrom: range.from }),
    ...(range.to === undefined ? {} : { dateTo: range.to }),
    ...(type ? { decisionType: type } : {}),
    ...(lang ? { language: lang } : {}),
  };
  // Each kind of result set takes its own orders: a search ranks, a listing
  // walks the dates. Requiring every word is a property of a query, so a
  // listing carries it no more than a ranking.
  return search === undefined
    ? { ...scoped, sort: decisionListSortOf(sort) }
    : {
        ...scoped,
        search,
        sort: searchSortOf(sort),
        ...(isStrictSearch(strict) ? { strict: true } : {}),
      };
};

type OpenDecisionMatchOptions = {
  /**
   * The reader's stored length, not a length of this probe's own: the result
   * set it reads is the one the list falls back to, so a different length here
   * would fetch the same hits a second time.
   */
  excerpt: SearchExcerpt;
  navigate: ReturnType<typeof useNavigate>;
  queryClient: QueryClient;
  search: CaseLawSearchScope;
  /** The reader's languages, which pick between language versions. */
  readingLanguages: readonly string[];
};

/**
 * The decision a resolution lets the page open, and whether the reader should
 * be told its case file may hold others. One decision found where stored
 * dockets can still carry their sheet opens too: the reader came for that
 * file, and the note says the read may not have reached every decision in it.
 * Several candidates, or a sheet or part no candidate is known to carry, stay
 * with the list.
 */
export const decisionMatchToOpen = <THit>(
  resolution: DecisionIdentityResolution<THit>,
):
  | { readonly decision: THit; readonly fileMayHoldOthers: boolean }
  | undefined => {
  switch (resolution.status) {
    case "unique":
      // The only decision of the kind named still sits in a file of others.
      return {
        decision: resolution.decision,
        fileMayHoldOthers: resolution.basis === "kind",
      };
    case "incomplete_identifier":
      return { decision: resolution.decision, fileMayHoldOthers: true };
    case "ambiguous":
      return undefined;
    case "none":
      return undefined;
    // Only another kind than the one named (an Advocate General's opinion
    // under a bare number) stays with the list, where the reader sees it.
    case "other_kind_held":
      return undefined;
    default: {
      resolution satisfies never;
      return panic(`Unhandled decision resolution: ${String(resolution)}`);
    }
  }
};

/** Shared citation lookup for the legal database and global search. */
export const readDecisionMatch = async ({
  excerpt,
  queryClient,
  search,
}: Pick<OpenDecisionMatchOptions, "excerpt" | "queryClient" | "search">) => {
  const jurisdiction = caseLawCountryScope(search.country);
  const intent = readDecisionIntent(search.q, { jurisdiction });
  if (intent.type !== "identifier") {
    return null;
  }

  const firstPage = await ensureRouteQueryData(
    queryClient,
    decisionsPageOptions({
      filters: createDecisionFiltersFromSearch(
        { ...search, q: searchTextOfDecisionQuery(intent) },
        { excerpt },
      ),
      page: 1,
    }),
  );
  // Only a result set the page has seen whole can prove the match is the only
  // one: with more pages unseen, or a scan that stopped on a budget, another
  // court's decision under the same docket may still be coming, so the list
  // stays and the reader picks.
  if (firstPage.end !== SEARCH_PAGE_END.COMPLETE) {
    return null;
  }

  return resolveDecisionIdentity(
    intent,
    firstPage.decisions.map((decision) => ({
      ...decision,
      identifiers: "identifiers" in decision ? decision.identifiers : undefined,
    })),
  );
};

/**
 * Open the decision the entry names, when one answers to it. Several (the
 * decisions of one file, the same docket at several courts, or a sheet no
 * decision is known to carry) are left to the reader to choose between, so
 * the caller falls back to its list; the return value says which happened.
 */
export const openDecisionMatch = async ({
  excerpt,
  navigate,
  queryClient,
  search,
  readingLanguages,
}: OpenDecisionMatchOptions): Promise<boolean> => {
  const resolution = await readDecisionMatch({ excerpt, queryClient, search });
  const match =
    resolution === null ? undefined : decisionMatchToOpen(resolution);
  if (match === undefined) {
    return false;
  }
  const only = match.decision;
  const decisionSearch = match.fileMayHoldOthers
    ? { match: PUBLIC_DECISION_MATCH.FILE_INCOMPLETE }
    : {};

  const params = createCaseLawDecisionRouteParams(
    preferredDecisionTarget(only, { readingLanguages }),
  );

  await (params.language === undefined
    ? navigate({
        params: {
          country: params.country,
          court: params.court,
          slug: params.slug,
        },
        search: decisionSearch,
        to: "/law/$country/cases/$court/$slug",
      })
    : navigate({
        params: {
          country: params.country,
          court: params.court,
          language: params.language,
          slug: params.slug,
        },
        search: decisionSearch,
        to: "/law/$country/cases/$court/$language/$slug",
      }));

  return true;
};
