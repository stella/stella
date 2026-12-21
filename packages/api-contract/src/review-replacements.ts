import * as v from "valibot";

const nonBlank = v.pipe(
  v.string(),
  v.nonEmpty(),
  v.check((value) => value.trim().length > 0),
);

export const reviewReplacementSchema = v.strictObject({
  blockId: nonBlank,
  find: nonBlank,
  replace: nonBlank,
});

export type ReviewReplacement = v.InferOutput<typeof reviewReplacementSchema>;

export const REVIEW_REPLACEMENTS = "reviewReplacements";

const envelope = v.strictObject({
  type: v.literal(REVIEW_REPLACEMENTS),
  operations: v.pipe(
    v.array(
      v.strictObject({
        ...reviewReplacementSchema.entries,
        type: v.literal("replaceInBlock"),
        id: nonBlank,
      }),
    ),
    v.minLength(2),
    v.check((ops) => new Set(ops.map(({ id }) => id)).size === ops.length),
    v.check(
      (ops) => new Set(ops.map(({ blockId }) => blockId)).size === ops.length,
    ),
  ),
});

/** Only server-derived, independent paragraph replacements can share a decision. */
export const readReviewReplacements = (payload: unknown) => {
  const parsed = v.safeParse(envelope, payload);
  return parsed.success ? parsed.output.operations : null;
};
