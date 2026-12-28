import * as v from "valibot";

/**
 * Which of a court's publications a sentence comes from: the entry of the
 * decision itself, or the court's collection of decisions.
 */
export const COURT_SENTENCE_KINDS = ["decision", "collection"] as const;
export type CourtSentenceKind = (typeof COURT_SENTENCE_KINDS)[number];

export const COURT_SENTENCE_LIMITS = {
  records: 2,
  sentences: 4,
  keywords: 64,
  textLength: 65_536,
  labelLength: 512,
  urlLength: 2048,
} as const;

const text = (max: number) => v.pipe(v.string(), v.maxLength(max));

/**
 * A court's own legal sentences about a decision, as one record the court
 * publishes beside it. They are the court's words about the decision, never
 * text of the decision, and always travel with the source named here.
 */
export const courtSentenceRecordSchema = v.strictObject({
  source: v.strictObject({
    name: text(COURT_SENTENCE_LIMITS.labelLength),
    url: v.nullable(text(COURT_SENTENCE_LIMITS.urlLength)),
  }),
  retrievedAt: text(32),
  /** Whether the source allows a model to read the record. */
  allowsDerivedAi: v.boolean(),
  sentences: v.pipe(
    v.array(
      v.strictObject({
        kind: v.picklist(COURT_SENTENCE_KINDS),
        text: text(COURT_SENTENCE_LIMITS.textLength),
      }),
    ),
    v.maxLength(COURT_SENTENCE_LIMITS.sentences),
  ),
  keywords: v.pipe(
    v.array(text(COURT_SENTENCE_LIMITS.labelLength)),
    v.maxLength(COURT_SENTENCE_LIMITS.keywords),
  ),
});

export const courtSentenceRecordsSchema = v.pipe(
  v.array(courtSentenceRecordSchema),
  v.minLength(1),
  v.maxLength(COURT_SENTENCE_LIMITS.records),
);

export type CourtSentenceRecord = v.InferOutput<
  typeof courtSentenceRecordSchema
>;
