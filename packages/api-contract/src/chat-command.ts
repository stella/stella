import { DAY_IN_MS } from "@stll/time";

import { CHAT_COMMAND_ERROR_CODE } from "./chat-command-codes";

export { CHAT_COMMAND_ERROR_CODE } from "./chat-command-codes";

/**
 * Commands a chat client sends with an id of its own, so a retry after a lost
 * response learns what became of the first attempt instead of acting twice.
 *
 * The client mints the id once per member action (one send, one answer) and
 * sends it on every retry of that action in `CHAT_COMMAND_ID_HEADER`. The
 * server stores a receipt in the transaction that accepts the command; a
 * request whose id already has one is not run again and is answered with
 * `CHAT_COMMAND_ERROR_CODE.replayed` (status 409) naming the turn the first
 * attempt started or continued in the chat turn id header. Only accepted
 * commands leave a receipt: every refusal depends on state that changes, so
 * a refused command runs again when retried. A refusal the server gave after
 * looking for the receipt says that it holds none
 * (`CHAT_RESPONSE_HEADER.commandNotAccepted`).
 */
export const CHAT_COMMAND_ID_HEADER = "x-stella-chat-command-id";

/** What a receipt records a command as. */
export const CHAT_COMMAND_TYPES = ["send", "answer"] as const;
export type ChatCommandType = (typeof CHAT_COMMAND_TYPES)[number];

/** How long a receipt answers a retry; older ones are deleted. */
export const CHAT_COMMAND_RECEIPT_RETENTION_MS = DAY_IN_MS;

/**
 * How often a client sends a command again after losing its response (a
 * connection error, or no answer within `CHAT_COMMAND_CONFIRMATION_MS`): at
 * most twice, so three attempts in all, each under the same command id. A
 * response that arrived, a refusal included, is never retried.
 */
export const CHAT_COMMAND_MAX_RETRIES = 2;

/**
 * How long a client waits for an attempt's answer before it asks again under
 * the same id. The attempt it asks after is left to finish: a server still
 * preparing the turn would otherwise see the member leave and stop it.
 */
export const CHAT_COMMAND_CONFIRMATION_MS = 60_000;

/**
 * What a refusal says of the command's receipt:
 * - `none`: the server looked for one and holds none: no attempt of the
 *   command was accepted;
 * - `used`: it holds one. This attempt was accepted before it failed, or an
 *   earlier one was and its turn has left the thread since: the id is spent,
 *   and the same action sent again needs another;
 * - `unknown`: it does not say. The request was refused before anything
 *   looked (sign-in, a rate limit), or something ahead of the API answered.
 */
export type ChatCommandReceiptState = "none" | "used" | "unknown";

/**
 * What became of a command whose response arrived: accepted (a 2xx stream);
 * replayed, when an earlier attempt of it was accepted and the server names
 * that turn, which the client joins as its own; or refused. A replay is never
 * a refusal, and a refusal alone never says that an earlier attempt was not
 * accepted: this is the one place that tells them apart.
 */
export type ChatCommandOutcome =
  | { type: "accepted" }
  | { type: "replayed"; turnId: string }
  | { type: "refused"; receipt: ChatCommandReceiptState };

export const chatCommandOutcomeOf = ({
  code,
  commandId,
  notAccepted,
  status,
  turnId,
}: {
  /** The refusal's error code, when its body carried one. */
  code: string | undefined;
  /** The id the command was sent under. */
  commandId: string;
  /** The not-accepted header of the response, if any. */
  notAccepted: string | null;
  status: number;
  /** The chat turn id header of the response, if any. */
  turnId: string | null;
}): ChatCommandOutcome => {
  if (status >= 200 && status < 300) {
    return { type: "accepted" };
  }
  const isReplay = status === 409 && code === CHAT_COMMAND_ERROR_CODE.replayed;
  if (isReplay && turnId !== null) {
    return { type: "replayed", turnId };
  }
  if (isReplay || turnId !== null) {
    return { type: "refused", receipt: "used" };
  }
  return {
    type: "refused",
    receipt: notAccepted === commandId ? "none" : "unknown",
  };
};
