import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { publicCountriesFor } from "@stll/api-contract/public-country-capability";

import { LIMITS } from "@/api/lib/limits";

import {
  countryInputSchema,
  countryNormalization,
  nullAsAbsent,
} from "./input-schemas";

const citationText = v.pipe(
  v.string(),
  v.nonEmpty(),
  v.maxLength(LIMITS.caseLawIdentifierMaxLength),
);
const lawCountrySchema = countryInputSchema(
  "Country of the cited law; alpha-2, alpha-3 or country name. Unrecognized or unsupported countries return country_unavailable.",
);
const decisionCountrySchema = countryInputSchema(
  "Court country: alpha-2/alpha-3/name. Unknown or unsupported: country_unavailable.",
);
export const resolveDecisionArgsSchema = nullAsAbsent(
  v.strictObject({
    country: decisionCountrySchema,
    identifier: v.pipe(
      citationText,
      v.description(
        "Docket (sheet if known) or ECLI; CZ/SK court name/alias constrains it. For descriptions: search_case_law.",
      ),
    ),
  }),
);
export const resolveLawArgsSchema = nullAsAbsent(
  v.strictObject({
    country: lawCountrySchema,
    source: v.pipe(
      v.variant("type", [
        v.strictObject({
          type: v.pipe(
            v.literal("citation"),
            v.description("Resolve a written citation."),
          ),
          citation: v.pipe(
            citationText,
            v.description(
              "Statute citation as written, e.g. zákon č. 89/2012 Sb.",
            ),
          ),
        }),
        v.strictObject({
          type: v.pipe(
            v.literal("structured"),
            v.description("Resolve a gazette collection, year and act number."),
          ),
          collection: v.pipe(
            citationText,
            v.description("Gazette collection, e.g. sb, Zb. or Z. z."),
          ),
          year: v.pipe(
            citationText,
            v.description("Publication year, e.g. 2012."),
          ),
          number: v.pipe(citationText, v.description("Act number, e.g. 89.")),
        }),
      ]),
      v.description(
        "Choose citation for written text or structured for gazette identity.",
      ),
    ),
    section: v.optional(
      v.pipe(
        citationText,
        v.description(
          "Section or article. Omit for a complete US law citation.",
        ),
      ),
    ),
    as_of: v.optional(
      v.pipe(
        apiDateSchema,
        v.description(
          "Expression date YYYY-MM-DD; omit for the current expression.",
        ),
      ),
    ),
  }),
);

/**
 * Each resolver reads a country itself so an unsupported or unrecognized one
 * still answers `country_unavailable`, while the annotation carries the
 * admitted list from `PUBLIC_COUNTRY_CAPABILITIES` for generated refusals.
 */
export const RESOLVE_DECISION_INPUT_NORMALIZATION = {
  country: {
    ...countryNormalization({
      spelling: "alpha-3",
      admitted: publicCountriesFor("caseLaw", "identity"),
    }),
    invalidValueDisposition: "handler-owned",
  },
} as const;

export const RESOLVE_LAW_INPUT_NORMALIZATION = {
  country: {
    ...countryNormalization({
      spelling: "alpha-3",
      admitted: publicCountriesFor("legislation", "search"),
    }),
    invalidValueDisposition: "handler-owned",
  },
} as const;
