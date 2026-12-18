import { panic, Result } from "better-result";
import * as v from "valibot";

import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";

import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import {
  searchLegislationBodySchema,
  searchLegislationResponseSchema,
} from "@/api/handlers/legislation/search-schema";
import { status } from "@/api/http/status";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
} from "@/api/lib/api-handlers";
import { paginationLimitSchema } from "@/api/lib/custom-schema";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";

/**
 * The search arrives as a body: its corpus cursor alone may run to
 * `CORPUS_SEARCH_CURSOR_WITH_PHASE_MAX_LENGTH` characters and its text to the
 * shared search bound, more than a query string carries through the edge.
 */
const publicStatuteSearchBodySchema = v.strictObject({
  ...v.omit(searchLegislationBodySchema, ["jurisdiction", "limit"]).entries,
  country: tPublicLawCountry,
  limit: v.optional(
    paginationLimitSchema(LIMITS.publicStatuteSearchPageSizeMax),
  ),
});

/** The public HTTP boundary delegates retrieval to the shared corpus operation. */
export const createPublicStatuteSearch = (search = searchLegislationHandler) =>
  createSafeBoundedPublicHandler(
    {
      effect: "unverified",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "public_indexing" },
      cache: { kind: "none" },
      aggregateMutation: {
        type: "independent",
        reason: "Searches the public statute corpus; writes nothing.",
      },
      body: publicStatuteSearchBodySchema,
      response: searchLegislationResponseSchema,
    },
    async function* ({ body: { country, ...query }, request }) {
      const countryRead = readPublicLawCountry(country, {
        domain: "legislation",
        admitted: PUBLIC_LEGISLATION_COUNTRIES,
        surface: "search",
      });
      const response = yield* Result.await(
        Result.tryPromise(async () => {
          switch (countryRead.kind) {
            case "unavailable":
              return countryRead.answer;
            case "unreadable":
              return status(400, { message: countryRead.message });
            case "read":
              return await search(
                {
                  ...query,
                  jurisdiction: countryRead.country,
                  limit: query.limit ?? LIMITS.publicStatuteSearchPageSizeMax,
                },
                legislationPublicReadDb,
                "unobserved",
                { signal: request.signal },
              );
            default:
              countryRead satisfies never;
              return panic("Unhandled public statute country state");
          }
        }),
      );
      return Result.ok(response);
    },
  );

export default createPublicStatuteSearch();
