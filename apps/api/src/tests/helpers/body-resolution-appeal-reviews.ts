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
  mcp: v.optional(v.unknown()),
});
const recordedMcpAnswer = v.looseObject({
  data: v.looseObject({
    items: v.array(v.looseObject({ decision: v.optional(v.looseObject({})) })),
  }),
});
const reviewedMcpDecision = v.looseObject({
  country: v.literal(UNREAD_REVIEW_COUNTRY),
  appealReviews: v.unknown(),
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

/** The same update in a recorded MCP answer, for each Slovak decision in it. */
export const withCurrentMcpAppealReviews = (recorded: unknown): unknown => {
  const parsed = v.safeParse(recordedMcpAnswer, recorded);
  if (!parsed.success) {
    return recorded;
  }
  const { data } = parsed.output;
  return {
    ...parsed.output,
    data: {
      ...data,
      items: data.items.map((item) => {
        const decision = v.safeParse(reviewedMcpDecision, item.decision);
        return decision.success && "appealReviews" in decision.output
          ? { ...item, decision: unreadAnswer(decision.output) }
          : item;
      }),
    },
  };
};

/**
 * The recordings predate `not_read`. A Slovak decision now answers it, with the
 * recorded empty evidence, in `appealReviews` of the raw, wire and MCP
 * responses; a Czech decision keeps the recorded answer. Every other field
 * stays recorded.
 */
export const withCurrentAppealReviews = (recorded: unknown): unknown => {
  const parsed = v.safeParse(recordedSurface, recorded);
  if (
    !parsed.success ||
    parsed.output.rawResponse.country !== UNREAD_REVIEW_COUNTRY
  ) {
    return recorded;
  }
  const { rawResponse, wireResponse, mcp, ...rest } = parsed.output;
  return {
    ...rest,
    ...(mcp === undefined ? {} : { mcp: withCurrentMcpAppealReviews(mcp) }),
    rawResponse: unreadAnswer(rawResponse),
    ...(wireResponse === undefined
      ? {}
      : { wireResponse: unreadAnswer(wireResponse) }),
  };
};
