import { Result, TaggedError } from "better-result";

import {
  missingBrowserFeatures,
  type RequiredBrowserFeature,
} from "@/lib/browser-support/required-browser-features";

/**
 * The browser lacks an API a gated feature needs, so its code was not
 * loaded. An expected answer, not a failure: the feature says what to do in
 * place and reports nothing.
 */
export class BrowserFeatureUnsupportedError extends TaggedError(
  "BrowserFeatureUnsupportedError",
)<{ message: string; missing: readonly string[] }> {}

/**
 * The one way to load code that needs APIs newer than the browser floor:
 * it checks `features` and returns BrowserFeatureUnsupportedError as an
 * error result, loading nothing, in a browser without one of them. Every module that loads
 * such code through `loader` is registered in GATED_FEATURE_LOADERS
 * (scripts/web-browser-api-check.ts), which fails a build whose above-floor
 * code is reachable any other way.
 */
export const loadGatedFeature = async <T>(
  features: readonly RequiredBrowserFeature[],
  loader: () => Promise<T>,
): Promise<Result<T, BrowserFeatureUnsupportedError>> => {
  const missing = missingBrowserFeatures(features);
  if (missing.length > 0) {
    return Result.err(
      new BrowserFeatureUnsupportedError({
        message: `This browser lacks ${missing.join(", ")}`,
        missing,
      }),
    );
  }
  return Result.ok(await loader());
};
