/**
 * What a script's process and the API say to each other: one JSON object per
 * line, in both directions. The API checks every line it receives against
 * `scriptMessageSchema` and keeps its own count of calls and logs, so the
 * process decides nothing beyond the answer of its own script.
 */
import * as v from "valibot";

/** Console lines one run keeps, and the length of one. */
export const MAX_SANDBOX_LOG_ENTRIES = 100;
export const MAX_SANDBOX_LOG_ENTRY_LENGTH = 2000;

/** Length of a script error's message; the rest is cut. */
export const MAX_SCRIPT_ERROR_LENGTH = 4000;

/** Length of the JSON input of one host call. */
export const MAX_HOST_CALL_INPUT_LENGTH = 1024 * 1024;

export const MAX_FUNCTION_NAME_LENGTH = 256;

/**
 * Bytes one line from the process may have: the longest input, with every
 * character escaped, and room for the fields around it.
 */
export const MAX_SCRIPT_MESSAGE_BYTES = 8 * MAX_HOST_CALL_INPUT_LENGTH;

const countSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

/** Time the script itself has run so far, without its waits for answers. */
const ranMsSchema = v.pipe(v.number(), v.finite(), v.minValue(0));

/** How a script ended, other than with a value. */
const scriptFailureSchema = v.variant("kind", [
  /** The script threw, or the engine refused to go on. */
  v.strictObject({
    kind: v.literal("error"),
    name: v.nullable(v.pipe(v.string(), v.maxLength(MAX_FUNCTION_NAME_LENGTH))),
    message: v.pipe(v.string(), v.maxLength(MAX_SCRIPT_ERROR_LENGTH)),
  }),
  v.strictObject({ kind: v.literal("memory") }),
  v.strictObject({ kind: v.literal("stack") }),
  /** It awaits a promise nothing can settle. */
  v.strictObject({ kind: v.literal("stalled") }),
  v.strictObject({ kind: v.literal("non-serialisable-return") }),
  v.strictObject({ kind: v.literal("return-too-large"), bytes: countSchema }),
]);

export type ScriptFailure = v.InferOutput<typeof scriptFailureSchema>;

export const scriptMessageSchema = v.variant("type", [
  /** The engine is up and the script starts now. */
  v.strictObject({ type: v.literal("started") }),
  v.strictObject({
    type: v.literal("log"),
    method: v.pipe(v.string(), v.maxLength(16)),
    text: v.pipe(v.string(), v.maxLength(MAX_SANDBOX_LOG_ENTRY_LENGTH + 1)),
  }),
  /** A guided name ran a script function in its place. */
  v.strictObject({
    type: v.literal("redirected"),
    name: v.pipe(v.string(), v.maxLength(MAX_FUNCTION_NAME_LENGTH)),
  }),
  /**
   * Calls are numbered from 1, in order. A null name or input was too long to
   * send; the call still counts.
   */
  v.strictObject({
    type: v.literal("call"),
    id: countSchema,
    name: v.nullable(v.pipe(v.string(), v.maxLength(MAX_FUNCTION_NAME_LENGTH))),
    input: v.nullable(v.string()),
  }),
  /** The script can only go on with another answer. */
  v.strictObject({ type: v.literal("waiting"), ranMs: ranMsSchema }),
  /** It has read an answer and goes on. */
  v.strictObject({ type: v.literal("resumed") }),
  /** The returned value as JSON; null stands for `undefined`. */
  v.strictObject({
    type: v.literal("returned"),
    json: v.nullable(v.string()),
    ranMs: ranMsSchema,
  }),
  v.strictObject({ type: v.literal("failed"), failure: scriptFailureSchema }),
]);

export type ScriptMessage = v.InferOutput<typeof scriptMessageSchema>;

const callOutcomeSchema = v.variant("status", [
  /** The result as JSON; null stands for `undefined`. */
  v.strictObject({ status: v.literal("ok"), json: v.nullable(v.string()) }),
  v.strictObject({
    status: v.literal("error"),
    name: v.string(),
    message: v.string(),
  }),
]);

export type HostCallOutcome = v.InferOutput<typeof callOutcomeSchema>;

/** The answer for each guided name, decided before the run starts. */
const guidedAnswerSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("run"), target: v.string() }),
  v.strictObject({ kind: v.literal("explain"), message: v.string() }),
]);

export type GuidedAnswer = v.InferOutput<typeof guidedAnswerSchema>;

export const hostMessageSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("run"),
    script: v.string(),
    guided: v.array(v.tuple([v.string(), guidedAnswerSchema])),
    limits: v.strictObject({
      maxMemoryBytes: v.number(),
      maxStackBytes: v.number(),
      maxReturnBytes: v.number(),
    }),
  }),
  v.strictObject({
    type: v.literal("answer"),
    id: countSchema,
    outcome: callOutcomeSchema,
  }),
]);

export type HostMessage = v.InferOutput<typeof hostMessageSchema>;
