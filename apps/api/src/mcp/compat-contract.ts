import * as v from "valibot";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { wordingCheckSchema } from "@stll/api-contract/legal-resolve";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";

import { DECISION_REFERENCE } from "@/api/lib/chat/case-law-result-projections";
import { statuteTextGapsProjection } from "@/api/lib/chat/legislation-result-projections";
import { SEARCH_PAGINATION_OUTCOME_PROJECTION_SCHEMA } from "@/api/lib/search/pagination-outcome-projection";

/**
 * The wire contract the OpenAI-compatible `search`/`fetch` pair answers with,
 * shared by the two surfaces that serve the pair: the default audience, which
 * reads matters and the public legal corpus, and the law audience, which reads
 * the corpus alone.
 *
 * `metadata` is a discriminated union on `kind` rather than one open object.
 * Only a matter document belongs to a workspace, so only that branch carries
 * `workspaceId`; a strict object with an optional `workspaceId` would let a
 * corpus read answer with a tenant field and a model ask why it is missing.
 */
const fetchMetadataCommonEntries = {
  charCount: v.number(),
  source: v.literal("stella"),
  truncated: v.boolean(),
};

const DOCUMENT_FETCH_METADATA = v.strictObject({
  kind: v.literal("document"),
  missingText: v.nullable(
    v.pipe(
      v.string(),
      v.description(
        "Names the pages of the file that text has nothing of; null when it is whole.",
      ),
    ),
  ),
  ...fetchMetadataCommonEntries,
  anonymized: v.optional(v.literal(true)),
  anonymizedEntityCount: v.optional(v.number()),
  workspaceId: v.string(),
});

/** Why a decision's `text` is empty, when it is. */
export const COMPAT_DECISION_TEXT_STATES = [
  "pending",
  "retry",
  "unavailable",
] as const;

const DECISION_FETCH_METADATA = v.strictObject({
  kind: v.literal("decision"),
  textState: v.optional(
    v.pipe(
      v.picklist(COMPAT_DECISION_TEXT_STATES),
      v.description(
        "Why text is empty. pending: not stored yet, fetch again later; retry: it changed or could not be checked during this read, fetch again; unavailable: this corpus has none. source_url opens the decision at the publisher.",
      ),
    ),
  ),
  ...fetchMetadataCommonEntries,
});

const STATUTE_FETCH_METADATA = v.strictObject({
  kind: v.literal("statute"),
  /** `wordingCheck` says which wording was read, never that it is in force. */
  documentStatus: v.picklist(LEGISLATION_DOCUMENT_STATUSES),
  wordingCheck: wordingCheckSchema,
  ...statuteTextGapsProjection,
  ...fetchMetadataCommonEntries,
});

const compatFetchOutput = <const TMetadata extends v.GenericSchema>(
  metadata: TMetadata,
) =>
  v.strictObject({
    id: v.string(),
    title: v.string(),
    text: v.string(),
    url: v.string(),
    source_url: v.optional(v.string()),
    reference: v.optional(DECISION_REFERENCE),
    nextCursor: v.nullable(v.string()),
    metadata,
  });

export const COMPAT_SEARCH_OUTPUT_SCHEMA = v.strictObject({
  results: v.array(
    v.strictObject({
      id: v.string(),
      title: v.string(),
      url: v.string(),
      source_url: v.optional(v.string()),
      reference: v.optional(DECISION_REFERENCE),
    }),
  ),
  nextCursor: v.optional(v.nullable(v.string())),
  paginationOutcome: v.optional(SEARCH_PAGINATION_OUTCOME_PROJECTION_SCHEMA),
  jurisdictionsNotSearched: v.optional(
    v.strictObject({
      caseLaw: v.array(v.picklist(PUBLIC_CASE_LAW_COUNTRIES)),
      legislation: v.array(v.picklist(PUBLIC_LEGISLATION_COUNTRIES)),
      hint: v.string(),
    }),
  ),
});

export const COMPAT_FETCH_OUTPUT_SCHEMA = compatFetchOutput(
  v.variant("kind", [
    DOCUMENT_FETCH_METADATA,
    DECISION_FETCH_METADATA,
    STATUTE_FETCH_METADATA,
  ]),
);

/**
 * The law audience's half: no matter data is reachable there, so `document` is
 * not a `kind` its `fetch` can answer with and the contract does not advertise
 * one.
 */
export const LAW_COMPAT_FETCH_OUTPUT_SCHEMA = compatFetchOutput(
  v.variant("kind", [DECISION_FETCH_METADATA, STATUTE_FETCH_METADATA]),
);
