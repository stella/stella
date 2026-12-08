import * as v from "valibot";

/**
 * How an approved call whose turn ended without its result stands: whether
 * its run could have started it. One whose run never began production did
 * not run, and asking again is safe; any other may have taken effect.
 */
export const APPROVED_CALL_STARTS = [
  "may-have-started",
  "not-started",
] as const;

/** Whether an approved call whose turn ended without its result could have
 *  started (`APPROVED_CALL_STARTS`). */
export type ApprovedCallStart = (typeof APPROVED_CALL_STARTS)[number];

/**
 * What the model reads for such a call, on its `output.error` and its
 * `tool-result`. The page never shows it: it shows its own text for the
 * call's `ended` (`approvedCallEndingOf`).
 */
export const CHAT_APPROVED_CALL_ENDED_ERROR = {
  "may-have-started":
    "This approved action did not finish and its result was not saved. It may have taken effect; check before asking to run it again.",
  "not-started":
    "This approved action did not run: its turn ended before it started. Ask to run it again if it is still needed.",
} as const satisfies Record<ApprovedCallStart, string>;

/**
 * The output an approved call stores when its turn ended without its result:
 * how it stands, and the words the model reads for it. The one owner of its
 * shape, which the type and the reader come from. The reader takes any
 * words, so a call stored under earlier wording still reads as ended; the
 * builder writes today's (`CHAT_APPROVED_CALL_ENDED_ERROR`).
 */
export const endedApprovedCallOutputSchema = v.strictObject({
  ended: v.picklist(APPROVED_CALL_STARTS),
  error: v.string(),
});

/** The output an approved call stores when its turn ended without its
 *  result (`endedApprovedCallOutputSchema`). */
export type EndedApprovedCallOutput = v.InferOutput<
  typeof endedApprovedCallOutputSchema
>;

/** The output an approved call stores when its turn ended as `ended`. */
export const endedApprovedCallOutput = (
  ended: ApprovedCallStart,
): EndedApprovedCallOutput => ({
  ended,
  error: CHAT_APPROVED_CALL_ENDED_ERROR[ended],
});

/**
 * What a stored tool call holds as its output: what its tool returned, or,
 * for an approved call whose turn ended without its result, how it ended
 * (`EndedApprovedCallOutput`, read with `approvedCallEndingOf`). The turn's
 * settlement stores that on any approved call, whatever its tool.
 */
export type StoredToolCallOutput<TOutput> = TOutput | EndedApprovedCallOutput;

/** Whether `output`, a stored tool call's, is how an approved call ended
 *  rather than what its tool returned. */
export const isEndedApprovedCallOutput = (
  output: unknown,
): output is EndedApprovedCallOutput =>
  v.is(endedApprovedCallOutputSchema, output);

/**
 * What the tool returned, when it returned anything: none for an approved
 * call that ended without its result, whose output says how it ended
 * instead (`EndedApprovedCallOutput`).
 */
export const toolReturnOf = <TOutput>(
  output: StoredToolCallOutput<TOutput> | undefined,
): TOutput | undefined =>
  output === undefined || isEndedApprovedCallOutput(output)
    ? undefined
    : output;

/** How the call holding `output` stands, when its output is an ended
 *  approved call's (`EndedApprovedCallOutput`); none for any other. */
export const approvedCallEndingOf = (
  output: unknown,
): ApprovedCallStart | undefined =>
  isEndedApprovedCallOutput(output) ? output.ended : undefined;
