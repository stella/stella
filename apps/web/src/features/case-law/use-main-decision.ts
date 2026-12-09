import { useMatch } from "@tanstack/react-router";

import type { PublicCaseLawDecisionHeader } from "@/features/case-law/public-decision";

/**
 * The decision the main view currently renders, when the active route
 * is one of the public decision pages; `undefined` everywhere else. The
 * route's loader carries the decision without its document, which the page
 * reads from the query cache.
 */
export const useMainCaseLawDecision = ():
  PublicCaseLawDecisionHeader | undefined => {
  const canonicalMatch = useMatch({
    from: "/law/$country/cases/$court/$slug",
    shouldThrow: false,
  });
  const languageVariantMatch = useMatch({
    from: "/law/$country/cases/$court/$language/$slug",
    shouldThrow: false,
  });
  return (canonicalMatch?.loaderData ?? languageVariantMatch?.loaderData)
    ?.decision;
};
