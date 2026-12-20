import * as v from "valibot";

const recordedResponse = v.looseObject({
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
 * `source.allowsDerivedAi`. Every other field stays recorded.
 */
export const withCurrentAiUse = (recorded: unknown): unknown => {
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
