import type { QueryClient } from "@tanstack/react-query";
import { notFound, redirect } from "@tanstack/react-router";
import { panic } from "better-result";
import * as v from "valibot";

import {
  CASE_LAW_DECISION_PATH_MATCH,
  type CaseLawDecisionPathMatch,
  type CaseLawDecisionRouteParams,
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
  extractCaseLawDecisionIdFromIdRouteParam,
  isCaseLawDecisionSlug,
  matchCaseLawDecisionPath,
  normalizeCaseLawLanguageSegment,
} from "@stll/api-contract/case-law-decision-route";
import { decisionHasNoDocument } from "@stll/decision-reader/decision-body-state.logic";

import {
  isPublicCaseLawPageCountry,
  publicCaseLawPageCountryFromParam,
} from "@/features/case-law/case-law-jurisdiction";
import type {
  PublicCaseLawDecision,
  PublicCaseLawDecisionHeader,
} from "@/features/case-law/public-decision";
import { PUBLIC_DECISION_MATCH } from "@/features/case-law/public-decision-match";
import {
  decisionCitationsInfiniteOptions,
  decisionCitationSummaryOptions,
  decisionInTextCitationsInfiniteOptions,
} from "@/features/case-law/queries/citations";
import { decisionPageOptions } from "@/features/case-law/queries/decisions";
import type { DecisionPageSource } from "@/features/case-law/queries/decisions";
import {
  decisionProvisionsForLinkingOptions,
  decisionProvisionsInfiniteOptions,
} from "@/features/case-law/queries/provisions";
import { getAnalytics } from "@/lib/analytics/provider";
import { createCaseLawLanguageAlternateLinks } from "@/lib/case-law-language-alternates";
import { detached } from "@/lib/detached";
import { pageTitleLiteral } from "@/lib/page-title";
import { isPublicLawMissError } from "@/lib/public-law-api";
import {
  createCaseLawDecisionJsonLd,
  createPublicLawCanonicalUrl,
  createPublicLawHead,
} from "@/lib/public-law-seo";
import {
  ensureRouteQueryData,
  prefetchNonCriticalInfiniteQuery,
  prefetchNonCriticalQuery,
  routeQueryOptions,
} from "@/lib/react-query";
import type { SafeId } from "@/lib/safe-id";
import { toSafeId } from "@/lib/safe-id";
import { routeSearchSchema } from "@/route-search-params";

const optionalPublicDecisionSearchQuerySchema = v.optional(
  v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(512),
    v.transform((value) => (value.length > 0 ? value : undefined)),
  ),
);

export const publicDecisionSearchSchema = routeSearchSchema({
  caseFileCursor: v.optional(v.string()),
  // A stale or hand-edited value drops the note rather than failing the page.
  match: v.fallback(
    v.optional(v.picklist(Object.values(PUBLIC_DECISION_MATCH))),
    undefined,
  ),
  q: optionalPublicDecisionSearchQuerySchema,
});

export type PublicDecisionSearch = v.InferOutput<
  typeof publicDecisionSearchSchema
>;

/**
 * Whether the decision page should note that its case file may hold others.
 * Takes any route's search, so the viewer can read it from the location.
 */
export const fileMayHoldOthersOf = (search: {
  readonly match?: unknown;
}): boolean => search.match === PUBLIC_DECISION_MATCH.FILE_INCOMPLETE;

export type PublicDecisionRouteParams = CaseLawDecisionRouteParams;

type PublicDecisionRouteLoaderOptions = {
  /**
   * The block the URL names, without its leading `#`, as the loader's
   * `location` reports it. Canonicalisation must carry it: the fragment is the
   * passage the reader came for, and an id-form or cross-language link that
   * dropped it would land them at the top of the decision instead.
   */
  hash: string;
  params: PublicDecisionRouteParams;
  queryClient: QueryClient;
  search: PublicDecisionSearch;
  /**
   * Whether to start the secondary reads (provisions, citations) alongside
   * the decision. Defaults to browser loads only, see `primeDecisionProvisions`.
   */
  warmSecondaryReads?: boolean;
};

type PublicDecisionHeadOptions = {
  decision: PublicCaseLawDecisionHeader;
  params: PublicDecisionRouteParams;
};

export type {
  PublicCaseLawDecision,
  PublicCaseLawDecisionHeader,
} from "@/features/case-law/public-decision";

/**
 * What a decision page renders. The decision's document is not part of it:
 * loader data is serialized into the page beside the query cache, and the
 * document is the one part of a decision that grows with it. `document`
 * names the cache entry the page reads it from (`usePublicDecisionPage`).
 */
export type PublicDecisionRouteData = {
  decision: PublicCaseLawDecisionHeader;
  document: DecisionPageSource;
};

// The document stays in the query cache the loader filled, which is the one
// copy a server render dehydrates.
const decisionHeader = ({
  documentAst: _documentAst,
  documentWindow: _documentWindow,
  fulltext: _fulltext,
  ...header
}: PublicCaseLawDecision): PublicCaseLawDecisionHeader => header;

type PublicLawAlternateLink = {
  href: string;
  hreflang: string;
};

/**
 * A path the pre-transliteration slug fold published moves permanently: its
 * canonical form is fixed. Every other non-canonical path keeps the router's
 * temporary redirect, because what it resolves to can still change (a stored
 * slug assigned later, a second language version published).
 */
const CANONICAL_REDIRECT_STATUS = {
  [CASE_LAW_DECISION_PATH_MATCH.LEGACY_FOLD]: 308,
  [CASE_LAW_DECISION_PATH_MATCH.OTHER]: 307,
} as const satisfies Record<
  Exclude<
    CaseLawDecisionPathMatch["type"],
    typeof CASE_LAW_DECISION_PATH_MATCH.CANONICAL
  >,
  number
>;

type CanonicalRedirectStatus =
  (typeof CANONICAL_REDIRECT_STATUS)[keyof typeof CANONICAL_REDIRECT_STATUS];

type RedirectToCanonicalDecisionPathOptions = {
  canonicalParams: CaseLawDecisionRouteParams;
  hash: string;
  search: PublicDecisionSearch;
  statusCode: CanonicalRedirectStatus;
};

export const extractId = (param: string): SafeId<"caseLawDecision"> =>
  toSafeId<"caseLawDecision">(param);

/**
 * Warm the decision's provision references and citation graph alongside
 * the decision itself.
 *
 * The panels that read them are secondary to the text, so none of this
 * blocks the route: it starts during navigation and each panel takes
 * whatever is warm by the time it renders.
 *
 * A server render skips it. Its panels read these queries without suspending,
 * so the document never waits for them, and the render teardown cancels
 * whatever is still in flight. Every server render's API reads also share one
 * upstream request budget: under a crawl, six extra reads per page spent that
 * budget until the decision read itself was refused and the page failed. The
 * browser reads the panels' data after hydration instead.
 */
const primeDecisionProvisions = (
  queryClient: QueryClient,
  decisionId: string,
): void => {
  const captureError = (error: unknown) => {
    getAnalytics().captureError(error, {
      fingerprintKey: "primeDecisionProvisions:failure",
      scope: { type: "handler", handlerId: "primeDecisionProvisions:failure" },
    });
  };
  detached(
    prefetchNonCriticalInfiniteQuery(
      queryClient,
      routeQueryOptions(decisionProvisionsInfiniteOptions(decisionId)),
      captureError,
    ),
    "case-law.provisions-prefetch",
  );
  detached(
    prefetchNonCriticalQuery(
      queryClient,
      routeQueryOptions(decisionProvisionsForLinkingOptions(decisionId)),
      captureError,
    ),
    "case-law.provision-links-prefetch",
  );
  detached(
    prefetchNonCriticalQuery(
      queryClient,
      routeQueryOptions(decisionCitationSummaryOptions(decisionId)),
      captureError,
    ),
    "case-law.citation-summary-prefetch",
  );
  detached(
    prefetchNonCriticalInfiniteQuery(
      queryClient,
      routeQueryOptions(
        decisionCitationsInfiniteOptions(decisionId, "incoming"),
      ),
      captureError,
    ),
    "case-law.citations-incoming-prefetch",
  );
  detached(
    prefetchNonCriticalInfiniteQuery(
      queryClient,
      routeQueryOptions(
        decisionCitationsInfiniteOptions(decisionId, "outgoing"),
      ),
      captureError,
    ),
    "case-law.citations-outgoing-prefetch",
  );
  detached(
    prefetchNonCriticalInfiniteQuery(
      queryClient,
      routeQueryOptions(decisionInTextCitationsInfiniteOptions(decisionId)),
      captureError,
    ),
    "case-law.citations-in-text-prefetch",
  );
};

const buildDescription = (decision: {
  caseNumber: string;
  court: string;
  country: string;
  decisionDate: string | null;
}) =>
  [decision.caseNumber, decision.court, decision.decisionDate, decision.country]
    .filter(Boolean)
    .join(", ");

// The entry screen, not the results screen: a dead decision link leaves the
// reader with nothing to show results for, so they land where a new entry
// starts and the miss is named there.
const redirectToMissingDecision = (): never => {
  throw redirect({
    to: "/law",
    search: { notFound: true },
    replace: true,
  });
};

const ensurePublicDecision = async <T>(load: () => Promise<T>): Promise<T> => {
  try {
    return await load();
  } catch (error) {
    if (isPublicLawMissError(error)) {
      return redirectToMissingDecision();
    }
    throw error;
  }
};

const launchReadinessNotFound = (): never => {
  notFound({ throw: true });
  return panic("TanStack Router did not throw a not-found response.");
};

const ensureRouteCountryDecision = <T extends { country: string }>(
  decision: T,
  routeCountry: string,
): T => {
  if (
    !isPublicCaseLawPageCountry(decision.country) ||
    decision.country !== routeCountry
  ) {
    return launchReadinessNotFound();
  }
  return decision;
};

type CanonicalDecisionHashOptions = {
  decision: PublicCaseLawDecision;
  /** The fragment the requested URL carried, without its `#`. */
  hash: string;
  queryClient: QueryClient;
  caseFileCursor: string | undefined;
};

/** The fragment a canonical redirect carries; see `anchorAfterResolution`. */
const canonicalDecisionHash = async ({
  decision,
  hash,
  queryClient,
  caseFileCursor,
}: CanonicalDecisionHashOptions): Promise<string> => {
  if (hash.startsWith("par=")) {
    return hash;
  }
  // Loaded on redirect only: the document parser and the whole read stay
  // out of the chunks every page preloads.
  const [{ anchorAfterResolution }, { redirectDocumentAst }] =
    await Promise.all([
      import("@/features/case-law/decision-resolution.logic"),
      import("@/features/case-law/decision-redirect-document"),
    ]);
  return (
    anchorAfterResolution({
      resolution: decision.resolution,
      documentAst: await redirectDocumentAst({
        queryClient,
        decision,
        caseFileCursor,
      }),
      anchorId: hash === "" ? undefined : hash,
    }) ?? ""
  );
};

const redirectToCanonicalDecisionPath = ({
  canonicalParams,
  hash,
  search,
  statusCode,
}: RedirectToCanonicalDecisionPathOptions) => {
  const redirectSearch: PublicDecisionSearch = {
    ...(search.match === undefined ? {} : { match: search.match }),
    ...(search.q === undefined ? {} : { q: search.q }),
  };
  // Omitted rather than passed empty, so a decision opened at no passage keeps
  // a bare canonical URL instead of gaining a trailing `#`.
  const redirectHash = hash === "" ? {} : { hash };

  if (canonicalParams.language) {
    throw redirect({
      to: "/law/$country/cases/$court/$language/$slug",
      params: {
        country: canonicalParams.country,
        court: canonicalParams.court,
        language: canonicalParams.language,
        slug: canonicalParams.slug,
      },
      replace: true,
      search: redirectSearch,
      statusCode,
      ...redirectHash,
    });
  }

  throw redirect({
    to: "/law/$country/cases/$court/$slug",
    params: {
      country: canonicalParams.country,
      court: canonicalParams.court,
      slug: canonicalParams.slug,
    },
    replace: true,
    search: redirectSearch,
    statusCode,
    ...redirectHash,
  });
};

type CanonicalizeDecisionPathOptions = {
  decision: PublicCaseLawDecision;
  hash: string;
  params: PublicDecisionRouteParams;
  queryClient: QueryClient;
  search: PublicDecisionSearch;
};

/**
 * Redirect to the decision's canonical path unless the request is already on
 * it. A decision with a stored slug canonicalises to it; without one the id
 * form is canonical.
 */
const canonicalizeDecisionPath = async ({
  decision,
  hash,
  params,
  queryClient,
  search,
}: CanonicalizeDecisionPathOptions) => {
  const match = matchCaseLawDecisionPath({
    decision: {
      caseNumber: decision.caseNumber,
      country: decision.country,
      court: decision.court,
      decisionId: decision.id,
      language: decision.language,
      languageAlternates: decision.languageAlternates,
      slug: decision.slug,
    },
    requested: params,
  });
  switch (match.type) {
    case CASE_LAW_DECISION_PATH_MATCH.CANONICAL:
      return;
    case CASE_LAW_DECISION_PATH_MATCH.LEGACY_FOLD:
    case CASE_LAW_DECISION_PATH_MATCH.OTHER:
      redirectToCanonicalDecisionPath({
        canonicalParams: match.canonical,
        hash: await canonicalDecisionHash({
          decision,
          hash,
          queryClient,
          caseFileCursor: search.caseFileCursor,
        }),
        search,
        statusCode: CANONICAL_REDIRECT_STATUS[match.type],
      });
      return;
    default: {
      match satisfies never;
      panic(`Unhandled decision path match: ${String(match)}`);
    }
  }
};

const createDecisionAlternateLinks = (
  decision: PublicCaseLawDecisionHeader,
): PublicLawAlternateLink[] =>
  createCaseLawLanguageAlternateLinks({
    alternates: decision.languageAlternates.filter(
      (alternate) => alternate.hasDocument,
    ),
    createHref: (alternate) => {
      const params = createCaseLawDecisionRouteParams({
        caseNumber: alternate.caseNumber,
        country: alternate.country,
        court: alternate.court,
        decisionId: alternate.id,
        language: alternate.language,
        languageAlternates: decision.languageAlternates,
        slug: alternate.slug,
      });

      return createPublicLawCanonicalUrl(createCaseLawDecisionPath(params));
    },
  });

export const loadPublicCaseLawDecisionRoute = async ({
  hash,
  params,
  queryClient,
  search,
  warmSecondaryReads = !import.meta.env.SSR,
}: PublicDecisionRouteLoaderOptions): Promise<PublicDecisionRouteData> => {
  const routeCountry = publicCaseLawPageCountryFromParam(params.country);
  if (routeCountry === null) {
    return launchReadinessNotFound();
  }
  const routeDecisionId = extractCaseLawDecisionIdFromIdRouteParam(params.slug);
  if (routeDecisionId) {
    const document: DecisionPageSource = {
      kind: "id",
      decisionId: extractId(routeDecisionId),
      caseFileCursor: search.caseFileCursor,
    };
    const decision = ensureRouteCountryDecision(
      await ensurePublicDecision(
        async () =>
          await ensureRouteQueryData(
            queryClient,
            decisionPageOptions(document),
          ),
      ),
      routeCountry,
    );
    await canonicalizeDecisionPath({
      decision,
      hash,
      params,
      queryClient,
      search,
    });

    if (warmSecondaryReads) {
      primeDecisionProvisions(queryClient, decision.id);
    }

    return { decision: decisionHeader(decision), document };
  }

  // A segment outside the minted slug shape names no decision.
  if (!isCaseLawDecisionSlug(params.slug)) {
    return redirectToMissingDecision();
  }

  const normalizedRouteLanguage = normalizeCaseLawLanguageSegment(
    params.language,
  );
  const document: DecisionPageSource = {
    kind: "slug",
    key:
      params.language === undefined || normalizedRouteLanguage === null
        ? {
            country: routeCountry,
            slug: params.slug,
            caseFileCursor: search.caseFileCursor,
          }
        : {
            country: routeCountry,
            caseFileCursor: search.caseFileCursor,
            language: normalizedRouteLanguage,
            slug: params.slug,
          },
  };
  const decision = ensureRouteCountryDecision(
    await ensurePublicDecision(
      async () =>
        await ensureRouteQueryData(queryClient, decisionPageOptions(document)),
    ),
    routeCountry,
  );
  await canonicalizeDecisionPath({
    decision,
    hash,
    params,
    queryClient,
    search,
  });

  if (warmSecondaryReads) {
    primeDecisionProvisions(queryClient, decision.id);
  }

  return { decision: decisionHeader(decision), document };
};

export const createPublicCaseLawDecisionHead = async ({
  decision,
  params,
}: PublicDecisionHeadOptions) => {
  const path = createCaseLawDecisionPath(params);
  const canonicalUrl = createPublicLawCanonicalUrl(path);

  return createPublicLawHead({
    indexing: decisionHasNoDocument(decision) ? "noindex" : "default",
    alternateLinks: createDecisionAlternateLinks(decision),
    description: buildDescription(decision),
    jsonLd: await createCaseLawDecisionJsonLd({
      canonicalUrl,
      caseNumber: decision.caseNumber,
      country: decision.country,
      court: decision.court,
      decisionDate: decision.decisionDate,
      decisionType: decision.decisionType,
      ecli: decision.ecli,
      language: decision.language,
      sourceName: decision.source.name,
      sourceUrl: decision.sourceUrl,
      updatedAt: decision.updatedAt,
    }),
    path,
    title: pageTitleLiteral(decision.caseNumber),
    type: "article",
  });
};
