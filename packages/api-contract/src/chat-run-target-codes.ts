import type { CHAT_TRANSPORT_ERROR_CODE } from "@stll/anonymize-chat";

/**
 * Why a message was not steered into a turn:
 * - `turn_not_running`: the turn is not running; it waits on the member or
 *   it ended.
 * - `no_run`: the turn has no run on a computer, before its computer took it
 *   or after the run ended.
 * - `harness_cannot_steer`: the turn's agent takes no message mid-turn.
 * - `run_full`: the run holds as many commands as one run may.
 * - `queued_message_changed`: the queued message was edited, sent or
 *   removed since the revision the request names, or that revision is
 *   queued to be sent anonymized (a steer hands the text over as it is, and
 *   a turn on a computer is never anonymized) or carries files (a steer
 *   hands over text alone).
 * - `not_taken`: the agent did not take it; its turn was ending or between
 *   attempts. Only the turn's stream says this, as `refused`.
 */
export const CHAT_LOCAL_RUN_STEER_ROUTE_REFUSALS = [
  "turn_not_running",
  "no_run",
  "harness_cannot_steer",
  "run_full",
  "queued_message_changed",
] as const;

export const CHAT_LOCAL_RUN_STEER_REFUSALS = [
  ...CHAT_LOCAL_RUN_STEER_ROUTE_REFUSALS,
  "not_taken",
] as const;

export type ChatLocalRunSteerRefusal =
  (typeof CHAT_LOCAL_RUN_STEER_REFUSALS)[number];

/**
 * The code an anonymized send refused by the member's computer carries: its
 * agent reads their matters as they are, so it never runs anonymized.
 * `@stll/anonymize-chat` owns the code; this is it, bound to the owner's value
 * at compile time, for a client that reads refusals without that package.
 */
export const CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE =
  "local_run_anonymized_refusal" satisfies (typeof CHAT_TRANSPORT_ERROR_CODE)["localRunAnonymizedRefusal"];

/**
 * The codes a send carries when stella cannot anonymize a file: one of the
 * message `sent`, which the member can remove, or one an `earlier` message of
 * the chat holds, which they cannot. Bound to their owner as the code above.
 */
export const CHAT_FILE_ANONYMIZATION_REFUSAL_CODE = {
  sent: "third_party_boundary_refusal",
  earlier: "earlier_attachment_refusal",
} as const satisfies {
  sent: (typeof CHAT_TRANSPORT_ERROR_CODE)["thirdPartyBoundaryRefusal"];
  earlier: (typeof CHAT_TRANSPORT_ERROR_CODE)["earlierAttachmentRefusal"];
};
