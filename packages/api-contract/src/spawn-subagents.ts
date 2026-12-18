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
  v.description(
    `User-facing subject in the user's language (1–${SUBAGENT_TITLE_MAX_CHARS} characters); no identifiers or instructions.`,
  ),
);

const runIdSchema = v.pipe(
  v.string(),
  v.uuid(),
  v.description("The runId an earlier spawn_subagents result returned."),
);

// `action` may be omitted on a new run: calls stored before runs could be
// continued carry none, and they stay valid history.
const startSubagentSchema = v.strictObject({
  action: v.optional(
    v.pipe(
      v.literal(SUBAGENT_ACTION.start),
      v.description('"start" (the default) runs a new subagent.'),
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
      v.description("Optional background/context the subagent needs."),
    ),
  ),
  expectedOutput: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(1000),
      v.description("Optional description of the result shape you want back."),
    ),
  ),
  effort: v.optional(
    v.pipe(
      v.picklist(SUBAGENT_EFFORTS),
      v.description(
        '"quick": a lookup or a short read on the fast model with few steps. ' +
          '"standard" (the default): ordinary research on the fast model. ' +
          '"deep": careful multi-document analysis on your own model with more steps; costs more.',
      ),
    ),
  ),
  documentRefs: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1))),
      v.minLength(1),
      v.maxLength(MAX_SUBAGENT_DOCUMENTS),
      v.description(
        `Optional refs (ent_N) of up to ${MAX_SUBAGENT_DOCUMENTS} matter documents, from read tools. ` +
          "When set, the subagent reads only these documents (public law stays readable); " +
          "omit to let it read what you can.",
      ),
    ),
  ),
  model: v.optional(
    v.pipe(
      v.string(),
      v.description(
        "Optional exact model id within the effort's model; omit to use its default.",
      ),
    ),
  ),
});

const continueSubagentSchema = v.strictObject({
  action: v.pipe(
    v.literal(SUBAGENT_ACTION.continue),
    v.description(
      '"continue" resumes an earlier run of this chat, with its transcript, effort and documents.',
    ),
  ),
  runId: runIdSchema,
  title: titleSchema,
  instruction: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(SUBAGENT_TASK_MAX_CHARS),
    v.description(
      "The follow-up instruction, or your answer to the question the run asked.",
    ),
  ),
});

export const spawnSubagentsInputSchema = v.strictObject({
  subagents: v.pipe(
    v.array(v.variant("action", [startSubagentSchema, continueSubagentSchema])),
    v.minLength(1),
    v.maxLength(MAX_SUBAGENTS_PER_CALL),
    v.description(
      "One or more independent subtasks to run in parallel: new subagents, or continuations of earlier runs.",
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
