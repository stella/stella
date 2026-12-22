import * as v from "valibot";

import { trackedCitationCount } from "@stll/api-contract/citation-tracking";

const recordedResponse = v.looseObject({
  citationCount: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.transform(trackedCitationCount),
  ),
  source: v.looseObject({ allowsDerivedAi: v.boolean() }),
});
const recordedSurface = v.looseObject({
  rawResponse: recordedResponse,
  wireResponse: v.optional(recordedResponse),
});

/** Every recorded body comes from sources with one shared permission. */
const aiUseOf = (allowsDerivedAi: boolean) => ({
  text: allowsDerivedAi,
  publisherFields: allowsDerivedAi,
});

/**
 * The recordings predate `aiUse`. The internal read now states the permission
 * there alone; the served response states it there and keeps the recorded
 * `source.allowsDerivedAi`. In both recorded answers a zero count now means
 * unknown. Positive counts and all other fields stay recorded.
 */
export const withCurrentDecisionFields = (recorded: unknown): unknown => {
  const parsed = v.safeParse(recordedSurface, recorded);
  if (!parsed.success) {
    return recorded;
  }
  const { rawResponse, wireResponse, ...rest } = parsed.output;
  const { allowsDerivedAi, ...source } = rawResponse.source;
  return {
    ...rest,
    rawResponse: { ...rawResponse, source, aiUse: aiUseOf(allowsDerivedAi) },
    ...(wireResponse === undefined
      ? {}
      : {
          wireResponse: {
            ...wireResponse,
            aiUse: aiUseOf(wireResponse.source.allowsDerivedAi),
          },
        }),
  };
};
