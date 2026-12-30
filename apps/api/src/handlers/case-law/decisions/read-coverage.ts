import { Result } from "better-result";
import * as v from "valibot";

import { readCaseLawCoverageHandler } from "@/api/handlers/case-law/decisions/coverage";
import { coverageResponseSchema } from "@/api/handlers/case-law/public-response-schemas";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  CASE_LAW_COVERAGE_HEALTH,
  sourceHealthQuery,
} from "@/api/lib/case-law/coverage-verdict-contract";
import { projectResponseText } from "@/api/lib/search/project-response-text";
import { boundedString } from "@/api/lib/search/response-text-bounds";

// The coverage page reads "cannot state the figures" as an answer, not a failure.
const coverageAnswerSchema = v.union([
  v.object({
    ...coverageResponseSchema.entries,
    sourceHealth: sourceHealthQuery,
  }),
  v.object({ message: boundedString(2048) }),
]);

const config = {
  effect: "unverified",
  contract: "patch",
  cache: { kind: "public", maxAge: 900, swr: 3600 },
  query: v.object({ sourceHealth: sourceHealthQuery }),
  response:
    safePublicHandlerResponseSchemasWithStatusText(coverageAnswerSchema),
  // Not a capability: it opts into shared response caching,
  // and is gated by the public-law route hook, none of which the generic
  // invoke path can honor.
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "public_indexing" },
} satisfies PublicHandlerConfig;

// The old hero counts every returned row, including those it cannot classify.
// Keep the full set in storage and in responses to schedule-aware readers.
export const coverageForQuery = (
  response: Awaited<ReturnType<typeof readCaseLawCoverageHandler>>,
  query: v.InferOutput<typeof config.query>,
) => {
  if ("message" in response) {
    return response;
  }
  if (query.sourceHealth !== undefined) {
    return { ...response, sourceHealth: query.sourceHealth };
  }
  return {
    ...response,
    countries: response.countries.map((country) => ({
      ...country,
      sources: country.sources.filter(
        ({ health }) => health.state !== CASE_LAW_COVERAGE_HEALTH.ON_REQUEST,
      ),
    })),
  };
};

/** The corpus's own coverage, every country in one answer. */
const readCaseLawCoverage = createSafeBoundedPublicHandler(
  config,
  async function* ({ set, query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () => await readCaseLawCoverageHandler(caseLawPublicReadDb),
      ),
    );
    if ("message" in response) {
      // A degraded answer is never cached publicly.
      set.privateOnly = true;
    }

    const answer = coverageForQuery(response, query);
    return Result.ok(projectResponseText(answer, coverageAnswerSchema));
  },
);

export default readCaseLawCoverage;
