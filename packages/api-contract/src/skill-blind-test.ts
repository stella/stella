import * as v from "valibot";

/**
 * A blind test of a skill on a finished matter: the skill works from the
 * documents the author confirmed, and its answer is compared with the
 * document the matter ended in. The page, the API and the stored steps share
 * these shapes.
 */

/** Days a test and everything in it is kept. */
export const SKILL_BLIND_TEST_RETENTION_DAYS = 30;

export const SKILL_BLIND_TEST_LIMITS = {
  /** Documents one run may work from. */
  documents: 10,
  /** Characters of all those documents together. */
  packetChars: 200_000,
  /** Characters of the document the matter ended in. */
  outcomeChars: 100_000,
  points: 40,
  pointChars: 600,
  quoteChars: 1000,
  extras: 20,
  /** Newest tests of one skill the page lists; it says when there are more. */
  listed: 20,
} as const;

export const SKILL_BLIND_TEST_STATUSES = [
  "queued",
  "running",
  /** The points of the outcome wait for the author; no answer exists yet. */
  "awaiting_points",
  "completed",
  "failed",
  "stopped",
] as const;
export type SkillBlindTestStatus = (typeof SKILL_BLIND_TEST_STATUSES)[number];

export const SKILL_BLIND_TEST_ACTIVE_STATUSES = [
  "queued",
  "running",
] as const satisfies readonly SkillBlindTestStatus[];

/** Why a matter or a skill cannot be used for a blind test. */
export const SKILL_BLIND_TEST_REFUSALS = [
  "not_matter_member",
  "legal_hold",
  "matter_deleting",
  "skill_unavailable",
  "skill_bound_elsewhere",
] as const;
export type SkillBlindTestRefusal = (typeof SKILL_BLIND_TEST_REFUSALS)[number];

export const SKILL_BLIND_TEST_ERROR_CODES = [
  ...SKILL_BLIND_TEST_REFUSALS,
  "skill_changed",
  "ai_unavailable",
  "token_limit",
  "no_points",
  "answer_failed",
  "enqueue_failed",
  "internal",
] as const;
export type SkillBlindTestErrorCode =
  (typeof SKILL_BLIND_TEST_ERROR_CODES)[number];

/** What a test cannot take because of its length: the documents, the outcome,
 *  or both with the skill, for the model it would run on. */
export type SkillBlindTestTooLong = "documents" | "outcome" | "model";

/** Why one chosen document cannot be used. */
export const SKILL_BLIND_TEST_DOCUMENT_PROBLEMS = [
  "not_found",
  "is_outcome",
  "unsupported_format",
  "no_text",
  /** The stored text counts every pending change as accepted. */
  "tracked_changes",
  "unreadable",
  "near_duplicate",
  "shared_passage",
] as const;
export type SkillBlindTestDocumentProblem =
  (typeof SKILL_BLIND_TEST_DOCUMENT_PROBLEMS)[number];

/** Signs that the skill already knew the matter. */
export const SKILL_BLIND_TEST_CONTAMINATIONS = [
  "skill_shares_passage",
  "build_chat_read_matter",
] as const;
export type SkillBlindTestContamination =
  (typeof SKILL_BLIND_TEST_CONTAMINATIONS)[number];

export const SKILL_BLIND_TEST_POINT_KINDS = [
  "conclusion",
  "citation",
  "deadline",
] as const;
export type SkillBlindTestPointKind =
  (typeof SKILL_BLIND_TEST_POINT_KINDS)[number];

export const SKILL_BLIND_TEST_VERDICTS = [
  "missed",
  "different",
  "undecided",
  "found",
] as const;
export type SkillBlindTestVerdict = (typeof SKILL_BLIND_TEST_VERDICTS)[number];

export const SKILL_BLIND_TEST_CAUSES = [
  "not_in_skill",
  "file_not_opened",
  "opened_not_applied",
  "fact_not_in_documents",
  "undecided",
  /** The search for the causes failed; the comparison stands without it. */
  "not_examined",
] as const;
export type SkillBlindTestCause = (typeof SKILL_BLIND_TEST_CAUSES)[number];

/** What the author says one answer holds, whatever stella read in it. */
export const SKILL_BLIND_TEST_ANSWER_DECISIONS = ["found", "missed"] as const;
export type SkillBlindTestAnswerDecision =
  (typeof SKILL_BLIND_TEST_ANSWER_DECISIONS)[number];

/** What the author says about a verdict; the original stays beside it. The
 *  views that are not about an answer hold for the point, so for both. */
export const SKILL_BLIND_TEST_DECISIONS = [
  ...SKILL_BLIND_TEST_ANSWER_DECISIONS,
  "outcome_wrong",
  "only_this_case",
] as const;
export type SkillBlindTestDecision =
  (typeof SKILL_BLIND_TEST_DECISIONS)[number];

const text = (maxLength: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(maxLength));

export const skillBlindTestPointIdSchema = v.pipe(
  v.string(),
  v.regex(/^p[1-9]\d{0,2}$/u),
);

/**
 * The author's word on one verdict, null to take it back. The answer without
 * the skill takes only a view of that answer: what is said about the point is
 * said once, on the answer with the skill.
 */
export const skillBlindTestDecisionChangeSchema = v.variant("answer", [
  v.strictObject({
    answer: v.literal("withSkill"),
    pointId: skillBlindTestPointIdSchema,
    decision: v.nullable(v.picklist(SKILL_BLIND_TEST_DECISIONS)),
  }),
  v.strictObject({
    answer: v.literal("withoutSkill"),
    pointId: skillBlindTestPointIdSchema,
    decision: v.nullable(v.picklist(SKILL_BLIND_TEST_ANSWER_DECISIONS)),
  }),
]);
export type SkillBlindTestDecisionChange = v.InferOutput<
  typeof skillBlindTestDecisionChangeSchema
>;

/** One point of the outcome. An author's own point has no quote. */
export const skillBlindTestPointSchema = v.strictObject({
  id: skillBlindTestPointIdSchema,
  kind: v.picklist(SKILL_BLIND_TEST_POINT_KINDS),
  text: text(SKILL_BLIND_TEST_LIMITS.pointChars),
  quote: v.nullable(text(SKILL_BLIND_TEST_LIMITS.quoteChars)),
});
export type SkillBlindTestPoint = v.InferOutput<
  typeof skillBlindTestPointSchema
>;

export const skillBlindTestPointsSchema = v.pipe(
  v.array(skillBlindTestPointSchema),
  v.minLength(1),
  v.maxLength(SKILL_BLIND_TEST_LIMITS.points),
  v.check(
    (points) => new Set(points.map(({ id }) => id)).size === points.length,
    "Each point needs its own id.",
  ),
);

const matchSchema = v.strictObject({
  verdict: v.picklist(SKILL_BLIND_TEST_VERDICTS),
  /** The answer's own words; null unless the point was found or differs. */
  quote: v.nullable(v.string()),
});
export type SkillBlindTestMatch = v.InferOutput<typeof matchSchema>;

const resultSchema = v.strictObject({
  point: skillBlindTestPointSchema,
  withSkill: matchSchema,
  /** Null when the run without the skill was not part of the test. */
  withoutSkill: v.nullable(matchSchema),
  /** Only for a point the skill missed or answered differently. */
  cause: v.nullable(
    v.strictObject({
      type: v.picklist(SKILL_BLIND_TEST_CAUSES),
      /** The skill file the point is in; null when it is in none. */
      path: v.nullable(v.string()),
      quote: v.nullable(v.string()),
    }),
  ),
});
export type SkillBlindTestResult = v.InferOutput<typeof resultSchema>;

/** What the answer with the skill says and the outcome does not. */
const extraSchema = v.strictObject({ text: v.string(), quote: v.string() });
export type SkillBlindTestExtra = v.InferOutput<typeof extraSchema>;

export const skillBlindTestComparisonSchema = v.strictObject({
  results: v.array(resultSchema),
  extras: v.array(extraSchema),
});
export type SkillBlindTestComparison = v.InferOutput<
  typeof skillBlindTestComparisonSchema
>;
