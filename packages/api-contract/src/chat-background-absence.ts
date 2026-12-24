import type { HandlerErrorCode } from "./handler-refusal";

/**
 * Why a chat has no background answer (its recap, its suggested follow-ups).
 * The member asked for nothing, so it is never an error to show them.
 *
 * - `not_for_this_chat`: nothing is written for this conversation as it
 *   stands, whoever could write it.
 * - `unavailable`: nothing can write it for this member now. The code is the
 *   one an action they asked for would be refused with.
 * - `failed`: it was asked for and gave no usable answer.
 */
export type ChatBackgroundAbsence =
  | { type: "not_for_this_chat" }
  | { type: "unavailable"; code: HandlerErrorCode }
  | { type: "failed" };
