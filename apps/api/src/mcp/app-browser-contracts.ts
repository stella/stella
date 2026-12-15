import * as v from "valibot";

import { keyedUnion } from "@stll/api-contract/keyed-variant";
import { legalResolveResponseSchema } from "@stll/api-contract/legal-resolve";

import {
  CASE_LAW_SEARCH_RESULT_BRANCHES,
  SEARCH_CASE_LAW_BRANCHES,
} from "../lib/chat/case-law-result-projections";

const search = SEARCH_CASE_LAW_BRANCHES.page.pipe[0];
const identityFields = [
  "decisionId",
  "court",
  "courtAbbreviation",
  "decisionDate",
  "caseNumber",
  "ecli",
  "url",
  "source_url",
  "match",
  "textAvailability",
] as const;
/**
 * The search answer the case-law app shows. It names every branch of the
 * search projection, so a branch the projection gains fails to compile until
 * the app decides on it.
 */
export const APP_SEARCH_SCHEMA = keyedUnion({
  unavailable: v.object(
    v.pick(SEARCH_CASE_LAW_BRANCHES.unavailable.pipe[0], ["message", "hint"])
      .entries,
  ),
  // A read past its deadline: the model continues it, and the app shows the
  // finished answer of that next call, not this partial one.
  running: null,
  page: v.object({
    ...v.pick(search, ["nextCursor", "headnotes"]).entries,
    results: v.array(
      keyedUnion({
        shown: v.object(
          v.pick(CASE_LAW_SEARCH_RESULT_BRANCHES.shown.pipe[0], [
            ...identityFields,
            "snippet",
            "headnote",
            "keywords",
          ]).entries,
        ),
        withheld: v.object(
          v.pick(CASE_LAW_SEARCH_RESULT_BRANCHES.withheld.pipe[0], [
            ...identityFields,
            "excerpt",
            "headnote",
            "keywords",
          ]).entries,
        ),
      } satisfies Record<
        keyof typeof CASE_LAW_SEARCH_RESULT_BRANCHES,
        unknown
      >),
    ),
    facets: v.nullable(
      v.object({
        court: v.array(
          v.object({
            tierLabel:
              search.entries.facets.wrapped.entries.court.item.entries
                .tierLabel,
            courts: v.array(
              v.object(
                v.pick(
                  search.entries.facets.wrapped.entries.court.item.entries
                    .courts.item,
                  ["value", "count"],
                ).entries,
              ),
            ),
          }),
        ),
      }),
    ),
    searches: v.array(
      v.object({
        warnings: v.array(
          v.object(
            v.pick(search.entries.searches.item.entries.warnings.item, [
              "audience",
              "message",
            ]).entries,
          ),
        ),
      }),
    ),
  }),
} satisfies Record<keyof typeof SEARCH_CASE_LAW_BRANCHES, unknown>);
export const APP_RESOLVE_SCHEMA = legalResolveResponseSchema;

export { CASE_LAW_COURT_CATALOG_PROJECTION as APP_COURT_CATALOG_SCHEMA } from "../lib/chat/case-law-court-catalog-projection";

export {
  openDecisionOutput as APP_OPEN_DECISION_SCHEMA,
  blocksDecisionOutput as APP_DECISION_BLOCKS_SCHEMA,
  provisionPreviewOutput as APP_PROVISION_PREVIEW_SCHEMA,
} from "../lib/chat/decision-reader-projections";

export { READ_PROVISION_HISTORY_PROJECTION as APP_PROVISION_HISTORY_SCHEMA } from "../lib/chat/legislation-result-projections";

export { READ_CASE_LAW_CITATIONS_PROJECTION as APP_CITATION_PAGE_SCHEMA } from "../lib/chat/case-law-citation-projection";
