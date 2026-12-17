import * as v from "valibot";

import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import { caseLawCourtYearSchema } from "@stll/api-contract/case-law-court-year";
import { DECISION_TYPE_KINDS } from "@stll/api-contract/case-law-decision-types";
import {
  DECISION_HEADNOTE_KEYWORDS,
  DECISION_TEXT_AVAILABILITY,
  DECISION_TEXT_WITHHELD_REASON,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import { keyedUnion } from "@stll/api-contract/keyed-variant";
import { publicCountryUnavailableSchema } from "@stll/api-contract/public-country-capability";
import {
  CASE_LAW_SEARCH_WARNING_CODES,
  DECISION_SEARCH_MATCHES,
  FACET_COUNT_TYPE,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import type { SearchTotal } from "@stll/api-contract/search";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";

import { AGENT_CASE_LAW_SEARCH_WARNING_CODES } from "../case-law/search-warnings";
import { SEARCH_PAGINATION_OUTCOME_SCHEMA } from "../search/pagination-outcome-projection";
import { CASE_LAW_COURT_PROJECTION } from "./case-law-court-projection";
import {
  passthroughId,
  projectionBranch,
  publicReadRunningFields,
  publicUrl,
} from "./projection-fields";

/**
 * One filter value of the case-law search response, with how many DECISIONS
 * the query still returns under it. `label` carries the display name where the
 * value is an identifier an agent should not show a reader (a source id), and
 * is null where the value already reads as itself.
 */
const caseLawFacetBucketProjection = v.strictObject({
  value: v.string(),
  label: v.nullable(v.string()),
  count: v.number(),
});

/**
 * A source bucket's count is capped, so it says whether it is the exact
 * number, a lower bound, or the index's estimate. Its value is the source's
 * public corpus id, which an agent passes back as `source_id`, never a tenant
 * id, so it is forwarded unchanged like `decisionId`.
 */
const caseLawSourceFacetBucketProjection = v.strictObject({
  ...caseLawFacetBucketProjection.entries,
  value: passthroughId(),
  countType: v.picklist(Object.values(FACET_COUNT_TYPE)),
});

/**
 * Courts grouped by where they sit in their jurisdiction, apex first. The
 * tiers are the ones `court-weights.ts` derives from the seeded rank scale, so
 * an agent narrowing to "the supreme courts" picks a tier rather than guessing
 * which of twenty names outranks which.
 */
const caseLawCourtTierProjection = v.strictObject({
  tierLabel: v.picklist(COURT_TIER_LABELS),
  courts: v.array(caseLawFacetBucketProjection),
});

type CountedSearchTotalType = Extract<
  SearchTotal,
  { readonly count: number }
>["type"];

const countedSearchTotalProjection = (type: CountedSearchTotalType) =>
  v.strictObject({
    type: v.literal(type),
    count: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(Number.MAX_SAFE_INTEGER),
    ),
  });

export const searchTotalProjection = v.variant("type", [
  projectionBranch(countedSearchTotalProjection(SEARCH_TOTAL_TYPE.EXACT)),
  projectionBranch(countedSearchTotalProjection(SEARCH_TOTAL_TYPE.ESTIMATE)),
  projectionBranch(
    v.strictObject({
      type: v.literal(SEARCH_TOTAL_TYPE.NOT_COUNTED),
      // What an uncounted total means, where a caller would read a number.
      note: v.optional(v.string()),
    }),
  ),
]);

// What `caseNumber` is, present only where it is not a docket: a reporter or
// neutral citation, or an authority's reference number.
export const caseNumberTypeProjection = v.optional(
  v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
);

export const DECISION_REFERENCE = v.strictObject({
  caseNumber: v.string(),
  caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
});
export type DecisionReference = v.InferOutput<typeof DECISION_REFERENCE>;
export const projectDecisionReference = ({
  caseNumber,
  caseNumberType,
}: DecisionReference) => ({ caseNumber, caseNumberType });

const caseLawSearchIdentityFields = {
  // The primary link can be absent when neither reader nor publisher is available.
  url: v.nullable(publicUrl()),
  source_url: v.optional(publicUrl()),
  ...DECISION_REFERENCE.entries,
  citationCount: v.number(),
  // `ln(1 + weighted citations)`, the score the ranking blends in.
  citationAuthority: v.number(),
  country: v.string(),
  ...CASE_LAW_COURT_PROJECTION.entries,
  decisionDate: v.nullable(v.string()),
  decisionId: passthroughId(),
  resourceName: passthroughId(),
  decisionType: v.nullable(v.string()),
  decisionTypeKind: v.nullable(v.picklist(DECISION_TYPE_KINDS)),
  ecli: v.nullable(v.string()),
  language: v.string(),
  // Which of the call's `queries` returned this decision, by index,
  // ascending. A decision several phrasings agree on carries several.
  matchedQueries: v.array(v.number()),
  // Passages of the decision that matched, within the scanned window.
  matchingPassages: v.number(),
  textAvailability: v.picklist(Object.values(DECISION_TEXT_AVAILABILITY)),
  // Whether one passage holds every word of the query, or the decision holds
  // only some of them (appended after the others when few held every word).
  match: v.picklist(DECISION_SEARCH_MATCHES),
  // The words of phrasing `query` (a `queries` index) the decision holds
  // anywhere in its text, and those it lacks. Both empty for a decision an
  // identifier named rather than the words.
  terms: v.strictObject({
    query: v.number(),
    matched: v.array(v.string()),
    missing: v.array(v.string()),
  }),
} as const;

/** One decision on a search page, whether its text may be shown or is withheld. */
export const CASE_LAW_SEARCH_RESULT_BRANCHES = {
  shown: projectionBranch(
    v.strictObject({
      ...caseLawSearchIdentityFields,
      snippet: v.nullable(v.string()),
      // Classifications are not headnotes; when included, null means none was stated.
      keywords: v.nullable(
        v.strictObject({
          type: v.literal(DECISION_HEADNOTE_KEYWORDS),
          items: v.array(v.string()),
          omitted: v.number(),
        }),
      ),
      // Publisher prose uses the expanded reading budget (up to 4000 characters).
      headnote: v.nullable(
        v.strictObject({
          type: v.literal(TEXT_FIELD_TYPE.PRESENT),
          text: v.string(),
          truncated: v.boolean(),
        }),
      ),
    }),
  ),
  withheld: projectionBranch(
    v.strictObject({
      ...caseLawSearchIdentityFields,
      excerpt: v.strictObject({
        type: v.literal("withheld"),
        reason: v.literal(DECISION_TEXT_WITHHELD_REASON.SOURCE_LICENCE),
      }),
      // The licence that withholds the excerpt withholds the source's
      // headnote and classifications too.
      keywords: v.null(),
      headnote: v.null(),
    }),
  ),
} as const;
const caseLawSearchResultProjection = keyedUnion(
  CASE_LAW_SEARCH_RESULT_BRANCHES,
);

/**
 * search_case_law. Source of truth: `handleSearchCaseLawTool`
 * (`stella-tools.ts`) merging one `searchDecisionsHandler` page per query.
 * Decision ids are public case-law corpus ids, not tenant refs.
 */
export const SEARCH_CASE_LAW_BRANCHES = {
  unavailable: projectionBranch(publicCountryUnavailableSchema),
  page: projectionBranch(
    v.strictObject({
      // Omitted means the page budget excluded headnotes; null is then not an absence claim.
      headnotes: v.picklist(["included", "omitted"]),
      // Facets describe the first phrasing on page one; continuations are null.
      facets: v.nullable(
        v.strictObject({
          court: v.array(caseLawCourtTierProjection),
          courtYear: caseLawCourtYearSchema,
          // Civil years the result set spans, newest first. Empty where the search
          // index cannot answer for them.
          year: v.array(caseLawFacetBucketProjection),
          decisionType: v.array(caseLawFacetBucketProjection),
          // `value` is the source id `search_case_law` accepts as `source_id`.
          source: v.array(caseLawSourceFacetBucketProjection),
          language: v.array(caseLawFacetBucketProjection),
        }),
      ),
      // One query: the engine's own opaque `[score, decisionId]` cursor. Several
      // queries: one sub-cursor per query, base64url-encoded together, so a
      // continuation resumes each query where its own page ended. It carries no
      // memory of what earlier pages emitted, so the deduplication `results`
      // carries is within the page; a caller paging keys on `decisionId`.
      nextCursor: v.nullable(passthroughId()),
      paginationOutcome: v.optional(SEARCH_PAGINATION_OUTCOME_SCHEMA),
      // One entry per `queries[]` entry, in the same order. Per query rather than
      // per call because each phrasing is interpreted on its own: one may carry
      // function words and another none.
      searches: v.array(
        v.strictObject({
          // The phrasing as sent, echoed so a caller reading `searches` alone
          // does not have to hold its own request to know which entry is which.
          query: v.string(),
          // The words this phrasing actually required, itself a valid query:
          // send it back as a `queries` entry to repeat the same search.
          queryUsed: v.string(),
          paginationOutcome: v.optional(SEARCH_PAGINATION_OUTCOME_SCHEMA),
          // When few decisions hold every word: decisions holding each word
          // alone (estimates) and all of them, so the rare word shows.
          termDecisionCounts: v.optional(
            v.strictObject({
              allTerms: v.number(),
              terms: v.array(
                v.strictObject({ term: v.string(), count: v.number() }),
              ),
              countType: v.literal(FACET_COUNT_TYPE.ESTIMATE),
            }),
          ),
          // What the search answered that the call did not ask for. Empty for a
          // phrasing that required every word it carried and found something.
          warnings: v.array(
            v.strictObject({
              code: v.picklist([
                ...CASE_LAW_SEARCH_WARNING_CODES,
                ...AGENT_CASE_LAW_SEARCH_WARNING_CODES,
              ]),
              audience: v.picklist(["agent", "user"]),
              message: v.string(),
              hint: v.string(),
            }),
          ),
        }),
      ),
      results: v.array(caseLawSearchResultProjection),
      total: searchTotalProjection,
      // Only on an empty result while the organization has no practice
      // jurisdictions: how to set them.
      nextStep: v.optional(v.string()),
    }),
  ),
  running: projectionBranch(
    v.strictObject({
      ...publicReadRunningFields,
      // What the phrasings that finished found so far. Never a complete
      // answer: `status` stays `running`, and `pendingQueries` names the rest.
      partial: v.nullable(
        v.strictObject({
          finishedQueries: v.array(v.string()),
          pendingQueries: v.array(v.string()),
          decisions: v.array(
            v.strictObject({
              decisionId: passthroughId(),
              ...DECISION_REFERENCE.entries,
              decisionDate: v.nullable(v.string()),
            }),
          ),
        }),
      ),
    }),
  ),
} as const;
export const SEARCH_CASE_LAW_PROJECTION = keyedUnion(SEARCH_CASE_LAW_BRANCHES);
