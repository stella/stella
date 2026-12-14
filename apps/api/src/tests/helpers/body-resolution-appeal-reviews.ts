import { panic } from "better-result";
import * as v from "valibot";

import { canonicalOracleJson } from "./body-resolution-oracle-snapshot";

/** The empty corpus answer every recorded synthetic decision carries. */
const RECORDED_EMPTY_REVIEWS = {
  status: "none_found",
  reason: "no_link_in_corpus",
  basis: "available_corpus",
  reviewedBy: [],
  reviews: [],
  reviewedByTruncated: false,
  reviewsTruncated: false,
} as const;

/** The same empty evidence from a jurisdiction whose appeals are not read. */
const UNREAD_REVIEWS = {
  ...RECORDED_EMPTY_REVIEWS,
  status: "not_read",
  reason: "reviews_not_extracted_check_court_register",
} as const;

/** Synthetic decisions are Czech (appeals read) or Slovak (appeals not read). */
const UNREAD_REVIEW_COUNTRY = "SVK";

const response = v.looseObject({ appealReviews: v.unknown() });
const recordedSurface = v.looseObject({
  rawResponse: v.looseObject({
    country: v.string(),
    appealReviews: v.unknown(),
  }),
  wireResponse: v.optional(response),
});

const unreadAnswer = <T extends { appealReviews: unknown }>(recorded: T): T => {
  if (
    canonicalOracleJson(recorded.appealReviews) !==
    canonicalOracleJson(RECORDED_EMPTY_REVIEWS)
  ) {
    return panic("A recorded Slovak decision holds review evidence");
  }
  return { ...recorded, appealReviews: UNREAD_REVIEWS };
};

/**
 * The recordings predate `not_read`. A Slovak decision now answers it, with the
 * recorded empty evidence, in `appealReviews` of the raw and wire responses; a
 * Czech decision keeps the recorded answer. Every other field stays recorded.
 */
export const withCurrentAppealReviews = (recorded: unknown): unknown => {
  const parsed = v.safeParse(recordedSurface, recorded);
  if (
    !parsed.success ||
    parsed.output.rawResponse.country !== UNREAD_REVIEW_COUNTRY
  ) {
    return recorded;
  }
  const { rawResponse, wireResponse, ...rest } = parsed.output;
  return {
    ...rest,
    rawResponse: unreadAnswer(rawResponse),
    ...(wireResponse === undefined
      ? {}
      : { wireResponse: unreadAnswer(wireResponse) }),
  };
};
