import { Result, UnhandledException } from "better-result";

import { readQueryResult } from "@/lib/errors/query-result";
import { isSearchUnavailableError } from "@/lib/public-law-api";

/**
 * The search helpers, fetched when a route hook first needs them rather than
 * with the route: the docket grammars they parse a query with then stay out
 * of the chunks every page preloads. The page component imports them
 * directly, since it already loads on demand.
 */
export const loadDecisionSearch = async () =>
  await import("@/features/case-law/open-decision-match");

/**
 * A results read, answering null when the search backend could not be
 * reached. Every other failure is propagated untouched, so the route's error
 * boundary still owns it and still reads the status off the original error;
 * `Result#unwrap` would hand it on wrapped in a `Panic` instead.
 */
export const resultsOrOutage = async <TRead>(
  read: Promise<TRead>,
): Promise<TRead | null> => {
  const result = await Result.tryPromise({
    try: async () => await read,
    // A rejection that is not an `Error` carries no status to classify and no
    // stack to report, so it is named before it travels any further.
    catch: (cause): Error =>
      cause instanceof Error ? cause : new UnhandledException({ cause }),
  });
  return Result.isError(result) && isSearchUnavailableError(result.error)
    ? null
    : readQueryResult(result);
};
