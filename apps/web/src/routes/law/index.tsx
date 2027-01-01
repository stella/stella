import type { QueryClient } from "@tanstack/react-query";
import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { panic } from "better-result";
import type * as v from "valibot";

import {
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";

import { DOCUMENT_ANSWER } from "@/document-answer";
import type { StatesDocumentAnswer } from "@/document-answer";
import { publicCaseLawHubPathFor } from "@/features/case-law/browse-hub-path";
import {
  publicCaseLawCountryFromParam,
  toCaseLawCountryParam,
} from "@/features/case-law/case-law-jurisdiction";
import {
  caseLawCorpusStatusOptions,
  latestDecisionsOptions,
} from "@/features/case-law/queries/decisions";
import {
  type LawHistoryCountry,
  prefetchLawHistory,
} from "@/features/law-search-history/law-search-history-query";
import { legislationShelfOptions } from "@/features/statutes/queries/statutes";
import { getMessageLocale, getTranslator } from "@/i18n/i18n-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { resolveCaseLawRouteCountry } from "@/lib/case-law-route";
import { pageTitle } from "@/lib/page-title";
import {
  createLegalCollectionJsonLd,
  createPublicLawCanonicalUrl,
  createPublicLawHead,
} from "@/lib/public-law-seo";
import {
  ensureRouteQueryData,
  prefetchRouteQuery,
  settlePageParts,
} from "@/lib/react-query";
import {
  optionalFlagSearchSchema,
  routeSearchSchema,
} from "@/route-search-params";
import { statuteCountryOf } from "@/routes/law/-law-home/jurisdictions.logic";
import { LawHomePage } from "@/routes/law/-law-home/law-home.page";
import { LawHomePending } from "@/routes/law/-law-home/law-home.pending";
import { optionalLawCountrySchema } from "@/routes/law/-search-query.logic";

const searchSchema = routeSearchSchema({
  country: optionalLawCountrySchema,
  /** Set by a decision link that resolved to nothing; shown once, then cleared. */
  notFound: optionalFlagSearchSchema,
});

type LawHomeSearch = v.InferOutput<typeof searchSchema>;

const createLawHomePath = ({ country }: LawHomeSearch): `/law${string}` =>
  country
    ? `/law?country=${encodeURIComponent(country.toLowerCase())}`
    : "/law";

type ReaderPartsInput = {
  country: LawHistoryCountry;
  queryClient: QueryClient;
};

const reportPrefetchError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey: "law.index.loader:prefetch-failure",
    scope: { type: "request", method: "GET", routeTemplate: "/law/" },
  });
};

/**
 * What the reader searched and how fresh the corpus is arrive with the page,
 * not into it. The server's paint knows no reader and waits for neither.
 */
const settleReaderParts = createIsomorphicFn()
  .server(async (_: ReaderPartsInput): Promise<void> => {
    await Promise.resolve();
  })
  .client(async ({ country, queryClient }: ReaderPartsInput): Promise<void> => {
    await settlePageParts(
      async () =>
        await Promise.all([
          prefetchLawHistory({
            country,
            onError: reportPrefetchError,
            queryClient,
          }),
          prefetchRouteQuery(
            queryClient,
            caseLawCorpusStatusOptions(country),
            reportPrefetchError,
          ),
        ]),
      reportPrefetchError,
    );
  });

export const Route = createFileRoute("/law/")({
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => search,
  // A first visit starts in the jurisdiction the UI language points at, and
  // the URL says so, so the page and its columns agree on the scope. Other
  // locales use the generated list's first country. Server-side, because /law
  // is a public SSR path: the throw becomes a real HTTP redirect rather than a
  // client-only navigation that would serve crawlers an empty shell.
  beforeLoad: ({ search }) => {
    const country = resolveCaseLawRouteCountry({
      country: search.country,
      locale: getMessageLocale(),
    });
    if (country === null) {
      notFound({ throw: true });
      return;
    }
    const countryParam = toCaseLawCountryParam(country);
    if (search.country === countryParam) {
      return;
    }
    throw redirect({
      to: "/law",
      search: { ...search, country: countryParam },
      replace: true,
    });
  },
  loader: async ({ context: { queryClient }, deps }) => {
    const scope =
      publicCaseLawCountryFromParam(deps.country) ??
      panic("The law route loaded without a launch-ready country.");
    const statuteCountry = statuteCountryOf(scope);
    const [latest, shelf] = await Promise.all([
      ensureRouteQueryData(queryClient, latestDecisionsOptions(scope)),
      statuteCountry === null
        ? Promise.resolve(null)
        : ensureRouteQueryData(queryClient, legislationShelfOptions(scope)),
      settleReaderParts({ country: scope, queryClient }),
    ]);

    return {
      decisions: latest.courts.flatMap((group) => group.decisions),
      // The decisions answer no court both when there is none and when they
      // could not be read, so a page without one is never stored.
      documentAnswer:
        latest.courts.length === 0 || shelf?.unavailableReason !== undefined
          ? DOCUMENT_ANSWER.degraded
          : DOCUMENT_ANSWER.complete,
    } satisfies StatesDocumentAnswer & Record<string, unknown>;
  },
  head: ({ loaderData, match }) => {
    const t = getTranslator();
    const title = pageTitle("common.legalDatabase");
    const description = t("caseLaw.seo.homeDescription");
    const path = createLawHomePath(match.search);

    return createPublicLawHead({
      canonicalPath: publicCaseLawHubPathFor(match.search.country),
      description,
      jsonLd: createLegalCollectionJsonLd({
        t,
        canonicalUrl: createPublicLawCanonicalUrl(path),
        description,
        kind: "caseLaw",
        items: loaderData
          ? loaderData.decisions.map((decision) => ({
              name: decision.caseNumber,
              url: createPublicLawCanonicalUrl(
                createCaseLawDecisionPath(
                  createCaseLawDecisionRouteParams({
                    caseNumber: decision.caseNumber,
                    country: decision.country,
                    court: decision.court,
                    decisionId: decision.id,
                    language: decision.language,
                    languageAlternates: decision.languageAlternates,
                    slug: decision.slug,
                  }),
                ),
              ),
            }))
          : [],
        name: title,
      }),
      path,
      title,
      type: "website",
    });
  },
  component: LawHomePage,
  pendingComponent: LawHomePending,
});
