import { Result } from "better-result";
import * as v from "valibot";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import {
  PUBLIC_CASE_LAW_COUNTRIES,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";

import {
  allCoverageCourts,
  largestCoverageCourts,
  readCaseLawCoverageHandler,
  sourceHealthForV2,
} from "@/api/handlers/case-law/decisions/coverage";
import { coverageResponseSchema } from "@/api/handlers/case-law/public-response-schemas";
import { status } from "@/api/http/status";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { sourceHealthQuery } from "@/api/lib/case-law/coverage-verdict-contract";
import {
  readPublicLawCountry,
  tPublicLawCountry,
  withPublicCountryUnavailable,
} from "@/api/lib/legal-search/public-law-country";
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
  query: v.object({
    sourceHealth: sourceHealthQuery,
    country: v.optional(tPublicLawCountry),
  }),
  response: withPublicCountryUnavailable(
    safePublicHandlerResponseSchemasWithStatusText(coverageAnswerSchema),
  ),
  // Not a capability: it opts into shared response caching,
  // and is gated by the public-law route hook, none of which the generic
  // invoke path can honor.
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "public_indexing" },
} satisfies PublicHandlerConfig;

type CoverageSource = Exclude<
  Awaited<ReturnType<typeof readCaseLawCoverageHandler>>,
  { message: string }
>["countries"][number]["sources"][number];

export const coverageForQuery = (
  response: Awaited<ReturnType<typeof readCaseLawCoverageHandler>>,
  query: {
    sourceHealth?: v.InferOutput<typeof sourceHealthQuery>;
    country?: CaseLawJurisdiction | undefined;
  },
) => {
  if ("message" in response) {
    return response;
  }
  const generatedAt = new Date(response.generatedAt);
  const countries = response.countries.map((entry) => ({
    ...entry,
    sources: entry.sources.map((source): CoverageSource => {
      const health =
        query.sourceHealth !== undefined
          ? source.health
          : sourceHealthForV2(source.health, generatedAt);
      const {
        courtNotStatedDecisions: _notStated,
        courtsOmitted: _omitted,
        ...rest
      } = source;
      return {
        ...rest,
        health,
        ...(entry.country === query.country
          ? allCoverageCourts(entry.country, source)
          : { courts: largestCoverageCourts(source) }),
      };
    }),
  }));
  return query.sourceHealth !== undefined
    ? { ...response, countries, sourceHealth: query.sourceHealth }
    : { ...response, countries };
};

/** The corpus's own coverage, every country in one answer. */
const readCaseLawCoverage = createSafeBoundedPublicHandler(
  config,
  async function* ({ set, query }) {
    const response = yield* Result.await(
      Result.tryPromise(async () => {
        let country: CaseLawJurisdiction | undefined;
        if (query.country !== undefined) {
          const countryRead = readPublicLawCountry(query.country, {
            domain: "caseLaw",
            admitted: PUBLIC_CASE_LAW_COUNTRIES,
            surface: "search",
          });
          if (countryRead.kind === "unavailable") {
            return countryRead.answer;
          }
          if (countryRead.kind === "unreadable") {
            return status(400, { message: countryRead.message });
          }
          const publicCountry = publicCaseLawCountry(countryRead.country);
          if (publicCountry === null) {
            return status(404, { message: "Not Found" });
          }
          country = publicCountry;
        }

        const coverage = await readCaseLawCoverageHandler(caseLawPublicReadDb);
        if ("message" in coverage) {
          // A degraded answer is never cached publicly.
          set.privateOnly = true;
        }

        const answer = coverageForQuery(coverage, {
          sourceHealth: query.sourceHealth,
          country,
        });
        return projectResponseText(answer, coverageAnswerSchema);
      }),
    );
    return Result.ok(response);
  },
);

export default readCaseLawCoverage;
