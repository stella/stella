import { Result } from "better-result";
import * as v from "valibot";

import { askSentence, normalizeCountry } from "@stll/agent-input";
import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
  isCaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";

import {
  bucketCoverageCourts,
  partitionCoverageSourceCourts,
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
import { tPublicLawCountry } from "@/api/lib/legal-search/public-law-country";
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
  response:
    safePublicHandlerResponseSchemasWithStatusText(coverageAnswerSchema),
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
      const partitioned = partitionCoverageSourceCourts(entry.country, source);
      if (entry.country === query.country) {
        return {
          ...source,
          health,
          courts: partitioned.courts,
          courtNotStatedDecisions: partitioned.courtNotStatedDecisions,
          ...(partitioned.courtsOmitted === undefined
            ? {}
            : { courtsOmitted: partitioned.courtsOmitted }),
        };
      }
      const {
        courtNotStatedDecisions: _notStated,
        courtsOmitted: _omitted,
        ...baseSource
      } = source;
      return {
        ...baseSource,
        health,
        courts: bucketCoverageCourts(
          partitioned.courts,
          partitioned.courtNotStatedDecisions,
          partitioned.courtsOmitted,
        ),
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
          const normalized = normalizeCountry(query.country, {
            spelling: "alpha-3",
            admitted: CASE_LAW_JURISDICTIONS,
          });
          if (!normalized.ok) {
            return status(400, {
              message: `${askSentence(normalized)} ${normalized.hint}`,
            });
          }
          if (!isCaseLawJurisdiction(normalized.value.alpha3)) {
            return status(404, { message: "Not Found" });
          }
          country = normalized.value.alpha3;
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
