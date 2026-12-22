/**
 * The code of a refusal of content the computer must not send again: text
 * that is not UTF-8, bytes that are no image, more than a kind keeps.
 */
export const CHAT_LOCAL_RUN_STEP_CONTENT_INVALID_CODE = "step_content_invalid";

/**
 * The code of a refusal to write a step that already settled: a step is
 * stored once, by the run that produced it, and nothing rewrites it. The
 * computer must not send the step again.
 */
export const CHAT_LOCAL_RUN_STEP_CONTENT_CONFLICT_CODE =
  "step_content_conflict";

/**
 * Why a step sent after its run's end is refused for good:
 *
 * - `step_not_awaited`: the run never announced the step, or it is settled.
 * - `step_window_closed`: the step was awaited, and its time has passed.
 * - `run_on_another_computer`: the run ran on another installation or under
 *   another device key (a computer linked again is another computer).
 */
export const CHAT_LOCAL_RUN_AWAITED_STEP_REFUSAL = {
  notAwaited: "step_not_awaited",
  windowClosed: "step_window_closed",
  otherComputer: "run_on_another_computer",
} as const;

export type ChatLocalRunAwaitedStepRefusal =
  (typeof CHAT_LOCAL_RUN_AWAITED_STEP_REFUSAL)[keyof typeof CHAT_LOCAL_RUN_AWAITED_STEP_REFUSAL];
