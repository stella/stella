import * as v from "valibot";

/** What the document mask worker reads on standard input. */
export const documentMaskRequestSchema = v.strictObject({
  text: v.string(),
  terms: v.array(
    v.strictObject({
      canonical: v.string(),
      label: v.string(),
      variants: v.array(v.string()),
    }),
  ),
});
export type DocumentMaskRequest = v.InferOutput<
  typeof documentMaskRequestSchema
>;

/** What it answers: the distinct wordings found, each with its term's label. */
export const documentMaskAnswerSchema = v.array(
  v.strictObject({ surface: v.string(), label: v.string() }),
);
export type DocumentMaskAnswer = v.InferOutput<typeof documentMaskAnswerSchema>;
