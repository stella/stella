import * as v from "valibot";

export const SUBAGENT_TITLE_MAX_CHARS = 80;
export const MAX_SUBAGENTS_PER_CALL = 8;
const SUBAGENT_TASK_MAX_CHARS = 4000;
/** Documents one subagent may be scoped to. */
export const MAX_SUBAGENT_DOCUMENTS = 20;

/**
 * How much work a subagent may do and on which model: `quick` and
 * `standard` run on the fast model with a small and the default step budget,
 * `deep` runs on the parent turn's own model with a larger budget.
 */
export const SUBAGENT_EFFORTS = ["quick", "standard", "deep"] as const;

export type SubagentEffort = (typeof SUBAGENT_EFFORTS)[number];

export const SUBAGENT_EFFORT = {
  quick: "quick",
  standard: "standard",
  deep: "deep",
} as const satisfies { [Effort in SubagentEffort]: Effort };

/**
 * The effort a new run starts with; `standard` when it names none. Applied
 * where the effort is read rather than as a schema default, so the parsed and
 * the unparsed call (the tool runtime types arguments by the schema's input)
 * are one type.
 */
export const startEffortOf = ({
  effort,
}: {
  effort?: SubagentEffort | undefined;
}) => effort ?? SUBAGENT_EFFORT.standard;

/** Whether an entry starts a new subagent run or continues an earlier one. */
export const SUBAGENT_ACTION = {
  start: "start",
  continue: "continue",
} as const;

/** How one subagent run ended. */
export const SUBAGENT_RESULT_STATUS = {
  completed: "completed",
  needsInput: "needs_input",
  budgetExhausted: "budget_exhausted",
  failed: "failed",
} as const;

export type SubagentResultStatus =
  (typeof SUBAGENT_RESULT_STATUS)[keyof typeof SUBAGENT_RESULT_STATUS];

const titleSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(SUBAGENT_TITLE_MAX_CHARS),
  v.description("Subject shown to the user, in their language."),
);

// Lowercased once here: the run is looked up, priced and claimed by this
// value, and stored ids are lowercase.
const runIdSchema = v.pipe(
  v.string(),
  v.uuid(),
  v.toLowerCase(),
  v.description("The runId of an earlier result."),
);

// `action` may be omitted on a new run: calls stored before runs could be
// continued carry none, and they stay valid history.
const startSubagentSchema = v.strictObject({
  action: v.optional(
    v.pipe(
      v.literal(SUBAGENT_ACTION.start),
      v.description("Default; runs a new subagent."),
    ),
  ),
  title: titleSchema,
  task: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(SUBAGENT_TASK_MAX_CHARS),
    v.description("The subtask for this subagent to complete."),
  ),
  context: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(SUBAGENT_TASK_MAX_CHARS),
      v.description("Background the subagent needs."),
    ),
  ),
  expectedOutput: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(1000),
      v.description("The result shape you want back."),
    ),
  ),
  effort: v.optional(
    v.pipe(
      v.picklist(SUBAGENT_EFFORTS),
      v.description(
        '"quick": a lookup. "standard" (default): ordinary research. ' +
          '"deep": close reading of several long documents on your own model; costs more.',
      ),
    ),
  ),
  documentRefs: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1))),
      v.minLength(1),
      v.maxLength(MAX_SUBAGENT_DOCUMENTS),
      v.description(
        "Refs (ent_N) of the matter documents the subagent may read (public law stays readable); " +
          "omit to let it read what you can.",
      ),
    ),
  ),
  model: v.optional(
    v.pipe(
      v.string(),
      v.description(
        "Exact model id within the effort's model; omit for its default.",
      ),
    ),
  ),
});

const continueSubagentSchema = v.strictObject({
  action: v.pipe(
    v.literal(SUBAGENT_ACTION.continue),
    v.description(
      '"continue" resumes an earlier run of this chat with its transcript, effort and documents.',
    ),
  ),
  runId: runIdSchema,
  title: titleSchema,
  instruction: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(SUBAGENT_TASK_MAX_CHARS),
    v.description(
      "The follow-up instruction, or your answer to the run's question.",
    ),
  ),
});

export const spawnSubagentsInputSchema = v.strictObject({
  subagents: v.pipe(
    v.array(v.variant("action", [startSubagentSchema, continueSubagentSchema])),
    v.minLength(1),
    v.maxLength(MAX_SUBAGENTS_PER_CALL),
    v.description(
      "Independent subtasks run in parallel: new subagents or continuations of earlier runs.",
    ),
  ),
});

// A result of a run carries its `runId` so the parent can continue it. A
// `completed` or `failed` result stored before runs were kept has none, and a
// call refused before any run started (usage, an unknown run) has none
// either; neither can be continued.
const spawnSubagentsResultSchema = v.variant("status", [
  v.strictObject({
    index: v.number(),
    status: v.literal(SUBAGENT_RESULT_STATUS.completed),
    runId: v.optional(v.string()),
    result: v.string(),
  }),
  v.strictObject({
    index: v.number(),
    status: v.literal(SUBAGENT_RESULT_STATUS.needsInput),
    runId: v.string(),
    question: v.string(),
  }),
  v.strictObject({
    index: v.number(),
    status: v.literal(SUBAGENT_RESULT_STATUS.budgetExhausted),
    runId: v.string(),
    error: v.string(),
  }),
  v.strictObject({
    index: v.number(),
    status: v.literal(SUBAGENT_RESULT_STATUS.failed),
    runId: v.optional(v.string()),
    error: v.string(),
  }),
]);

export const spawnSubagentsOutputSchema = v.strictObject({
  results: v.array(spawnSubagentsResultSchema),
});

export type SpawnSubagentsInput = v.InferOutput<
  typeof spawnSubagentsInputSchema
>;

export type SpawnSubagentsResult = v.InferOutput<
  typeof spawnSubagentsResultSchema
>;
